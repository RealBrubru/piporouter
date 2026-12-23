import liveMetadata from "../fixtures/gemini-live-metadata.json";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { createNodeSqliteAdapter } from "@/lib/db/adapters/nodeSqliteAdapter.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createGeminiResourceClient } from "@/lib/gemini/client.js";
import { createGeminiLifecycle } from "@/lib/gemini/resourceLifecycle.js";
import { createGeminiProjectResources } from "@/lib/gemini/projectResources.js";
import { geminiQuotaWindow } from "@/lib/quota/geminiProjectQuota.js";
import { createSmartRouterAdminApi } from "@/lib/routing/smartRouterAdminApi.js";

const ids = [1, 2, 3, 4].map(n => "10000000-0000-4000-8000-00000000000" + n);
const proofKey = Buffer.alloc(32, 23);
const model = "gemini-fixture";
const row = (id = model) => ({ name: "models/" + id, baseModelId: model, version: "001",
  inputTokenLimit: 32768, outputTokenLimit: 2048, supportedGenerationMethods: ["generateContent", "countTokens"] });
const requestKey = "fixture-local-key";
const day = "2026-03-08";
let directory, db, clock;
const now = () => clock;
const makeResponse = (body, status = 200, headers) => Response.json(body, { status, headers });

function insert(id, key, provider = "gemini", authType = "apikey") {
  const stamp = new Date(clock).toISOString();
  db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
    VALUES (?,?,?,1,?,?,?)`, [id, provider, authType, JSON.stringify({ apiKey: key }), stamp, stamp]);
}
function declaration(expectedRevision = null, override = {}, expiration = clock + 86_400_000) {
  return { expectedRevision, tier: "free", billingMode: "none", validUntil: expiration,
    models: [{ model, freeTier: true, nominalLimits: { rpd: 100 }, projectLimits: { rpm: 5, tpm: 10000, rpd: 2 },
      tariff: { input: "0", output: "0", cachedInput: null, maxInputTokens: 32768 }, earliestShutdown: null,
      providerDaily: { day, rpd: 2, observedAt: clock }, ...override }] };
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "gemini-resources-"));
  db = await createNodeSqliteAdapter(join(directory, "ledger.sqlite"), { manageSignals: false });
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  clock = Date.UTC(2026, 2, 8, 9);
  insert(ids[0], "fixture-first");
  insert(ids[1], "fixture-second");
  insert(ids[2], "fixture-third");
});
afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

it("collects bounded read-only pages and preserves exact identities and provider capabilities", async () => {
  const fetcher = vi.fn(async (url, options) => {
    expect(new URL(url).origin).toBe("https://generativelanguage.googleapis.com");
    expect(url).not.toContain("fixture-first");
    expect(options).toMatchObject({ method: "GET", redirect: "error", headers: { "x-goog-api-key": "fixture-first" } });
    return new URL(url).searchParams.has("pageToken") ? makeResponse({ models: [row(model + "-001")] })
      : makeResponse({ models: [row()], nextPageToken: "next" });
  });
  const lifecycle = createGeminiLifecycle(db, { proofKey, now, client: createGeminiResourceClient({ fetcher, now }) });
  expect(lifecycle.due(clock)).toBeNull();
  lifecycle.configure(ids[0], true, 5);
  expect(lifecycle.due(clock)).toBe(ids[0]);
  expect(await lifecycle.collect(ids[0])).toEqual({ state: "succeeded" });
  const result = lifecycle.status(ids[0]);
  expect(result.catalog.models).toEqual([model, model + "-001"].map(id => ({
    id, baseModelId: model, version: "001", inputTokenLimit: 32768, outputTokenLimit: 2048, methods: ["countTokens", "generateContent"],
  })));
  expect(result).toMatchObject({ catalogStatus: "current", dispatch: "not_authorized" });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(result)).not.toContain("fixture-first");
  expect(lifecycle.status(ids[1]).catalog).toBeNull();
});

it("preserves evidence after incomplete refresh and handles provider Retry-After without assuming inference quota", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(makeResponse({ models: [row()] }))
    .mockResolvedValueOnce(makeResponse({ models: [row()], nextPageToken: "next" }))
    .mockResolvedValueOnce(makeResponse({}, 206))
    .mockResolvedValueOnce(makeResponse({}, 429, { "retry-after": "120" }));
  const lifecycle = createGeminiLifecycle(db, { proofKey, now, client: createGeminiResourceClient({ fetcher, now }) });
  expect(await lifecycle.collect(ids[0], { manual: true })).toEqual({ state: "succeeded" });
  expect(await lifecycle.collect(ids[0], { manual: true })).toEqual({ state: "partial_response" });
  expect(lifecycle.status(ids[0]).catalog.models).toHaveLength(1);
  clock = lifecycle.status(ids[0]).nextAt;
  expect(await lifecycle.collect(ids[0], { manual: true })).toEqual({ state: "rate_limited" });
  expect(lifecycle.status(ids[0]).nextAt).toBe(clock + 120_000);
  expect(await lifecycle.collect(ids[1], { manual: true })).toEqual({ state: "backoff" });
  clock += 86_400_000;
  expect(lifecycle.status(ids[0]).catalogStatus).toBe("expired");
  expect(db.get("SELECT COUNT(*) AS count FROM budgetCommitments").count).toBe(0);
});

it("drops credential-scoped observations on rotation and excludes other Gemini products", async () => {
  const lifecycle = createGeminiLifecycle(db, { proofKey, now,
    client: createGeminiResourceClient({ fetcher: async () => makeResponse({ models: [row()] }), now }) });
  lifecycle.configure(ids[0], true, 5);
  await lifecycle.collect(ids[0]);
  db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({ apiKey: "fixture-rotated" }), ids[0]]);
  expect(lifecycle.status(ids[0])).toMatchObject({ credentialChanged: true, catalog: null });
  expect(lifecycle.due(clock + 600_000)).toBeNull();
  insert(ids[3], "fixture-cli", "gemini-cli", "oauth");
  expect(lifecycle.status(ids[3])).toBeNull();
});

it("counts local records once across a declared project and keeps independent projects separate", () => {
  const resources = createGeminiProjectResources(db, { proofKey, now });
  resources.bind(ids[0], "123", null);
  resources.bind(ids[1], "123", null);
  resources.bind(ids[2], "456", null);
  resources.declare(ids[0], declaration());
  clock += 1000;
  for (const [index, id] of ids.slice(0, 3).entries()) {
    db.run("INSERT INTO usageHistory(timestamp,provider,model,connectionId,tokens) VALUES (?,'gemini',?,?,?)",
      [new Date(clock).toISOString(), model, id, JSON.stringify({ prompt_tokens: (index + 1) * 10 })]);
  }
  for (const id of ids.slice(0, 2)) {
    const facts = resources.status(id, model);
    expect(facts).toMatchObject({ binding: { connectionCount: 2 }, quotas: {
      nominal: { rpd: 100 }, projectLimits: { rpd: 2 }, verifiedRemaining: null,
      local: { dayRequestRecords: 2, minuteInputTokens: "30", coverage: "partial" },
      providerReported: { rpd: 2 }, diagnostic: "reported_daily_usage_reaches_declared_limit",
    }, resourceEconomics: { tier: "free", monetaryAuthorization: "not_authorized", priceEvidenceUsableForReservation: false } });
  }
  expect(resources.status(ids[2], model)).toMatchObject({ quotas: {
    local: { dayRequestRecords: 1, minuteInputTokens: "30" }, projectLimits: null, verifiedRemaining: null } });
  resources.bind(ids[1], "456", resources.status(ids[1]).binding.revision);
  expect(resources.status(ids[2], model).quotas.local.dayRequestRecords).toBe(1);
});

it("does not give the same credential independent project capacity", () => {
  insert(ids[3], "fixture-first");
  const resources = createGeminiProjectResources(db, { proofKey, now });
  expect(resources.bind(ids[0], "123", null)).toBeTruthy();
  expect(resources.bind(ids[3], "456", null)).toBeNull();
  expect(resources.bind(ids[3], "123", null)).toBeTruthy();
  expect(resources.status(ids[0]).binding.connectionCount).toBe(2);
});

it("models paid-tier changes, keeps approvals separate and refuses expired declaration evidence", () => {
  const resources = createGeminiProjectResources(db, { proofKey, now });
  resources.bind(ids[0], "123", null);
  const first = resources.declare(ids[0], declaration());
  const paid = { ...declaration(first.revision, {
    tariff: { input: "1.25", output: "2.5", cachedInput: "0.125", maxInputTokens: 32768 },
    earliestShutdown: "2026-06-01", providerDaily: null }), tier: "paid", billingMode: "prepay" };
  expect(resources.declare(ids[0], paid)).toBeTruthy();
  expect(resources.declare(ids[0], paid)).toBe(false);
  expect(resources.status(ids[0], model).resourceEconomics).toMatchObject({
    tier: "paid", freeTierPublished: true, billingMode: "prepay", reference: { input: "1.25", unit: "per_million_tokens" },
    additionalChargeExclusion: "unproven", monetaryAuthorization: "not_authorized",
  });
  clock = paid.validUntil;
  expect(resources.status(ids[0], model)).toMatchObject({
    quotas: { declarationStatus: "expired", projectLimits: null, providerReported: null, verifiedRemaining: null },
    resourceEconomics: { tier: "unknown", freeTierPublished: null, reference: { status: "expired" } },
  });
});

it("renews at Pacific midnight through spring and fall daylight-saving transitions", () => {
  const spring = geminiQuotaWindow(Date.UTC(2026, 2, 8, 12));
  expect(spring).toEqual({ timeZone: "America/Los_Angeles", day, start: Date.UTC(2026, 2, 8, 8), resetsAt: Date.UTC(2026, 2, 9, 7) });
  const fall = geminiQuotaWindow(Date.UTC(2026, 10, 1, 12));
  expect(fall.resetsAt - fall.start).toBe(25 * 3_600_000);
  expect(geminiQuotaWindow(spring.resetsAt - 1).day).toBe(day);
  expect(geminiQuotaWindow(spring.resetsAt).day).toBe("2026-03-09");
});

it("admits operator metadata only with local admin authorization and preserves eligibility", async () => {
  const api = createSmartRouterAdminApi({ read: async () => db, verificationKey: () => proofKey, now,
    resolveSession: async token => token === "admin" ? { authenticated: true } : null });
  const headers = { origin: "http://localhost", "content-type": "application/json", "x-smart-router-admin": "1" };
  const post = (body, token = "admin", override = headers) => Object.assign(new Request("http://localhost/api/smart-router", {
    method: "POST", headers: override, body: JSON.stringify(body),
  }), { cookies: { get: () => ({ value: token }) } });
  const input = { action: "bind_gemini_project", connectionId: ids[0], projectNumber: "123", expectedRevision: null };
  expect((await api(post(input, "anonymous"))).status).toBe(401);
  expect((await api(post(input, "admin", { ...headers, origin: "http://elsewhere" }))).status).toBe(403);
  expect((await api(post(input))).status).toBe(200);
  db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
    VALUES (?,?,1,?,1,?,?)`, [ids[3], requestKey, new Date(clock).toISOString(), JSON.stringify(["gemini/" + model]),
    JSON.stringify({ mode: "restricted", connectionIds: [ids[0]] })]);
  const response = await api(post({ action: "simulate", keyId: ids[3], model: "gemini/" + model, text: "fixture", maxCompletionTokens: 32 }));
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.plan).toMatchObject({ dispatch: "not_authorized", order: [] });
  const selected = result.plan.considered.find(item => item.connectionId === ids[0]);
  expect(selected.reasons).toContain("unsupported_candidate");
  expect(selected.evidence.geminiEconomics.monetaryAuthorization).toBe("not_authorized");
  const excluded = result.plan.considered.find(item => item.connectionId === ids[1]);
  expect(excluded.reasons).toContain("connection_not_authorized");
  expect(excluded.evidence).not.toHaveProperty("geminiEconomics");
  expect(JSON.stringify(result)).not.toContain(requestKey);
  expect(db.get("SELECT COUNT(*) AS count FROM inferenceAttempts").count).toBe(0);
});

it("reports a model no longer listed for a credential without asserting global shutdown", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(makeResponse({ models: [row(), row(model + "-002")] }))
    .mockResolvedValueOnce(makeResponse({ models: [row()] }));
  const lifecycle = createGeminiLifecycle(db, { proofKey, now, client: createGeminiResourceClient({ fetcher, now }) });
  await lifecycle.collect(ids[0], { manual: true });
  clock += 1000;
  await lifecycle.collect(ids[0], { manual: true });
  const observation = lifecycle.status(ids[0]);
  expect(observation.catalog.models.map(item => item.id)).toEqual([model]);
  expect(observation.history[0].changes).toEqual([
    { kind: "credential_listing_changed", model: model + "-002", before: true, after: false },
  ]);
});

it("keeps the live catalog complete when methods are absent and retains explicit empty methods", async () => {
  const client = createGeminiResourceClient({ fetcher: async () => makeResponse({ models: liveMetadata.models }), now });
  const { models } = await client.catalog("fixture-api-key");
  expect(models.map(({ id, methods }) => [id, methods])).toEqual([
    ["gemini-fixture", ["generateContent"]], ["gemini-unknown-methods", null], ["gemini-no-methods", []],
  ]);
});
