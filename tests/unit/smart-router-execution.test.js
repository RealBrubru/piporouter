import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBudgetExecutionBindings } from "@/lib/budget/budgetSimulationBindings.js";
import { BUDGET_EXECUTION_RISK_VERSION } from "@/lib/budget/budgetExecutionConstants.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { createUnifiedResourceRouting } from "@/lib/routing/unifiedResourceRouting.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createAttemptRegistryRepository } from "@/lib/db/repos/attemptRegistryRepo.js";
import { createQuotaEnforcementRepository } from "@/lib/db/repos/quotaEnforcementRepo.js";
import { createQuotaRepository } from "@/lib/db/repos/quotaRepo.js";
import { markGuardPilotDirectory } from "@/lib/quota/guardPilotFiles.js";
import { createGuardPilotListener } from "@/lib/quota/guardPilotListener.js";
import { readOpenAiGuardBinding, recordOpenAiGuardIssuance } from "@/lib/quota/openAiGuardBinding.js";
import { GUARD_NATIVE_EPOCH, GUARD_NATIVE_LIVE_EPOCH } from "@/lib/quota/quotaGuardCoverage.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { QUOTA_GUARD_RISK_VERSION } from "@/lib/quota/quotaGuard.js";
import { createSmartRouterExecution } from "@/lib/routing/smartRouterExecution.js";
import { readSmartRouterPreferences, writeSmartRouterPreferences } from "@/lib/routing/smartRouterPreferences.js";

const start = Date.UTC(2026, 4, 1);
const day = 86_400_000;
const chosen = "10000000-0000-4000-8000-000000000002";
const other = "10000000-0000-4000-8000-000000000001";
const model = "gpt-5.4-nano";
const snapshot = "gpt-5.4-nano-2026-03-17";
const localToken = "fixture-router-local-token";
const profile = { model, inputPaddingPercent: 150, maxBodyBytes: 1024, maxCompletionTokens: 32 };
const resource = { organizationId: "fixture-org", groupId: "fixture-group" };
const settings = { ...resource, source: "local_only", localCap: "1000", estimator: profile,
  zeroAdditionalChargesRequired: false, maxCollectionAgeMs: 1000, maxObservationTailMs: 1000, maxReportingLagMs: 0 };
const json = { model: "openai/" + model, messages: [{ role: "user", content: "synthetic" }], max_completion_tokens: 4 };
const listen = server => new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
let directory, db, clock, policy, router, ingress, upstream, calls, respond;
const now = () => clock;

function reply(res, { status = 200, returned = snapshot, usage = { prompt_tokens: 12, completion_tokens: 4 } } = {}) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ model: returned, choices: [{ finish_reason: "stop" }], usage }));
}

function observe(connectionId, { instrumentation = "openai-direct-v3", binding = { status: "unknown" }, status = 200 } = {}) {
  const registry = createAttemptRegistryRepository(db, { now });
  const at = clock - 20, epochId = randomUUID(), attemptId = randomUUID();
  registry.openEpoch({ id: epochId, instanceId: randomUUID(), route: "chat_completions", operation: "chat", transport: "http",
    instrumentationVersion: instrumentation, openedAt: at, barrierCertified: instrumentation !== "openai-direct-v3" });
  let version = registry.prepare({ request: { id: randomUUID(), route: "chat_completions", requestedModel: json.model, receivedAt: at },
    attempt: { id: attemptId, epochId, provider: "openai", connectionId, purpose: "primary" },
    eventId: randomUUID(), occurredAt: at, knownAt: at }).version;
  const event = () => ({ attemptId, expectedVersion: version, eventId: randomUUID(), occurredAt: at, knownAt: at });
  version = registry.markDispatchPossible({ ...event(), sentModel: model, binding }).version;
  version = registry.acknowledge({ ...event(), source: "transport", providerAccepted: "unknown", httpStatus: status }).version;
  version = registry.recordUsage({ ...event(), usage: { inputTokens: "2", outputTokens: "1",
    quality: "measured", source: "provider", completeness: "complete" } }).version;
  registry.finish({ ...event(), state: "closed", outcome: "completed" });
}

async function stage({ observeChosen = true, cap, expires, priorNative, chosenStatus, ...options } = {}) {
  if (cap) accept({ ...settings, localCap: cap });
  const apiKey = { id: "fixture-tracking", object: "organization.project.service_account.api_key",
    created_at: (start - 10_000) / 1000, value: "fixture-own-transport-credential", expires_at: expires };
  recordOpenAiGuardIssuance(db, { connectionId: chosen, projectId: "fixture-project", apiKey, at: now() });
  if (observeChosen) observe(chosen, { status: chosenStatus });
  if (priorNative) {
    const proof = readOpenAiGuardBinding(db, { connectionId: chosen, model, at: now(), requireIssuance: true }).binding;
    clock += 50;
    observe(chosen, { instrumentation: priorNative === "loopback" ? GUARD_NATIVE_EPOCH : GUARD_NATIVE_LIVE_EPOCH,
      binding: { status: "confirmed", organizationId: proof.organizationId, validFrom: proof.validFrom,
        evidenceId: proof.evidenceId, credentialVersionId: priorNative === "other version" ? randomUUID() : proof.credentialVersionId } });
  }
  observe(other);
  router = createSmartRouterExecution({ db, now, connectionId: chosen, model, profile, expectedKeyId: "pilot",
    timeoutMs: 500, priorityOrder: [other, chosen], loopbackOrigin: "http://127.0.0.1:" + upstream.address().port, ...options });
  ingress = createGuardPilotListener(router, profile);
  await listen(ingress);
  await router.stage(start);
  clock = start + 1;
}

function accept(values) {
  const revision = policy.setGuardPolicy(values);
  policy.acceptGuardRisk({ organizationId: values.organizationId, groupId: values.groupId, revision,
    version: QUOTA_GUARD_RISK_VERSION, accepted: true, externalUnknownAccepted: true });
}

async function stageFleet({ strategy = "priority_order", order = [chosen, other], cap, otherCap = "1000",
  shared = false, observeChosen = true, observeOther = true, coldStart = false, allowMonetarySpend = true,
  zeroAdditionalChargesRequired = false, modes = ["quota_guard"] } = {}) {
  const quota = createQuotaRepository(db, { now });
  const otherResource = { ...resource, organizationId: shared ? resource.organizationId : "fixture-org-other" };
  db.run("UPDATE providerConnections SET isActive=1 WHERE id=?", [other]);
  if (cap) accept({ ...settings, localCap: cap });
  if (!shared) {
    quota.putOrganization({ id: otherResource.organizationId, provider: "openai", externalId: "fixture-external-other",
      credentialRef: "ref:fixture-other", config: { groups: [{ id: resource.groupId, limit: 2000, models: [model] }] } });
    accept({ ...settings, ...otherResource, localCap: otherCap });
  }
  quota.bindConnection({ organizationId: otherResource.organizationId, connectionId: other, projectId: "fixture-project-other",
    apiKeyId: "fixture-tracking-other", validFrom: now() });
  policy.protectConnection(other);
  for (const [id, projectId, key, value] of [
    [chosen, "fixture-project", "fixture-tracking", "fixture-own-transport-credential"],
    [other, "fixture-project-other", "fixture-tracking-other", "fixture-other-transport-credential"],
  ]) {
    recordOpenAiGuardIssuance(db, { connectionId: id, projectId, at: now(), apiKey: {
      id: key, object: "organization.project.service_account.api_key", value, created_at: start / 1000 - 10,
    } });
  }
  if (observeChosen) observe(chosen);
  if (observeOther) observe(other);
  expect(writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), allowedModes: modes, allowMonetarySpend,
    zeroAdditionalChargesRequired, allowColdStart: coldStart, strategy, priorityOrder: order })).toBeTruthy();
  router = createSmartRouterExecution({ db, now, connectionIds: [chosen, other], model, profile, expectedKeyId: "pilot",
    timeoutMs: 300, loopbackOrigin: "http://127.0.0.1:" + upstream.address().port });
  ingress = createGuardPilotListener(router, profile);
  await listen(ingress);
  await router.stage(start);
  clock = start + 1;
}

function invoke({ key = localToken, body = json, path = "/v1/chat/completions" } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port: ingress.address().port, path, method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key } }, res => {
      const chunks = [];
      res.on("data", value => chunks.push(value));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

function decisions() {
  return db.all(`SELECT a.connectionId,a.state AS attempt,a.outcome,a.dispatchAt,d.state AS commitment,d.measured
    FROM quotaEnforcementDecisions d JOIN inferenceAttempts a ON a.id=d.attemptId ORDER BY d.decidedAt,a.dispatchAt`);
}

function setColdStart(allowed) {
  expect(writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), allowColdStart: allowed })).toBeTruthy();
}

// Inject a configuration change after the real reserve, immediately before arm starts its transaction.
function changeBeforeBarrier(change) {
  const original = db.exec.bind(db);
  let changed = false;
  vi.spyOn(db, "exec").mockImplementation(sql => {
    if (!changed && sql === "BEGIN IMMEDIATE" && decisions().some(row => row.commitment === "reserved")) {
      changed = true;
      change();
    }
    return original(sql);
  });
}

beforeEach(async () => {
  router = ingress = null;
  directory = mkdtempSync(join(tmpdir(), "smart-router-execution-"));
  const file = join(directory, "fixture.sqlite");
  markGuardPilotDirectory(file);
  db = await openQuotaPilotWriter(file, { manageSignals: false });
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  clock = start - 1000;
  calls = [];
  respond = reply;
  upstream = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      calls.push({ path: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
      respond(res);
    });
  });
  await listen(upstream);
  const quota = createQuotaRepository(db, { now });
  policy = createQuotaEnforcementRepository(db, { now, mode: "quota_guard" });
  quota.putOrganization({ id: resource.organizationId, provider: "openai", externalId: "fixture-external",
    credentialRef: "ref:fixture", config: { groups: [{ id: resource.groupId, limit: 2000, models: [model] }] } });
  const timestamp = new Date(start - 10_000).toISOString();
  for (const [id, active, apiKey] of [[other, 0, "fixture-other-transport-credential"], [chosen, 1, "fixture-own-transport-credential"]]) {
    db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
      VALUES (?,'openai','apikey',?,?,?,?)`, [id, active, JSON.stringify({ apiKey }), timestamp, timestamp]);
  }
  quota.bindConnection({ organizationId: resource.organizationId, connectionId: chosen,
    projectId: "fixture-project", apiKeyId: "fixture-tracking", validFrom: now() });
  accept(settings);
  policy.protectConnection(chosen);
  for (const [id, key] of [["pilot", localToken], ["another-key", "fixture-another-local-token"]]) {
    db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
      VALUES (?,?,1,?,1,?,?)`, [id, key, timestamp, JSON.stringify([json.model]),
      JSON.stringify({ mode: "restricted", connectionIds: [chosen, other] })]);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await router?.close();
  for (const server of [ingress, upstream]) if (server) {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

it.each(["priority_order", "quota_first"])("uses the protected candidate for %s after eligibility with multiple connection rows", async strategy => {
  await stage({ strategy });
  expect((await invoke()).status).toBe(200);
  expect(calls).toEqual([{ path: "/v1/chat/completions", authorization: "Bearer fixture-own-transport-credential",
    body: { ...json, model, n: 1, stream: false } }]);
  expect(decisions()).toEqual([{ connectionId: chosen, attempt: "closed", outcome: "completed",
    dispatchAt: now(), commitment: "measured", measured: "16" }]);
  const events = db.all(`SELECT e.kind,e.details FROM inferenceAttemptEvents e JOIN quotaEnforcementDecisions d ON d.attemptId=e.attemptId
    ORDER BY e.sequence`);
  expect(events.map(row => row.kind)).toEqual(["prepare", "dispatch", "acknowledge", "returned_model", "usage", "finish"]);
  expect(JSON.parse(events[3].details)).toEqual({ returnedModel: snapshot });
  expect((await invoke()).status).toBe(403);
  expect(calls).toHaveLength(1);
});

it("does not turn reference prices into comparable execution estimates", async () => {
  await stage({ strategy: "lowest_estimated_cost" });
  expect(await invoke()).toMatchObject({ status: 403, body: { error: { code: "no_comparable_estimates" } } });
  expect(decisions()).toEqual([]);
  expect(calls).toEqual([]);
});

it("permits only an explicitly enabled cold connection and performs no discovery, retries or fallback", async () => {
  await stage({ observeChosen: false });
  expect((await invoke()).status).toBe(403);
  expect(calls).toEqual([]);
  expect(decisions()).toEqual([]);
  setColdStart(true);
  expect((await invoke()).status).toBe(200);
  expect((await invoke()).status).toBe(403);
  expect(calls).toEqual([{ path: "/v1/chat/completions", authorization: "Bearer fixture-own-transport-credential",
    body: { ...json, model, n: 1, stream: false } }]);
  expect(decisions()).toMatchObject([{ connectionId: chosen, commitment: "measured", measured: "16" }]);
});

it.each(["unavailable", "expired", "read failure", "exhausted", "no financial consent"])(
  "does not dispatch with Cold Start when evidence or protection is %s", async condition => {
    await stage({ observeChosen: ["unavailable", "expired"].includes(condition),
      chosenStatus: condition === "unavailable" ? 503 : undefined, cap: condition === "exhausted" ? "20" : undefined });
    setColdStart(true);
    if (condition === "expired") clock += 5 * 60_000;
    if (condition === "no financial consent") {
      db.run("UPDATE quotaGuardPolicies SET acceptance=NULL WHERE organizationId=?", [resource.organizationId]);
    }
    if (condition === "read failure") {
      const all = db.all.bind(db);
      vi.spyOn(db, "all").mockImplementation((sql, args) => {
        if (sql.includes("GROUP BY response.occurredAt")) throw new Error("fixture read failure");
        return all(sql, args);
      });
    }
    expect((await invoke()).status).toBe(403);
    expect(calls).toEqual([]);
    expect(decisions()).toEqual([]);
  });

it.each(["disabled", "unreadable", "new revision"])("revokes the planned cold start at the barrier if policy becomes %s", async condition => {
  await stage({ observeChosen: false });
  setColdStart(true);
  changeBeforeBarrier(() => {
    if (condition === "unreadable") db.run("UPDATE kv SET value='{}' WHERE scope='smartRouter' AND key='preferences'");
    else setColdStart(condition === "new revision");
  });
  expect((await invoke()).status).toBe(403);
  expect(calls).toEqual([]);
  expect(decisions()).toMatchObject([{ attempt: "not_sent", dispatchAt: null, commitment: "released" }]);
});

it("rechecks evidence at the barrier even when the availability preference is unchanged", async () => {
  await stage({ observeChosen: false });
  setColdStart(true);
  const all = db.all.bind(db);
  changeBeforeBarrier(() => {
    vi.spyOn(db, "all").mockImplementation((sql, args) => {
      if (sql.includes("GROUP BY response.occurredAt")) throw new Error("fixture read failure before arm");
      return all(sql, args);
    });
  });
  expect((await invoke()).status).toBe(403);
  expect(calls).toEqual([]);
  expect(decisions()).toMatchObject([{ attempt: "not_sent", dispatchAt: null, commitment: "released" }]);
});

it.each(["same version", "other version", "loopback"])("uses prior native HTTPS availability only for the same credential (%s)", async priorNative => {
  await stage({ observeChosen: false, priorNative });
  const status = priorNative === "same version" ? 200 : 403;
  expect((await invoke()).status).toBe(status);
  expect(calls.map(call => call.authorization)).toEqual(status === 200 ? ["Bearer fixture-own-transport-credential"] : []);
});

it("blocks a newly active alternate connection instead of falling back", async () => {
  await stage();
  db.run("UPDATE providerConnections SET isActive=1 WHERE id=?", [other]);
  expect(await invoke()).toMatchObject({ status: 403, body: { error: { code: "no_eligible_candidate" } } });
  expect(calls).toEqual([]);
  expect(decisions()).toEqual([]);
});

it("rejects wrong keys, models, route, and connection access without fallback", async () => {
  await stage();
  expect((await invoke({ key: "fixture-another-local-token" })).status).toBe(401);
  expect((await invoke({ body: { ...json, model: "openai/gpt-other" } })).status).toBe(403);
  expect((await invoke({ body: { ...json, stream: true } })).status).toBe(400);
  expect((await invoke({ path: "/v1/responses" })).status).toBe(404);
  db.run("UPDATE apiKeys SET connectionPolicy=? WHERE id='pilot'",
    [JSON.stringify({ mode: "restricted", connectionIds: [other] })]);
  expect(await invoke()).toMatchObject({ status: 403, body: { error: { code: "no_eligible_candidate" } } });
  expect(calls).toEqual([]);
  expect(decisions()).toEqual([]);
});

it.each(["missing", "stale", "exhausted", "rolled UTC"])("fails before reserve on %s evidence", async outcome => {
  await stage({ observeChosen: outcome !== "missing", cap: outcome === "exhausted" ? "20" : undefined });
  if (outcome === "stale") clock += 5 * 60_000;
  if (outcome === "rolled UTC") clock = start + day;
  expect(await invoke()).toMatchObject({ status: 403, body: { error: { code: "no_eligible_candidate" } } });
  expect(calls).toEqual([]);
  expect(decisions()).toEqual([]);
});

it.each(["policy", "key", "credential", "expiry", "UTC window"])("revalidates %s at the persistent barrier", async reason => {
  await stage({ expires: reason === "expiry" ? start / 1000 + 3 : undefined });
  changeBeforeBarrier(() => {
    if (reason === "policy") db.run("UPDATE quotaGuardPolicies SET acceptance=NULL WHERE organizationId=?", [resource.organizationId]);
    if (reason === "key") db.run("UPDATE apiKeys SET isActive=0 WHERE id='pilot'");
    if (reason === "credential") db.run("UPDATE providerConnections SET data=?,updatedAt=? WHERE id=?",
      [JSON.stringify({ apiKey: "fixture-rotated-secret" }), new Date(now()).toISOString(), chosen]);
    if (reason === "expiry") clock = start + 3000;
    if (reason === "UTC window") clock = start + day;
  });
  expect((await invoke()).status).toBe(403);
  expect(calls).toEqual([]);
  expect(decisions()).toMatchObject([{ attempt: "not_sent", dispatchAt: null, commitment: "released" }]);
});

it("never sends twice when requests race", async () => {
  await stage();
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  respond = res => { release = () => reply(res); entered(); };
  const first = invoke();
  await started;
  const second = await invoke();
  release();
  expect((await first).status).toBe(200);
  expect(second.status).toBe(403);
  expect(calls).toHaveLength(1);
  expect(decisions()).toHaveLength(1);
});

it("releases on an internal transport preparation failure before send", async () => {
  await stage({ timeoutMs: 0 });
  expect((await invoke()).status).toBe(503);
  expect(calls).toEqual([]);
  expect(decisions()).toMatchObject([{ attempt: "not_sent", dispatchAt: null, commitment: "released" }]);
});

it.each(["timeout", "absent", "partial", "unreviewed snapshot", "provider error"])("retains the commitment after %s without replay or fallback", async failure => {
  await stage({ timeoutMs: 70 });
  respond = res => {
    if (failure === "timeout") return;
    if (failure === "absent") reply(res, { usage: null });
    if (failure === "partial") reply(res, { usage: { prompt_tokens: 12 } });
    if (failure === "unreviewed snapshot") reply(res, { returned: "gpt-5.4-nano-unreviewed" });
    if (failure === "provider error") reply(res, { status: 429, usage: null });
  };
  expect((await invoke()).status).toBe(failure === "timeout" ? 502 : failure === "provider error" ? 429 : 200);
  expect(decisions()).toMatchObject([{ connectionId: chosen, commitment: "dispatch_possible", dispatchAt: now(),
    attempt: failure === "timeout" ? "uncertain" : "closed", measured: null }]);
  expect((await invoke()).status).toBe(403);
  expect(calls).toHaveLength(1);
});

it.each(["priority_order", "quota_first"])("routes to the configured %s winner using one owner and separate receipts", async strategy => {
  await stageFleet({ strategy, order: [other, chosen] });
  expect((await invoke()).status).toBe(200);
  expect(calls.map(call => call.authorization)).toEqual(["Bearer fixture-other-transport-credential"]);
  const receipts = db.all("SELECT value FROM kv WHERE scope='quotaGuardAdmission'").map(r => JSON.parse(r.value));
  expect(receipts).toHaveLength(2);
  expect(new Set(receipts.map(row => row.ownerId)).size).toBe(1);
  expect(new Set(receipts.map(row => row.epochId)).size).toBe(1);
  expect(new Set(receipts.map(row => row.inventoryRevision)).size).toBe(2);
  expect(decisions()).toMatchObject([{ connectionId: other, commitment: "measured", measured: "16" }]);
});

it.each(["key", "exhausted", "cooldown", "cold start disabled", "cold start enabled"])(
  "selects an eligible independent connection with %s", async scenario => {
    await stageFleet({ cap: scenario === "exhausted" ? "20" : undefined,
      observeChosen: !scenario.startsWith("cold start"), coldStart: scenario === "cold start enabled" });
    if (scenario === "key") db.run("UPDATE apiKeys SET connectionPolicy=? WHERE id='pilot'",
      [JSON.stringify({ mode: "restricted", connectionIds: [other] })]);
    if (scenario === "cooldown") db.run("UPDATE providerConnections SET data=json_set(data,'$.rateLimitedUntil',?) WHERE id=?",
      [new Date(now() + 1000).toISOString(), chosen]);
    expect((await invoke()).status).toBe(200);
    const credential = scenario === "cold start enabled" ? "own" : "other";
    expect(calls.map(call => call.authorization)).toEqual([`Bearer fixture-${credential}-transport-credential`]);
    expect(decisions()).toHaveLength(1);
  });

it.each(["expired", "financial risk", "strict zero charge", "mode disabled", "no comparable estimate"])(
  "does not dispatch any fleet candidate with %s", async scenario => {
    await stageFleet({ allowMonetarySpend: scenario !== "financial risk", zeroAdditionalChargesRequired: scenario === "strict zero charge",
      modes: scenario === "mode disabled" ? ["budget_manager"] : ["quota_guard"],
      strategy: scenario === "no comparable estimate" ? "lowest_estimated_cost" : undefined, coldStart: true });
    if (scenario === "expired") clock += 5 * 60_000;
    expect((await invoke()).status).toBe(403);
    expect(calls).toEqual([]);
    expect(decisions()).toEqual([]);
  });

it.each(["policy", "credential"])("falls back only after proven no-send and a released reservation when the first %s changes", async reason => {
  await stageFleet();
  changeBeforeBarrier(() => {
    if (reason === "policy") db.run("UPDATE quotaGuardPolicies SET acceptance=NULL WHERE organizationId=?", [resource.organizationId]);
    else db.run("UPDATE providerConnections SET data=?,updatedAt=? WHERE id=?",
      [JSON.stringify({ apiKey: "fixture-replaced-credential" }), new Date(now()).toISOString(), chosen]);
  });
  expect((await invoke()).status).toBe(200);
  expect(calls.map(call => call.authorization)).toEqual(["Bearer fixture-other-transport-credential"]);
  expect(decisions()).toMatchObject([
    { connectionId: chosen, attempt: "not_sent", commitment: "released", dispatchAt: null },
    { connectionId: other, attempt: "closed", commitment: "measured", dispatchAt: now() },
  ]);
  const attempts = db.all(`SELECT a.id,a.purpose,a.previousAttemptId,a.requestId FROM inferenceAttempts a
    JOIN quotaEnforcementDecisions d ON d.attemptId=a.id ORDER BY a.dispatchAt`);
  expect(attempts[0].purpose).toBe("primary");
  expect(attempts[1]).toMatchObject({ purpose: "fallback", previousAttemptId: attempts[0].id, requestId: attempts[0].requestId });
});

it("re-evaluates local key permissions for the alternative after release", async () => {
  await stageFleet();
  changeBeforeBarrier(() => {
    db.run("UPDATE apiKeys SET connectionPolicy=? WHERE id='pilot'",
      [JSON.stringify({ mode: "restricted", connectionIds: [chosen] })]);
    db.run("UPDATE quotaGuardPolicies SET acceptance=NULL WHERE organizationId=?", [resource.organizationId]);
  });
  expect((await invoke()).status).toBe(403);
  expect(calls).toEqual([]);
  expect(decisions()).toMatchObject([{ connectionId: chosen, attempt: "not_sent", commitment: "released" }]);
});

it("will not fall back if a proven no-send cannot be settled in the ledger", async () => {
  await stageFleet();
  changeBeforeBarrier(() => {
    db.run("UPDATE quotaGuardPolicies SET acceptance=NULL WHERE organizationId=?", [resource.organizationId]);
    const run = db.run.bind(db);
    vi.spyOn(db, "run").mockImplementation((sql, args) => {
      if (sql.includes("SET state = 'released'")) throw new Error("fixture settlement failure");
      return run(sql, args);
    });
  });
  expect((await invoke()).status).toBe(503);
  expect(calls).toEqual([]);
  expect(decisions()).toMatchObject([{ connectionId: chosen, attempt: "not_sent", commitment: "reserved", dispatchAt: null }]);
});

it.each(["timeout", "provider error", "incomplete usage"])("never falls back to an eligible alternate after %s", async scenario => {
  await stageFleet();
  respond = res => {
    if (scenario === "provider error") reply(res, { status: 429, usage: null });
    if (scenario === "incomplete usage") reply(res, { usage: null });
  };
  expect((await invoke()).status).toBe(scenario === "timeout" ? 502 : scenario === "provider error" ? 429 : 200);
  expect(calls.map(call => call.authorization)).toEqual(["Bearer fixture-own-transport-credential"]);
  expect(decisions()).toMatchObject([{ connectionId: chosen, commitment: "dispatch_possible" }]);
});

it("can serve simultaneous client requests without exceeding either financial scope", async () => {
  await stageFleet({ cap: "250", otherCap: "250" });
  let firstSeen;
  const dispatched = new Promise(resolve => { firstSeen = resolve; });
  let release;
  respond = res => {
    if (calls.length === 1) { release = () => reply(res); firstSeen(); }
    else reply(res);
  };
  const first = invoke();
  await dispatched;
  expect((await invoke()).status).toBe(200);
  release();
  expect((await first).status).toBe(200);
  expect(calls.map(call => call.authorization)).toEqual(["Bearer fixture-own-transport-credential", "Bearer fixture-other-transport-credential"]);
  expect(db.all(`SELECT requestId,COUNT(*) AS submissions FROM inferenceAttempts a
    JOIN quotaEnforcementDecisions d ON d.attemptId=a.id WHERE a.dispatchAt IS NOT NULL GROUP BY requestId`)
    .map(row => row.submissions)).toEqual([1, 1]);
});

it("refuses a shared organization before issuing any receipt or commitment", async () => {
  await expect(stageFleet({ shared: true })).rejects.toThrow("admission_shared_organization_unsupported");
  expect(db.get("SELECT count(*) AS n FROM kv WHERE scope='quotaGuardAdmission'").n).toBe(0);
  expect(decisions()).toEqual([]);
  expect(calls).toEqual([]);
});

const monthlyBudget = "mixed-budget";
const budgetProofKey = Buffer.alloc(32, 11);
function mixedBindings() { return createBudgetExecutionBindings(db, { proofKey: budgetProofKey, now }); }

async function stageMixed({ allowBudgetTransition, cap = "1000", monthlyLimit = "1000000", strict = false,
  shared = false, strategy = "quota_first", allowMonetarySpend = true, coldStart = true, missingIssuance = false, gateway = false } = {}) {
  if (cap !== "1000") accept({ ...settings, localCap: cap });
  const quota = createQuotaRepository(db, { now });
  const ledger = createBudgetReservationRepository(db, { now });
  if (!shared) quota.putOrganization({ id: "fixture-budget-org", provider: "openai", externalId: "fixture-budget-external",
    credentialRef: "ref:fixture-budget", config: {} });
  db.run("UPDATE providerConnections SET isActive=1 WHERE id=?", [other]);
  quota.bindConnection({ organizationId: shared ? resource.organizationId : "fixture-budget-org", connectionId: other, projectId: "fixture-project-other",
    apiKeyId: "fixture-key-other", validFrom: now() });
  ledger.savePolicy({ scopeId: monthlyBudget, mode: "monthly_only", revision: "p1", currency: "USD",
    monthlyLimit, timeZone: "UTC", eligibleWeekdays: [0,1,2,3,4,5,6], zeroAdditionalChargesRequired: false });
  ledger.saveTariff({ scopeId: monthlyBudget, provider: "openai", model, revision: "t1", currency: "USD",
    priceKind: "standard", rates: { input: "1", cachedInput: "1", cacheWrite: "1", output: "1", reasoning: "1" } });
  const { model: _, ...budgetProfile } = profile;
  mixedBindings().enable({ connectionId: other, model, scopeId: monthlyBudget, profile: budgetProfile,
    enabled: true, riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION });
  for (const [id, projectId, key, value] of [
    [chosen, "fixture-project", "fixture-tracking", "fixture-own-transport-credential"],
    [other, "fixture-project-other", "fixture-key-other", "fixture-other-transport-credential"],
  ]) {
    if (missingIssuance && id === other) continue;
    recordOpenAiGuardIssuance(db, { connectionId: id, projectId, at: now(), ...(id === other ? { budgetModel: model } : {}),
      apiKey: { id: key, object: "organization.project.service_account.api_key", value, created_at: start / 1000 - 10 } });
  }
  writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), allowedModes: ["quota_guard", "budget_manager"],
    priorityOrder: [other, chosen], strategy, allowMonetarySpend, allowColdStart: coldStart, zeroAdditionalChargesRequired: strict });
  const loopbackOrigin = "http://127.0.0.1:" + upstream.address().port;
  if (gateway) {
    db.run("UPDATE apiKeys SET key=? WHERE id='pilot'", [gatewayToken]);
    db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardPilot','routerFleet',?)", [JSON.stringify({ profile,
      connectionIds: [chosen], budgetConnectionIds: [other], allowBudgetTransition })]);
    router = await createProtectedGateway({ db, conventionalDb: { all: () => [] }, mode: "unified", expectedKeyId: "pilot",
      budgetProofKey, now, timeoutMs: 300, loopbackOrigin });
  } else {
    router = createUnifiedResourceRouting({ db, expectedKeyId: "pilot", guardConnectionIds: [chosen], budgetConnectionIds: [other],
      model, profile, budgetProofKey, allowBudgetTransition, now, timeoutMs: 300, loopbackOrigin });
    await router.stage(start);
  }
  ingress = createGuardPilotListener(router, profile);
  await listen(ingress);
  clock = start + 1;
}

const budgetRows = () => db.all("SELECT state,attemptId FROM budgetCommitments ORDER BY rowid");
const wireKeys = () => calls.map(call => call.authorization);
const guardKey = "Bearer fixture-own-transport-credential";
const budgetKey = "Bearer fixture-other-transport-credential";

it.each(["quota_first", "priority_order"])("prefers admitted Guard with both modes eligible under %s", async strategy => {
  await stageMixed({ allowBudgetTransition: true, strategy });
  expect((await invoke()).status).toBe(200);
  expect(wireKeys()).toEqual([guardKey]);
  expect(decisions()).toMatchObject([{ commitment: "measured" }]);
  expect(budgetRows()).toEqual([]);
  expect(db.get("SELECT count(DISTINCT instanceId) AS owners FROM inferenceCoverageEpochs").owners).toBe(1);
});

it.each([
  [{}, 403], [{ allowBudgetTransition: true }, 200], [{ allowBudgetTransition: true, monthlyLimit: "1" }, 403],
  [{ allowBudgetTransition: true, strict: true }, 403], [{ allowBudgetTransition: true, allowMonetarySpend: false }, 403],
  [{ allowBudgetTransition: true, coldStart: false }, 403],
])("gates the monetary transition after quota exhaustion with %j", async (options, status) => {
  await stageMixed({ cap: "1", ...options });
  expect((await invoke()).status).toBe(status);
  expect(wireKeys()).toEqual(status === 200 ? [budgetKey] : []);
  expect(decisions()).toEqual([]);
  expect(budgetRows()).toMatchObject(status === 200 ? [{ state: "measured" }] : []);
});

it("refuses an unavailable Guard quote without treating it as zero or switching to money", async () => {
  await stageMixed({ allowBudgetTransition: true, strategy: "lowest_estimated_cost" });
  expect(await invoke()).toMatchObject({ status: 403, body: { error: { code: "no_comparable_estimates" } } });
  expect(wireKeys()).toEqual([]);
});

it("uses the approved estimate when Guard is excluded and the budget quote is comparable", async () => {
  await stageMixed({ allowBudgetTransition: true, strategy: "lowest_estimated_cost", cap: "1" });
  expect((await invoke()).status).toBe(200);
  expect(wireKeys()).toEqual([budgetKey]);
});

it.each(["shared", "missingIssuance"])("rejects mixed coverage when organization separation is %s", async condition => {
  await expect(stageMixed({ [condition]: true, allowBudgetTransition: true })).rejects.toThrow("unified_inventory_unverified_or_shared");
  expect(wireKeys()).toEqual([]);
});

it("does not allow budget dispatch before or after the admitted UTC window", async () => {
  await stageMixed({ allowBudgetTransition: true, cap: "1" });
  clock = start - 1;
  expect((await invoke()).status).toBe(503);
  clock = start + day;
  expect((await invoke()).status).toBe(503);
  expect(wireKeys()).toEqual([]);
});

it("links a budget fallback to the released Guard attempt and accounts each ledger separately", async () => {
  await stageMixed({ allowBudgetTransition: true });
  changeBeforeBarrier(() => db.run("UPDATE quotaGuardPolicies SET acceptance=NULL WHERE organizationId=?", [resource.organizationId]));
  expect((await invoke()).status).toBe(200);
  expect(wireKeys()).toEqual([budgetKey]);
  expect(decisions()).toMatchObject([{ connectionId: chosen, attempt: "not_sent", commitment: "released", dispatchAt: null }]);
  const [budget] = budgetRows();
  expect(budget.state).toBe("measured");
  const attempts = db.all("SELECT id,requestId,previousAttemptId,dispatchAt FROM inferenceAttempts ORDER BY rowid");
  expect(attempts[1]).toMatchObject({ id: budget.attemptId, requestId: attempts[0].requestId, previousAttemptId: attempts[0].id, dispatchAt: now() });
});

it("rejects budget revocation after reserve before any submission", async () => {
  await stageMixed({ allowBudgetTransition: true, cap: "1" });
  const exec = db.exec.bind(db);
  let changed = false;
  vi.spyOn(db, "exec").mockImplementation(sql => {
    if (!changed && sql === "BEGIN IMMEDIATE" && budgetRows().some(row => row.state === "reserved")) {
      changed = true;
      mixedBindings().revoke(other, model);
    }
    return exec(sql);
  });
  expect((await invoke()).status).toBe(403);
  expect(wireKeys()).toEqual([]);
  expect(budgetRows()).toMatchObject([{ state: "released" }]);
  expect(decisions()).toEqual([]);
});

it.each(["timeout", "provider error"])("retains Guard exposure after %s with no budget fallback", async failure => {
  await stageMixed({ allowBudgetTransition: true });
  respond = failure === "timeout" ? () => {} : res => reply(res, { status: 502 });
  expect((await invoke()).status).toBe(502);
  expect(wireKeys()).toEqual([guardKey]);
  expect(decisions()).toMatchObject([{ commitment: "dispatch_possible" }]);
  expect(budgetRows()).toEqual([]);
});

it("serializes concurrent monetary commitments and keeps a single upstream barrier per request", async () => {
  await stageMixed({ allowBudgetTransition: true, cap: "1", monthlyLimit: "250000" });
  const results = await Promise.all([invoke(), invoke(), invoke(), invoke()]);
  expect(results.filter(r => r.status === 200)).toHaveLength(1);
  expect(wireKeys()).toEqual([budgetKey]);
  expect(budgetRows()).toMatchObject([{ state: "measured" }]);
  expect(db.get("SELECT max(total) AS perRequest FROM (SELECT count(*) AS total FROM inferenceAttempts WHERE dispatchAt IS NOT NULL GROUP BY requestId)").perRequest).toBe(1);
});

it("records independent measured exposure when separate requests use different tiers", async () => {
  await stageMixed({ allowBudgetTransition: true });
  expect((await invoke()).status).toBe(200);
  db.run("UPDATE quotaGuardPolicies SET acceptance=NULL WHERE organizationId=?", [resource.organizationId]);
  expect((await invoke()).status).toBe(200);
  expect(wireKeys()).toEqual([guardKey, budgetKey]);
  expect(decisions()).toMatchObject([{ connectionId: chosen, commitment: "measured" }]);
  expect(budgetRows()).toMatchObject([{ state: "measured" }]);
  expect(db.get("SELECT count(DISTINCT requestId) AS requests FROM inferenceAttempts WHERE dispatchAt IS NOT NULL").requests).toBe(2);
});

it("blocks both tiers if the shared owner loses certified Guard coverage", async () => {
  await stageMixed({ allowBudgetTransition: true, cap: "1" });
  const epochId = db.get("SELECT id FROM inferenceCoverageEpochs WHERE instrumentationVersion=?", [GUARD_NATIVE_EPOCH]).id;
  createAttemptRegistryRepository(db, { now }).markCoverageGap({ id: epochId, occurredAt: now(), reason: "storage_failure" });
  expect((await invoke()).status).toBe(503);
  expect(wireKeys()).toEqual([]);
  expect(budgetRows()).toEqual([]);
});

const gatewayToken = "pr-protected-" + "b".repeat(64);
it("uses unified gateway mode with a Guard-to-Budget no-send transition", async () => {
  await stageMixed({ allowBudgetTransition: true, gateway: true });
  changeBeforeBarrier(() => db.run("UPDATE quotaGuardPolicies SET acceptance=NULL WHERE organizationId=?", [resource.organizationId]));
  expect((await invoke({ key: gatewayToken })).status).toBe(200);
  expect(wireKeys()).toEqual([budgetKey]);
  expect(decisions()).toMatchObject([{ commitment: "released", dispatchAt: null }]);
  expect(budgetRows()).toMatchObject([{ state: "measured" }]);
});

it("serves Guard gateway mode only within its admitted UTC window and supports a clean pre-window restart", async () => {
  const quota = createQuotaRepository(db, { now });
  expect(quota.getOrganization(resource.organizationId)).toBeTruthy();
  recordOpenAiGuardIssuance(db, { connectionId: chosen, projectId: "fixture-project", at: now(), apiKey: {
    id: "fixture-tracking", object: "organization.project.service_account.api_key",
    value: "fixture-own-transport-credential", created_at: start / 1000 - 10,
  } });
  db.run("UPDATE apiKeys SET key=? WHERE id='pilot'", [gatewayToken]);
  db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardPilot','routerFleet',?)",
    [JSON.stringify({ profile, connectionIds: [chosen] })]);
  expect(writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), allowedModes: ["quota_guard"], allowMonetarySpend: true,
    allowColdStart: true })).toBeTruthy();
  const mount = () => createProtectedGateway({ db, conventionalDb: { all: () => [] }, mode: "quota_guard", expectedKeyId: "pilot",
    now, timeoutMs: 300, loopbackOrigin: "http://127.0.0.1:" + upstream.address().port });
  const request = () => new Request("http://127.0.0.1/api/v1/chat/completions", { method: "POST",
    headers: { authorization: "Bearer " + gatewayToken, "content-type": "application/json" }, body: JSON.stringify(json) });
  router = await mount();
  expect((await router.handle(request())).status).toBe(503);
  await router.close();
  router = await mount();
  clock = start + 1;
  const response = await router.handle(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("x-piporouter-protected-mode")).toBe("quota_guard");
  expect(wireKeys()).toEqual([guardKey]);
  clock = start + day;
  expect((await router.handle(request())).status).toBe(503);
  expect(wireKeys()).toEqual([guardKey]);
});
