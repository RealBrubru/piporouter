import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createQuotaEnforcementRepository } from "@/lib/db/repos/quotaEnforcementRepo.js";
import { insertRetained, readUnresolvedSubmissions, retainedRecords } from "@/lib/quota/retainedExposure.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { protectedGatewayFile } from "@/lib/routing/protectedGatewayStore.js";
import { recoverProtectedGateway } from "@/lib/routing/protectedGatewayRecovery.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { validTextRequest } from "@/lib/quota/openAiProtectedRequest.js";

// The native TLS transport is replaced by a loopback peer, so attempts carry the
// same evidence as a live deployment and nothing can leave the machine.
const upstream = vi.hoisted(() => ({ origin: null }));
vi.mock("node:https", async () => {
  const { request } = await import("node:http");
  const https = (url, options, callback) => {
    if (url.hostname !== "api.openai.com") throw new Error("unexpected destination");
    return request(new URL(url.pathname, upstream.origin), options, callback);
  };
  return { request: https, default: { request: https } };
});

// Each case provisions a store in a child process, which is slow on a loaded disk.
vi.setConfig({ testTimeout: 30_000 });

const DAY = 86_400_000, MINUTE = 60_000;
const model = "gpt-5.6-luna";
// A fixed, controlled clock: neither provisioning nor the cases read the real UTC time.
const START = Date.UTC(2027, 0, 14, 12);
const store = "a".repeat(64), credential = "fixture-transport-credential";
const digest = value => createHash("sha256").update(value).digest("hex");
let peer, calls, respond, directory, db, gateway, clock, today, localKey, inventory;
const now = () => clock;
const currentInventory = () => ({ observedAt: clock, complete: true, stores: 1, storeDigests: [store], fingerprints: [] });

const ok = res => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fine" } }],
    usage: { prompt_tokens: 40, completion_tokens: 8 } }));
};
const failed = res => { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); };

beforeAll(async () => {
  peer = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => { calls.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks)) }); respond(res); });
  });
  await new Promise(done => peer.listen(0, "127.0.0.1", done));
  upstream.origin = `http://127.0.0.1:${peer.address().port}`;
});
afterAll(() => { peer.closeAllConnections(); return new Promise(done => peer.close(done)); });

function provision({ localCap = 1_000_000, ...overrides } = {}) {
  const input = {
    model, localApiKey: localKey, inputPaddingPercent: 150, maxBodyBytes: 65536, maxCompletionTokens: 1024,
    conversation: true, reasoningEffort: "low", resumeAfterIdle: true, strategy: "priority_order", allowColdStart: true,
    credentialInventory: { storeDigests: [store] },
    connections: [{ openAiOrganizationId: "org_fixture", projectId: "proj_fixture", nominalTokens: 10_000_000,
      localCap, safetyMargin: 0.2, acceptResidualRisk: true, acceptUnknownExternalUse: true,
      scopeCheck: { method: "openai-project-key-metadata-v1", organizationId: "org_fixture", projectId: "proj_fixture", serviceAccountId: "svc_fixture", checkedAt: START },
      issuance: { object: "organization.project.service_account", api_key: {
        object: "organization.project.service_account.api_key", id: "key_fixture", value: credential,
        created_at: Math.floor(START / 1000) - 60 } } }],
    ...overrides,
  };
  const storeDirectory = join(directory, "store");
  execFileSync(process.execPath, ["--import", `data:text/javascript,Date.now=()=>${START}`,
    resolve("..", "scripts/quota-guard-pilot.mjs"), "init", storeDirectory, "--smart-router-multi"],
    { input: JSON.stringify(input), stdio: ["pipe", "ignore", "pipe"] });
  return storeDirectory;
}

async function open(options = {}) {
  db ??= await openQuotaPilotWriter(protectedGatewayFile(join(directory, "store")), { manageSignals: false });
  gateway = await createProtectedGateway({ db, conventionalCredentialInventory: () => inventory(), mode: "quota_guard",
    expectedKeyId: "pilot-local", now, ...options });
}
const restart = async options => { await gateway.close(); gateway = null; await open(options); };

/** Provision, seal tomorrow and move the clock inside that window. */
async function start(options, gatewayOptions) {
  provision(options);
  await open(gatewayOptions);
  clock = today + DAY + MINUTE;
}

async function ask(messages, extra = {}) {
  const response = await gateway.handle(new Request("http://127.0.0.1/v1/chat/completions", { method: "POST",
    headers: { authorization: `Bearer ${localKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: `openai/${model}`, messages, max_completion_tokens: 1024, ...extra }) }));
  const body = await response.json().catch(() => null);
  return { status: response.status, code: body?.error?.code ?? null };
}
const hello = [{ role: "system", content: "Be brief." }, { role: "user", content: "hello" }];
const followUp = [...hello, { role: "assistant", content: "fine" }, { role: "user", content: "and now?" }];
const decisions = () => db.all("SELECT state, windowStart FROM quotaEnforcementDecisions ORDER BY rowid");

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openai-daily-"));
  calls = []; respond = ok; gateway = null; db = null;
  clock = START;
  today = clock - clock % DAY;
  inventory = currentInventory;
  localKey = "pr-protected-" + randomBytes(32).toString("hex");
});
afterEach(async () => {
  peer.closeAllConnections();
  await gateway?.close();
  db?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("text conversation", () => {
  it("sends the whole history with the server-owned effort and estimates the complete body", async () => {
    await start();
    expect(await ask(hello)).toMatchObject({ status: 200 });
    clock += MINUTE;
    expect(await ask(followUp)).toMatchObject({ status: 200 });
    expect(calls.map(call => call.path)).toEqual(["/v1/chat/completions", "/v1/chat/completions"]);
    expect(calls[1].body).toEqual({ model, messages: followUp, max_completion_tokens: 1024, stream: false, n: 1,
      reasoning_effort: "low" });
    const { quantity } = db.all("SELECT submission AS quantity FROM quotaEnforcementDecisions ORDER BY rowid")[1];
    const bytes = Buffer.byteLength(JSON.stringify(calls[1].body), "utf8");
    expect(JSON.parse(quantity).estimate.inputTokens).toBe(String(Math.ceil(bytes * 1.5)));
    expect(decisions().map(row => row.state)).toEqual(["measured", "measured"]);
  });

  it("refuses tools, streaming, another effort and a longer output before any dispatch", async () => {
    await start();
    for (const extra of [{ tools: [] }, { stream: true }, { reasoning_effort: "high" }, { max_completion_tokens: 1025 }]) {
      expect((await ask(hello, extra)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await ask([...hello, { role: "tool", content: "1" }])).status).toBe(400);
    expect((await ask([{ role: "user", content: "x".repeat(70_000) }])).status).toBeGreaterThanOrEqual(400);
    expect(calls).toEqual([]);
    expect(decisions()).toEqual([]);
  });

  it("keeps history refused for a profile that did not enable it", () => {
    const body = { model: "openai/x", messages: followUp, max_completion_tokens: 4 };
    expect(validTextRequest(body, "openai/x")).toBe(false);
    expect(validTextRequest({ ...body, messages: hello, reasoning_effort: "low" }, "openai/x")).toBe(false);
  });
});

describe("resuming after idle", () => {
  it("admits the next turn after the evidence expired, only when enabled", async () => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    clock += 60 * MINUTE;
    expect((await ask(followUp)).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("stays closed after idle without the explicit option", async () => {
    await start({ resumeAfterIdle: false, credentialInventory: undefined });
    expect((await ask(hello)).status).toBe(200);
    clock += 6 * MINUTE;
    expect(await ask(followUp)).toEqual({ status: 403, code: "no_eligible_candidate" });
    expect(calls).toHaveLength(1);
  });

  it("does not resume after a known failure or keep a retry or fallback", async () => {
    await start();
    respond = failed;
    expect((await ask(hello)).status).toBeGreaterThanOrEqual(400);
    for (const idle of [MINUTE, 60 * MINUTE]) {
      clock += idle;
      respond = ok;
      expect((await ask(hello)).status).toBe(403);
    }
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["revoked consent", () => db.run("UPDATE quotaGuardPolicies SET acceptance=NULL")],
    ["a replaced credential", () => db.run("UPDATE providerConnections SET data=?,updatedAt=?",
      [JSON.stringify({ apiKey: "fixture-other" }), new Date(clock).toISOString()])],
    ["a model cooldown", () => db.run("UPDATE providerConnections SET data=json_set(data,'$.rateLimitedUntil',?)",
      [new Date(clock + 3 * 60 * MINUTE).toISOString()])],
  ])("revalidates %s before resuming", async (_label, change) => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    clock += 60 * MINUTE;
    change();
    expect((await ask(followUp)).status).toBeGreaterThanOrEqual(400);
    expect(calls).toHaveLength(1);
  });
});

describe("unresolved submissions", () => {
  /** The peer has the request, then the gateway deadline expires: no wall clock involved. */
  function timeoutAfterSend() {
    const deadline = new AbortController();
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    respond = () => { spy.mockRestore(); deadline.abort(new DOMException("deadline", "TimeoutError")); };
  }
  const incomplete = res => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fine" } }] }));
  };

  it.each([["a timeout after a possible send", timeoutAfterSend], ["HTTP 200 without complete usage", () => { respond = incomplete; }]])(
    "blocks every later dispatch after %s, with fresh or stale evidence", async (_label, fail) => {
      await start();
      expect((await ask(hello)).status).toBe(200);
      clock += MINUTE;
      fail();
      await ask(followUp);
      respond = ok;
      // The earlier success stays fresh for five minutes; this was the gap.
      for (const later of [1, MINUTE, 60 * MINUTE]) {
        clock += later;
        expect((await ask(followUp)).status).toBe(403);
      }
      expect(calls).toHaveLength(2);
      expect(decisions().map(row => row.state)).toEqual(["measured", "dispatch_possible"]);
      expect(db.all("SELECT COUNT(*) AS count FROM inferenceAttemptEvents WHERE kind='usage'")[0].count).toBe(1);

      await gateway.close(); gateway = null;
      clock = today + 2 * DAY - 10 * MINUTE;
      await expect(open()).rejects.toThrow("admission_previous_commitments_unresolved");
      expect(decisions().map(row => row.state)).toEqual(["measured", "dispatch_possible"]);
    });

  it("lets only one of two concurrent turns pass the persistent barrier", async () => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    clock += MINUTE;
    const held = [];
    respond = res => held.push(res);
    const turns = [ask(followUp), ask(followUp)];
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect((await Promise.race(turns)).status).toBe(403);
    ok(held[0]);
    expect((await Promise.all(turns)).map(turn => turn.status).sort()).toEqual([200, 403]);
    expect(calls).toHaveLength(2);
    expect(decisions().map(row => row.state).filter(state => state === "measured")).toHaveLength(2);
    expect(decisions().some(row => row.state === "dispatch_possible")).toBe(false);
  });

  it("enables the single-submission policy and refuses while any earlier one is unresolved", async () => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    clock += MINUTE;
    expect(db.get("SELECT json_extract(settings,'$.unresolvedBlocksDispatch') AS flag FROM quotaGuardPolicies").flag).toBe(1);
    db.run("UPDATE quotaEnforcementDecisions SET state='dispatch_possible',measured=NULL,usageEventId=NULL,attributionEvidenceId=NULL");
    expect((await ask(followUp)).status).toBe(403);
    expect(calls).toHaveLength(1);
  });
});

describe("retained exposure", () => {
  const incomplete = res => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ model, choices: [] })); };
  const review = () => readUnresolvedSubmissions(db);
  const approve = () => { for (const { key, value } of retainedRecords(review(), clock)) db.run(insertRetained, [key, value]); };
  const used = () => createQuotaEnforcementRepository(db, { now, mode: "quota_guard" })
    .inspectGuardCapacity(db.get("SELECT organizationId, groupId FROM quotaGuardPolicies"), clock).local?.used;

  it.each([["a provider error", failed, "provider_error", 500], ["an answer without usage", incomplete, "answered_without_usage", 200]])(
    "keeps the full reservation after %s, admits again, and counts it in the next day too", async (_label, respondWith, outcome, httpStatus) => {
      await start();
      respond = respondWith;
      await ask(hello);
      respond = ok;
      const [found] = review(), before = db.all("SELECT * FROM quotaEnforcementDecisions"), attempts = db.all("SELECT * FROM inferenceAttempts");
      expect(found).toMatchObject({ outcome, httpStatus, unit: "tokens", refusal: null, windowStart: today + DAY });
      expect((await ask(hello)).status).toBe(403);
      approve();
      approve(); // repeated
      expect(db.get("SELECT COUNT(*) AS n FROM kv WHERE scope='retainedExposure'").n).toBe(1);
      expect(review()).toEqual([]);
      expect([db.all("SELECT * FROM quotaEnforcementDecisions"), db.all("SELECT * FROM inferenceAttempts")]).toEqual([before, attempts]);
      expect(used()).toBe(found.reserved);
      expect((await ask(hello)).status).toBe(200);
      expect(calls).toHaveLength(2);
      expect(used()).toBe(String(BigInt(found.reserved) + 48n));
      expect(decisions().map(row => row.state)).toEqual(["dispatch_possible", "measured"]);
      // OpenAI can finish after the local timeout, so the next window counts the reservation too.
      const used0 = (credentialTokens, at = clock) => createQuotaEnforcementRepository(db, { now, mode: "quota_guard" }).inspectGuardCapacity({
        ...db.get("SELECT organizationId, groupId FROM quotaGuardPolicies"), priorUsage: { externalTokens: "0", credentialTokens, previousTokens: "0" } }, at);
      clock = today + 2 * DAY - 10 * MINUTE;
      await restart();
      clock = today + 2 * DAY + MINUTE;
      expect(used()).toBe(found.reserved);
      expect(used0(found.reserved)).toMatchObject({ reason: null, local: { used: found.reserved } }); // attributed to this day: counted once
      expect(used0(String(BigInt(found.reserved) + 1n)).reason).toBe("dedicated_usage_unattributed");
      expect((await ask(hello)).status).toBe(200);
      expect(used()).toBe(String(BigInt(found.reserved) + 48n));
      // Two days later it no longer counts, and its own record is still the same.
      clock = today + 3 * DAY - 10 * MINUTE;
      await restart();
      clock = today + 3 * DAY + MINUTE;
      expect((await ask(hello)).status).toBe(200);
      expect(used()).toBe("48");
      expect(used0("49").reason).toBe("dedicated_usage_unattributed");
      expect(decisions()[0]).toEqual({ state: "dispatch_possible", windowStart: today + DAY });
    });

  it("still refuses when the kept reservation leaves no room", async () => {
    await start({ localCap: 3000 });
    respond = failed;
    await ask(hello);
    respond = ok;
    approve();
    expect((await ask(hello)).status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  it("keeps the next day closed when the carried reservation leaves no room there", async () => {
    await start({ localCap: 3000 });
    respond = failed;
    await ask(hello);
    respond = ok;
    approve();
    clock = today + 2 * DAY - 10 * MINUTE;
    await restart();
    clock = today + 2 * DAY + MINUTE;
    expect((await ask(hello)).status).toBe(403);
    clock = today + 3 * DAY - 10 * MINUTE;
    await restart();
    clock = today + 3 * DAY + MINUTE;
    expect((await ask(hello)).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("lets only one of two concurrent turns pass, and a new unknown result blocks again", async () => {
    await start();
    respond = failed;
    await ask(hello);
    approve();
    const turns = await Promise.all([ask(hello), ask(hello)]);
    expect(turns.every(turn => turn.status >= 400)).toBe(true);
    expect(calls).toHaveLength(2);
    respond = ok;
    expect((await ask(hello)).status).toBe(403);
    expect(review()).toHaveLength(1);
  });

  it("ends with later evidence, and complete usage replaces the reservation once", async () => {
    await start();
    respond = failed;
    await ask(hello);
    respond = ok;
    approve();
    const repository = createQuotaEnforcementRepository(db, { now, mode: "quota_guard" });
    const { id: attemptId, version } = db.get("SELECT id, version FROM inferenceAttempts");
    const event = repository.recordUsage({ attemptId, eventId: randomUUID(), expectedVersion: version, occurredAt: clock, knownAt: clock,
      usage: { quality: "measured", source: "provider", completeness: "complete", inputTokens: "40", outputTokens: "8" } });
    expect(review()).toHaveLength(1);
    expect((await ask(hello)).status).toBe(403);
    expect(repository.settle({ attemptId, attribution: { windowStart: today + DAY, usageEventId: event.eventId, evidenceId: randomUUID() } }).state).toBe("measured");
    expect(used()).toBe("48");
    expect((await ask(hello)).status).toBe(200);
    clock = today + 2 * DAY - 10 * MINUTE;
    await restart();
    expect(gateway.admission().start).toBe(today + 2 * DAY);
  });

  it("does not offer it without a safe bound", async () => {
    await start();
    respond = res => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ model: "gpt-5.6", choices: [], usage: { prompt_tokens: 40, completion_tokens: 8 } })); };
    await ask(hello);
    expect(review()[0].refusal).toBe("exposure_unbounded"); // another model
    const set = (sql, ...values) => { db.run("SAVEPOINT x"); db.run(sql, values); const { refusal } = review()[0]; db.run("ROLLBACK TO x"); db.run("RELEASE x"); return refusal; };
    const model56 = "UPDATE inferenceAttemptEvents SET details=json_set(details,'$.returnedModel',?) WHERE kind='returned_model'";
    db.run(model56, [model]);
    expect(review()[0].refusal).toBe(null);
    expect(set("UPDATE inferenceAttempts SET dispatchAt=?", today + 2 * DAY)).toBe("exposure_period_unclear");
    expect(set("UPDATE inferenceAttempts SET dispatchAt=?", today + 2 * DAY - 1)).toBe(null); // counted on both sides of midnight
    expect(set("UPDATE inferenceAttemptEvents SET details=json_set(details,'$.outputTokens','1025') WHERE kind='usage'")).toBe("exposure_unbounded");
    expect(set("UPDATE inferenceAttempts SET state='response_observed', outcome=NULL")).toBe("submission_in_progress");
  });
});

describe("credential identity and exclusivity", () => {
  it.each([
    ["absent", () => null],
    ["incomplete", () => ({ ...currentInventory(), complete: false })],
    ["expired", () => ({ ...currentInventory(), observedAt: clock - 60_000 })],
    ["missing a provisioned store", () => ({ ...currentInventory(), storeDigests: ["b".repeat(64)] })],
  ])("refuses an inventory that is %s, before activation and before dispatch", async (_label, broken) => {
    provision();
    inventory = broken;
    await expect(open()).rejects.toThrow("conventional_inventory_unavailable");
    inventory = currentInventory;
    await open();
    clock = today + DAY + MINUTE;
    inventory = broken;
    expect(await ask(hello)).toEqual({ status: 503, code: "protected_inventory_unavailable" });
    expect(calls).toEqual([]);
  });

  it("refuses a conventional copy of the credential, also when it appears at the barrier", async () => {
    const copied = () => ({ ...currentInventory(), fingerprints: [digest(credential)] });
    provision();
    inventory = copied;
    await expect(open()).rejects.toThrow("conventional_credential_conflict");
    inventory = () => decisions().some(row => row.state === "reserved") ? copied() : currentInventory();
    await open();
    clock = today + DAY + MINUTE;
    expect((await ask(hello)).status).toBe(403);
    expect(calls).toEqual([]);
    expect(decisions().map(row => row.state)).toEqual(["released"]);
    expect(db.get("SELECT COUNT(*) AS count FROM inferenceAttempts WHERE dispatchAt IS NOT NULL").count).toBe(0);
  });

  it("accepts an added store, and refuses an unverified scope or a gateway without inventory", async () => {
    provision();
    inventory = () => ({ ...currentInventory(), storeDigests: [store, "b".repeat(64)] });
    await open();
    await gateway.close(); gateway = null;
    await expect(createProtectedGateway({ db, conventionalDb: { all: () => [] }, mode: "quota_guard",
      expectedKeyId: "pilot-local", now })).rejects.toThrow("conventional_inventory_unavailable");
    db.run("UPDATE kv SET value=json_set(value,'$.projectId','proj_other') WHERE scope='quotaGuardOpenAiScopeCheck'");
    await expect(open()).rejects.toThrow("provider_scope_unverified");
  });

  it("does not provision daily use without the provider scope check", () => {
    expect(() => provision({ connections: [{ openAiOrganizationId: "org_fixture", projectId: "proj_fixture",
      nominalTokens: 10_000_000, localCap: 1000, safetyMargin: 0.2, acceptResidualRisk: true, acceptUnknownExternalUse: true,
      issuance: { object: "organization.project.service_account", api_key: { id: "key_fixture", value: credential,
        object: "organization.project.service_account.api_key", created_at: Math.floor(START / 1000) - 60 } } }] })).toThrow();
  });
});

describe("reported admission", () => {
  it("never reports a refused personal lane as open", async () => {
    const { readOpenAiStatus } = await import("../../scripts/hermes-dogfood-openai.mjs");
    await start();
    expect((await ask(hello)).status).toBe(200);
    const inventoryFile = join(directory, "inventory.json"), admissionFile = join(directory, "admission.json");
    writeFileSync(admissionFile, JSON.stringify({ reason: null, admission: gateway.admission() }));
    const observe = extra => writeFileSync(inventoryFile, JSON.stringify({ stores: 1, ...currentInventory(), ...extra }));
    const read = async (extra = {}) => (await readOpenAiStatus({ root: join(directory, "store"), inventoryFile, admissionFile,
      settings: { model: `openai/${model}`, localCap: 1_000_000, safetyMargin: 0.2, bodyBytes: 65536, ...extra } }, clock)).admission;
    observe();
    expect(await read()).toBe("open");
    expect(await read({ bodyBytes: "65536" })).toBe("closed: lane_body_limit_invalid");
    observe({ storeDigests: [] });
    expect(await read()).toBe("closed: conventional inventory unavailable");
    observe({ fingerprints: [createHash("sha256").update(credential).digest("hex")] });
    expect(await read()).toBe("closed: conventional_credential_conflict");
    observe();
    db.run("UPDATE kv SET value=json_set(value,'$.expiresAt',?) WHERE scope='quotaGuardOpenAiIssuance'", [clock]);
    expect(await read()).toBe("closed: credential_expired");
    db.run("UPDATE kv SET value=json_set(value,'$.expiresAt',NULL) WHERE scope='quotaGuardOpenAiIssuance'");
    db.run("DELETE FROM kv WHERE scope='quotaGuardAdmission'");
    expect(await read()).toBe("closed: admission evidence missing");
  });
});

describe("slow answers, shutdown and midnight", () => {
  const margin = { drainMarginMs: 10 * MINUTE };

  it("finishes and accounts an accepted submission while closing", async () => {
    await start(undefined, margin);
    let held;
    respond = res => { held = res; };
    const turn = ask(hello);
    await vi.waitFor(() => expect(held).toBeDefined());
    const closing = gateway.close();
    expect((await ask(followUp)).code).toBe("protected_gateway_closed");
    ok(held);
    expect((await turn).status).toBe(200);
    await closing;
    expect(decisions().map(row => row.state)).toEqual(["measured"]);
    expect(db.all("SELECT COUNT(*) AS count FROM inferenceCoverageEpochs WHERE closedAt IS NULL")[0].count).toBe(0);
    gateway = null;
  });

  it("stops dispatching before midnight so an accepted answer stays in its own day", async () => {
    await start(undefined, margin);
    clock = today + 2 * DAY - 10 * MINUTE - 1;
    respond = res => { clock += 89_000; ok(res); }; // as slow as the deadline allows
    expect((await ask(hello)).status).toBe(200);
    expect((await ask(hello)).code).toBe("protected_utc_admission_unavailable");
    expect(decisions().map(row => row.state)).toEqual(["measured"]);
    expect(calls).toHaveLength(1);
  });

  it("keeps a submission unresolved and the next day closed if the answer crosses midnight", async () => {
    await start(); // without the margin, to show what it prevents
    clock = today + 2 * DAY - 1;
    respond = res => { clock += 2; ok(res); };
    await ask(hello);
    expect(decisions().map(row => row.state)).toEqual(["dispatch_possible"]);
    await gateway.close(); gateway = null;
    await expect(open()).rejects.toThrow("admission_previous_commitments_unresolved");
  });
});

describe("daily window and restarts", () => {
  it("renews with a restart before midnight and resumes in the new window", async () => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    clock = today + 2 * DAY - 10 * MINUTE;
    await restart();
    expect(await ask(followUp)).toEqual({ status: 503, code: "protected_utc_admission_unavailable" });
    clock = today + 2 * DAY + MINUTE;
    expect((await ask(followUp)).status).toBe(200);
    expect(decisions().map(row => row.windowStart)).toEqual([today + DAY, today + 2 * DAY]);
  });

  it("closes the rest of the day after a restart inside the window", async () => {
    await start();
    await restart();
    expect((await ask(hello)).code).toBe("protected_utc_admission_unavailable");
    expect(calls).toEqual([]);
  });

  it("refuses a second owner and needs offline recovery after an unclean exit", async () => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    await expect(createProtectedGateway({ db, conventionalCredentialInventory: currentInventory, mode: "quota_guard",
      expectedKeyId: "pilot-local", now })).rejects.toThrow("unrecovered owner epoch");
    db.close(); db = null; gateway = null; // the owner dies without closing
    rmSync(join(directory, "store/db/.quota-guard-owner"));
    await expect(open()).rejects.toThrow("unrecovered owner epoch");
    await recoverProtectedGateway(db, { now });
    expect(decisions().map(row => row.state)).toEqual(["measured"]);
    await open();
    expect((await ask(hello)).code).toBe("protected_utc_admission_unavailable");
    clock = today + 2 * DAY + MINUTE;
    expect((await ask(hello)).status).toBe(200);
  });

  it("preserves the dispatch barrier through offline recovery and another owner's startup", async () => {
    await start();
    respond = res => { res.writeHead(500); res.end(); };
    await ask(hello);
    expect(calls).toHaveLength(1);
    expect(decisions().map(row => row.state)).toEqual(["dispatch_possible"]);
    db.close(); db = null; gateway = null;
    rmSync(join(directory, "store/db/.quota-guard-owner"));
    await expect(open()).rejects.toThrow("unrecovered owner epoch");
    clock = today + 2 * DAY - 10 * MINUTE;
    expect(await recoverProtectedGateway(db, { now })).toMatchObject({ releasedGuard: 0 });
    expect(await recoverProtectedGateway(db, { now })).toMatchObject({ releasedGuard: 0 });
    expect(decisions().map(row => row.state)).toEqual(["dispatch_possible"]);
    expect(db.get("SELECT COUNT(*) AS count FROM inferenceAttemptEvents WHERE kind='dispatch'").count).toBe(1);
    await expect(open()).rejects.toThrow("admission_previous_commitments_unresolved");
  });

  it("refuses a turn that exceeds the persisted local cap, also after renewal", async () => {
    await start({ localCap: 3000 }); // a 20% margin leaves 2400 estimated tokens
    const big = [{ role: "user", content: "x".repeat(2000) }];
    expect((await ask(hello)).status).toBe(200);
    clock += MINUTE;
    expect((await ask(big)).status).toBe(403);
    clock = today + 2 * DAY - 10 * MINUTE;
    await restart();
    clock = today + 2 * DAY + MINUTE;
    expect((await ask(big)).status).toBe(403);
    expect((await ask(hello)).status).toBe(200);
    expect(calls).toHaveLength(2);
  });
});

describe("host side", () => {
  const script = path => readFileSync(resolve("..", path), "utf8");
  const number = (path, pattern) => Number(script(path).match(pattern)[1].replaceAll("_", ""));

  it("keeps every outer deadline longer than the submission deadline", () => {
    const submission = number("scripts/openai-daily.mjs", /SUBMISSION_TIMEOUT_MS = ([0-9_]+)/) / 1000;
    const relayIdle = number("scripts/openai-daily/relay.py", /IDLE_TIMEOUT = (\d+)/);
    const profile = "scripts/openai-daily/templates/profile.yaml";
    const drain = number("scripts/openai-daily/manage", /docker stop --time (\d+)/);
    expect(number("scripts/openai-daily/manage", /--stop-timeout (\d+)/)).toBe(drain);
    for (const outer of [relayIdle, drain, number(profile, /request_timeout_seconds: (\d+)/),
      number(profile, /stale_timeout_seconds: (\d+)/), number("scripts/hermes-dogfood/chat.py", /run_budget_seconds=(\d+) if text_only/)]) {
      expect(outer).toBeGreaterThan(submission);
    }
    expect(number("scripts/openai-daily/templates/gateway.service", /TimeoutStopSec=(\d+)/)).toBeGreaterThan(drain);
    // Renewal at 23:50 and the in-gateway margin both leave room for one full drain before midnight.
    expect(number("scripts/openai-daily.mjs", /DRAIN_MARGIN_MS = ([0-9_]+)/) / 1000).toBeGreaterThan(drain);
  });

  it("verifies the official project key metadata against the private issuance", () => {
    execFileSync("python3", ["-B", "-c", `
from provision import verify_project_key
issued = {"id": "svc_fixture", "api_key": {"id": "key_fixture", "created_at": 100, "value": "synthetic"}}
active = {"id": "key_fixture", "created_at": 100, "object": "organization.project.api_key",
          "status": "active", "owner_project_access": "active",
          "owner": {"type": "service_account", "service_account": {"id": "svc_fixture"}}}

def reader(metadata):
    def read(path, bearer):
        assert path == "/organization/projects/proj_fixture/api_keys/key_fixture"
        assert bearer == "synthetic-admin"
        return metadata
    return read

assert verify_project_key(issued, "proj_fixture", "synthetic-admin", reader(active))["value"] == "synthetic"
for mismatch in ({"id": "key_other"}, {"status": "inactive"}, {"created_at": 101},
                 {"owner_project_access": "inactive"}, {"expires_at": 100}, {"owner": {"type": "user"}},
                 {"owner": {"type": "service_account", "service_account": {"id": "svc_other"}}}):
    try:
        verify_project_key(issued, "proj_fixture", "synthetic-admin", reader({**active, **mismatch}))
    except ValueError:
        continue
    raise AssertionError("Accepted incompatible project key metadata")
`], { cwd: resolve("..", "scripts/openai-daily") });
  });

  it("builds the inventory read-only from the declared stores and refuses an incomplete one", () => {
    const file = join(directory, "conventional.sqlite");
    const collect = stores => JSON.parse(execFileSync("python3", ["-B", "-c",
      "import json,sys,inventory; print(json.dumps(inventory.collect({'conventionalStores': json.loads(sys.argv[1])})))",
      JSON.stringify(stores)], { cwd: resolve("..", "scripts/openai-daily"), env: { ...process.env, HOME: directory } }));
    execFileSync("python3", ["-c", "import json,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); " +
      "c.execute('CREATE TABLE providerConnections(data TEXT)'); " +
      "c.execute('INSERT INTO providerConnections VALUES (?)',(json.dumps({'apiKey':sys.argv[2]}),)); c.commit()", file, credential]);
    expect(collect([file])).toMatchObject({ complete: true, stores: 1, fingerprints: [digest(credential)] });
    for (const stores of [[], [file, join(directory, "absent.sqlite")], ["relative.sqlite"]]) {
      expect(collect(stores)).toMatchObject({ complete: false, fingerprints: [] });
    }
    writeFileSync(join(directory, "broken.sqlite"), "not a database");
    expect(collect([join(directory, "broken.sqlite")]).complete).toBe(false);
  });
});
