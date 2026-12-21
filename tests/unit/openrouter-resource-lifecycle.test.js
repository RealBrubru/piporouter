import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "@/lib/db/adapters/nodeSqliteAdapter.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createOpenRouterResourceClient } from "@/lib/openrouter/client.js";
import { createOpenRouterLifecycle, OPENROUTER_LIFECYCLE_JOB } from "@/lib/openrouter/resourceLifecycle.js";
import { createQuotaScheduler } from "@/lib/quota/scheduler.js";

const id = "10000000-0000-4000-8000-000000000021";
const second = "10000000-0000-4000-8000-000000000022";
const free = "fixture/model:free";
const base = "fixture/model";
const proofKey = Buffer.alloc(32, 13);
const stamp = Date.UTC(2026, 11, 21);
const model = (id, prompt = "0", expiration_date = null) => ({ id, expiration_date, pricing: { prompt, completion: "0", discount: 0 },
  architecture: { input_modalities: ["text"], output_modalities: ["text"] }, context_length: 2048 });
let dir, db, now, collector, api, modelRows, endpoints, requests, key, credits, partial, rateLimit, missing, waitPublic;

function add(connectionId) {
  db.run(`INSERT INTO providerConnections(id,provider,authType,name,isActive,data,createdAt,updatedAt)
    VALUES (?,'openrouter','apikey','Synthetic',1,?,?,?)`,
  [connectionId, JSON.stringify({ apiKey: "synthetic-" + connectionId }), String(stamp), String(stamp)]);
}

function make() {
  return createOpenRouterLifecycle(db, { proofKey, now: () => now, client: api });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "openrouter-lifecycle-"));
  db = await createNodeSqliteAdapter(join(dir, "data.sqlite"), { manageSignals: false });
  db.exec("PRAGMA synchronous=FULL");
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  now = stamp;
  modelRows = [model(free), model(base, "0.000001"), model("~fixture/model-latest")];
  endpoints = { [free]: { status: 0, prompt: "0" }, [base]: { status: 0, prompt: "0.000001" } };
  requests = [];
  key = { limit: 5, limit_remaining: 5, limit_reset: "daily" };
  credits = { total_credits: 10, total_usage: 3 };
  partial = rateLimit = missing = waitPublic = null;
  api = createOpenRouterResourceClient({ now: () => now, fetcher: async (url, init) => {
    const { origin, pathname } = new URL(url);
    expect(origin).toBe("https://openrouter.ai");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    requests.push(pathname);
    if (pathname.endsWith("/models") || pathname.endsWith("/models/user")) {
      if (pathname.endsWith("/models") && waitPublic) await waitPublic;
      return Response.json({ data: modelRows, total_count: modelRows.length + (partial === "catalog" ? 2 : 0), links: { next: null } });
    }
    if (pathname === "/api/v1/key") {
      return rateLimit ? Response.json({}, { status: 429, headers: { "Retry-After": "120" } }) : Response.json({ data: key });
    }
    if (pathname === "/api/v1/credits") return credits ? Response.json({ data: credits }) : Response.json({}, { status: 403 });
    if (pathname.startsWith("/api/v1/model/")) return Response.json({}, { status: missing ? 404 : 200 });
    const identity = decodeURIComponent(pathname.slice("/api/v1/models/".length, -"/endpoints".length));
    const row = endpoints[identity];
    const pricing = { completion: "0", discount: 0, ...(row.prompt != null && { prompt: row.prompt }) };
    return Response.json({ data: { id: identity, partial: partial === "endpoint",
      endpoints: [{ tag: "fixture/fp8", model_id: identity, provider_name: "Fixture", status: row.status,
        max_completion_tokens: 32, context_length: 2048, supported_parameters: ["max_tokens"], pricing }] } });
  } });
  collector = make();
  add(id);
  add(second);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive:true, force:true });
});

const allChanges = view => view.history.flatMap(run => run.changes);

it("tracks new exact variants, price transitions, endpoint status, explicit expiry and the confirmed removal", async () => {
  collector.configure(id, true, 1);
  expect(collector.due(now)).toBe(id);
  expect(await collector.collect(id)).toEqual({ state:"succeeded" });
  expect(collector.status(id, { model:free }).freeDiscovery).toMatchObject({
    freeAdvertised:true, routes:[{ pricing:"zero_verified" }], dispatch:"not_authorized",
  });
  expect(allChanges(collector.status(id)).map(change => change.kind)).toContain("free_variant_added");
  expect(collector.status(id, { model:base }).freeDiscovery.freeAdvertised).toBe(false);
  endpoints[free] = { status:1, prompt:"0.000001" };
  modelRows[0] = model(free, "0.000001", "2026-12-19");
  key.limit_remaining = 0;
  credits.total_usage = 10;
  now += 60_000;
  expect((await collector.collect(id)).state).toBe("succeeded");
  const changed = collector.status(id, { model:free });
  expect(changed.freeDiscovery).toMatchObject({ lifecycle:"expiration_date_passed",
    routes:[{ availability:"endpoint_unavailable", pricing:"price_changed" }] });
  expect(changed.key.remaining).toBe("0");
  expect(changed.credits.remaining).toBe("0");
  expect(changed.history[0].changes.map(change => change.kind)).toEqual(expect.arrayContaining([
    "price_changed", "price_class_changed", "expiration_date_passed", "endpoint_status_changed", "key_limit_changed", "account_credits_changed",
  ]));
  now += 60_000;
  expect(collector.status(id, { model:free }).freeDiscovery.routes[0].pricing).toBe("expired");
  endpoints[free] = { status:0, prompt:"0" };
  modelRows[0] = model(free);
  expect((await collector.collect(id)).state).toBe("succeeded");
  expect(collector.status(id).history[0].changes).toContainEqual(expect.objectContaining({ kind:"price_class_changed", before:"paid", after:"zero" }));
  modelRows.shift();
  now += 60_000;
  expect((await collector.collect(id)).state).toBe("succeeded");
  expect(collector.status(id, { model:free }).freeDiscovery.credentialAvailability).toBe("not_listed_for_credential");
  now += 60_000;
  missing = true;
  expect((await collector.collect(id)).state).toBe("succeeded");
  expect(collector.status(id, { model:free }).freeDiscovery.credentialAvailability).toBe("model_removed");
  expect(collector.status(id).history[0].changes).toContainEqual(expect.objectContaining({ kind:"model_removed", model:free }));
});

it("preserves the last good snapshot across partial catalogs and route or account omissions", async () => {
  collector.configure(id, true, 1);
  await collector.collect(id);
  modelRows.shift();
  partial = "catalog";
  now += 60_000;
  expect((await collector.collect(id)).state).toBe("partial_response");
  expect(collector.status(id, { model:free })).toMatchObject({ lastSuccess:stamp,
    freeDiscovery:{ credentialAvailability:"expired" }, lastAttempt:{ code:"partial_response" } });
  partial = "endpoint";
  modelRows.unshift(model(free));
  now += 60_000;
  expect((await collector.collect(id)).state).toBe("partial_response");
  partial = null;
  endpoints[free].prompt = null;
  credits = null;
  key = {};
  now += 60_000;
  expect((await collector.collect(id)).state).toBe("succeeded");
  const view = collector.status(id, { model:free });
  expect(view.freeDiscovery.routes[0].pricing).toBe("indeterminate");
  expect(view.key.remaining).toBeNull();
  expect(view.credits).toBeNull();
  expect(allChanges(view).some(change => /changed|removed/.test(change.kind))).toBe(false);
});

it("persists Retry-After across restarts and does not disclose pre-rotation account data", async () => {
  collector.configure(id, true, 1);
  await collector.collect(id);
  now += 60_000;
  rateLimit = true;
  expect((await collector.collect(id)).state).toBe("rate_limited");
  collector = make();
  expect(collector.status(id)).toMatchObject({ nextAt: now + 120_000, lastAttempt:{ code:"rate_limited" } });
  expect(collector.due(now)).toBeNull();
  expect((await collector.collect(second, { manual:true })).state).toBe("backoff");
  now += 120_000;
  rateLimit = null;
  expect(collector.due(now)).toBe(id);
  db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({ apiKey:"synthetic-rotated" }), id]);
  expect(collector.status(id)).toMatchObject({ credentialChanged:true, lastSuccess:null, history:[], credits:null });
  expect(collector.due(now)).toBeNull();
  collector.configure(id, true, 1);
  expect((await collector.collect(id)).state).toBe("succeeded");
  expect(collector.status(id).history[0].changes.some(change => change.kind==="account_credits_changed")).toBe(false);
});

it("shares the scheduler slot, persistent provider lease and public catalog across manual and automatic runs", async () => {
  collector.configure(id, true, 1);
  let release;
  waitPublic = new Promise(resolve => { release = resolve; });
  let tick;
  const scheduler = createQuotaScheduler({ enabled:true, repository:{listOrganizations:() => []}, adapters:{},
    now:() => now, setTimer: fn => { tick = fn; }, clearTimer:() => {},
    additionalJobs: at => collector.due(at) ? [{ key:OPENROUTER_LIFECYCLE_JOB, run:signal => collector.collect(id, { signal }) }] : [],
  });
  scheduler.start();
  tick();
  await Promise.resolve();
  expect(scheduler.runAdditional({ key:OPENROUTER_LIFECYCLE_JOB, run:() => { throw Error("duplicate"); } })).toBeNull();
  expect((await make().collect(second, { manual:true })).state).toBe("busy");
  release();
  for (let i=0; i<50 && !collector.status(id).lastSuccess; i++) await new Promise(resolve => setTimeout(resolve, 1));
  await scheduler.stop();
  expect((await make().collect(second, { manual:true })).state).toBe("succeeded");
  expect(requests.filter(path => path==="/api/v1/models")).toHaveLength(1);
  expect(db.get("SELECT count(*) AS n FROM inferenceAttempts").n).toBe(0);
  expect(db.get("SELECT count(*) AS n FROM budgetCommitments").n).toBe(0);
  expect(db.all("SELECT isActive FROM providerConnections").map(row => row.isActive)).toEqual([1,1]);
});

it("recovers an abandoned lease after restart and rejects publication from the superseded owner", async () => {
  collector.configure(id, true, 1);
  let release;
  waitPublic = new Promise(resolve => { release = resolve; });
  const original = collector.collect(id);
  const restarted = make();
  expect(restarted.due(now)).toBeNull();
  expect((await restarted.collect(id, { manual:true })).state).toBe("busy");
  waitPublic = null;
  now += 120_001;
  expect(restarted.due(now)).toBe(id);
  expect((await restarted.collect(id)).state).toBe("succeeded");
  release();
  expect((await original).state).toBe("superseded");
  expect(restarted.status(id)).toMatchObject({ lastSuccess:now, history:[{ code:"succeeded" }] });
});
