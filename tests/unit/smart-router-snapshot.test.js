import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNodeSqliteAdapter } from "@/lib/db/adapters/nodeSqliteAdapter.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createAttemptRegistryRepository } from "@/lib/db/repos/attemptRegistryRepo.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { createBudgetSimulationBindings, BUDGET_RISK_VERSION } from "@/lib/budget/budgetSimulationBindings.js";
import { createQuotaRepository } from "@/lib/db/repos/quotaRepo.js";
import { createQuotaEnforcementRepository } from "@/lib/db/repos/quotaEnforcementRepo.js";
import { markGuardPilotDirectory } from "@/lib/quota/guardPilotFiles.js";
import { recordOpenAiGuardIssuance } from "@/lib/quota/openAiGuardBinding.js";
import { createGuardAdmissionController } from "@/lib/quota/guardAdmissionController.js";
import { QUOTA_GUARD_RISK_VERSION } from "@/lib/quota/quotaGuard.js";
import { createSmartRouterSnapshotAdapter } from "@/lib/routing/smartRouterSnapshot.js";
import { createSmartRouterAdminApi } from "@/lib/routing/smartRouterAdminApi.js";
import { planSmartRoute } from "@/lib/routing/smartRouter.js";

const model = "fixture-model";
const canonical = "openai/" + model;
const windowStart = Date.UTC(2026, 3, 25);
const fixtureText = "fixture-message-private";
const localKey = "fixture-local-key";
const profile = { model, inputPaddingPercent: 100, maxBodyBytes: 2048, maxCompletionTokens: 100 };
const proofKey = Buffer.alloc(32, 7);
const resource = { organizationId: "fixture-org", groupId: "fixture-group" };
const routing = { strategy: "priority_order", allowedModes: ["observation", "quota_only", "quota_guard", "budget_manager"],
  zeroAdditionalChargesRequired: false, allowMonetarySpend: true };
const identity = number => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const credential = id => "fixture-provider-private-" + id;
const request = (body = {}, token = localKey, route = "/v1/chat/completions", extraHeaders = {}) =>
  new Request("http://local.invalid" + route, { method: "POST", headers: {
    authorization: "Bearer " + token, "content-type": "application/json", ...extraHeaders,
  }, body: JSON.stringify({ model: canonical, messages: [{ role: "user", content: fixtureText }], max_completion_tokens: 4, ...body }) });

let directory, file, db, adapter, clock, budgets, bindings, controller;
const now = () => clock;

beforeEach(async () => {
  controller = null;
  clock = windowStart - 10_000;
  directory = mkdtempSync(join(tmpdir(), "smart-router-"));
  file = join(directory, "test.sqlite");
  markGuardPilotDirectory(file);
  db = await createNodeSqliteAdapter(file, { manageSignals: false });
  db.exec("PRAGMA synchronous=FULL");
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  budgets = createBudgetReservationRepository(db, { now });
  bindings = createBudgetSimulationBindings(db, { proofKey, now });
  adapter = createSmartRouterSnapshotAdapter(db, { now, budgetProofKey: proofKey });
});

afterEach(async () => {
  await controller?.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function addConnection(id, { active = true, ...data } = {}) {
  const timestamp = new Date(clock - 500).toISOString();
  db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
    VALUES (?,'openai','apikey',?,?,?,?)`,
  [id, Number(active), JSON.stringify({ apiKey: credential(id), ...data }), timestamp, timestamp]);
}

function client(ids, { models = [canonical], active = true } = {}) {
  db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
    VALUES ('fixture-client',?,?,?,1,?,?)`, [localKey, Number(active), new Date(clock).toISOString(), JSON.stringify(models),
    ids ? JSON.stringify({ mode: "restricted", connectionIds: ids }) : null]);
}

function observe(id, { status = 200, sentModel = model, instrumentation = "openai-direct-v3" } = {}) {
  const occurredAt = clock - 20;
  const registry = createAttemptRegistryRepository(db, { now });
  const epochId = randomUUID(), instanceId = randomUUID(), attemptId = randomUUID();
  registry.openEpoch({ id: epochId, instanceId, route: "chat_completions", operation: "chat", transport: "http",
    instrumentationVersion: instrumentation, openedAt: occurredAt, barrierCertified: false });
  let version = registry.prepare({ request: { id: randomUUID(), route: "chat_completions", requestedModel: canonical, receivedAt: occurredAt },
    attempt: { id: attemptId, epochId, provider: "openai", connectionId: id, purpose: "primary" },
    eventId: randomUUID(), occurredAt, knownAt: occurredAt }).version;
  const event = () => ({ attemptId, expectedVersion: version, eventId: randomUUID(), occurredAt, knownAt: occurredAt });
  version = registry.markDispatchPossible({ ...event(), sentModel, binding: { status: "unknown" } }).version;
  version = registry.acknowledge({ ...event(), source: "transport", providerAccepted: "unknown", httpStatus: status }).version;
  if (status === 200) version = registry.recordUsage({ ...event(), usage: { inputTokens: "2", outputTokens: "1",
    quality: "measured", source: "provider", completeness: "complete" } }).version;
  registry.finish({ ...event(), state: "closed", outcome: status === 200 ? "completed" : "provider_error" });
}

function addBudget(id, { rate = "1", dailyLimit = "10000000", padding = 100, mode = "fixed_daily", incomplete = false } = {}) {
  const scopeId = "budget-" + id;
  const policy = { scopeId, mode, revision: "p1", currency: "USD", timeZone: "UTC", monthlyLimit: "10000000",
    ...(mode === "fixed_daily" ? { dailyLimit } : {}), eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6], zeroAdditionalChargesRequired: false };
  const tariff = { scopeId, provider: "openai", model, revision: "t1", currency: "USD", priceKind: "standard",
    rates: { input: rate, output: rate, ...(incomplete ? {} : { cachedInput: rate, cacheWrite: rate, reasoning: rate }) } };
  budgets.savePolicy(policy);
  budgets.saveTariff(tariff);
  bindings.enable({ connectionId: id, scopeId, model, profile: { inputPaddingPercent: padding, maxBodyBytes: 2048,
    maxCompletionTokens: 100 }, enabled: true, riskAccepted: true, acceptanceVersion: BUDGET_RISK_VERSION });
  return { policy, tariff };
}

function addGuard(id, { source = "local_only", cap = "1000", confirm = true } = {}) {
  const quotas = createQuotaRepository(db, { now });
  const repo = createQuotaEnforcementRepository(db, { now, mode: "quota_guard" });
  const adminId = "fixture-provider-admin-id", projectId = "fixture-project";
  quotas.putOrganization({ id: resource.organizationId, provider: "openai", externalId: "fixture-external",
    credentialRef: "ref:fixture", config: { groups: [{ id: resource.groupId, limit: 2000, models: [model] }] } });
  quotas.bindConnection({ organizationId: resource.organizationId, connectionId: id, projectId, apiKeyId: adminId, validFrom: clock });
  const settings = { ...resource, source, localCap: source === "local_only" ? cap : null, estimator: profile,
    zeroAdditionalChargesRequired: false, maxCollectionAgeMs: 1000, maxObservationTailMs: 1000, maxReportingLagMs: 0 };
  const revision = repo.setGuardPolicy(settings);
  repo.acceptGuardRisk({ ...resource, revision, accepted: true, version: QUOTA_GUARD_RISK_VERSION, externalUnknownAccepted: true });
  repo.protectConnection(id);
  if (confirm) recordOpenAiGuardIssuance(db, { connectionId: id, projectId, at: clock,
    apiKey: { id: adminId, object: "organization.project.service_account.api_key", created_at: clock / 1000, value: credential(id) } });
  return { settings, repo };
}

async function plan(options = {}, incoming = request(), reader = adapter) {
  // A successful run on a query-only SQLite connection also detects writes
  // that would otherwise be rolled back before the table comparison.
  db.exec("PRAGMA query_only=ON");
  try {
    const view = await reader.read(incoming, { ...routing, ...options });
    expect(view.status).toBe("available");
    return { ...view, decision: planSmartRoute(view.snapshot) };
  } finally {
    db.exec("PRAGMA query_only=OFF");
  }
}

it("applies key scope, model access, activity and account and model cooldowns before priority", async () => {
  const [a, b, c, d, hidden, e] = [1, 2, 3, 4, 5, 6].map(identity);
  addConnection(a);
  addConnection(b, { active: false });
  addConnection(c, { ["modelLock_" + model]: new Date(clock + 1000).toISOString() });
  addConnection(d, { modelLock___all: new Date(clock + 2000).toISOString(), ["modelLock_" + model]: new Date(clock - 1000).toISOString() });
  addConnection(hidden);
  addConnection(e, { testStatus: "active" });
  for (const id of [a, b, c, d, hidden]) observe(id);
  client([a, b, c, d, e]);
  const view = await plan({ priorityOrder: [hidden, c, d, e, a] });
  expect(view.decision.order).toEqual([a]);
  expect(view.decision.considered.map(row => row.reasons)).toEqual([
    ["eligible_for_planning"], ["connection_inactive"], ["connection_in_cooldown"],
    ["connection_in_cooldown"], ["availability_evidence_incompatible"],
  ]);
  expect(JSON.stringify(view)).not.toContain(hidden);
  db.run("UPDATE apiKeys SET accessAllow='[]'");
  expect((await plan()).decision.state).toBe("no_eligible_candidate");
});

it("refuses spoofed auth, noncanonical or shadowed requests and unavailable key policy", async () => {
  const id = identity(1);
  addConnection(id);
  client([id]);
  const unsafe = [
    [request({}, "wrong"), "local_key_policy_unavailable"],
    [request({}, localKey, "/v1/chat/completions", { "x-api-key": "fixture-alt" }), "direct_local_key_required"],
    [request({}, localKey, "/v1/chat/completions?key=other"), "direct_local_key_required"],
    [request({}, localKey, "/v1/responses"), "direct_local_key_required"],
    [request({ model: "fixture-alias" }), "unsupported_direct_request"],
    [request({ n: 2 }), "unsupported_direct_request"],
    [request({ stream: true }), "unsupported_direct_request"],
    [request({ policy: { allowedModes: ["budget_manager"] } }), "unsupported_direct_request"],
    [request({ messages: [{ role: "user", content: "x".repeat(66_000) }] }), "unsupported_direct_request"],
  ];
  for (const [incoming, reason] of unsafe) expect(await adapter.read(incoming, routing)).toMatchObject({ reason, snapshot: null });
  db.run("INSERT INTO kv(scope,key,value) VALUES ('modelAliases',?,?)", [model, JSON.stringify(canonical)]);
  expect(await adapter.read(request(), routing)).toMatchObject({ reason: "unsupported_direct_model", snapshot: null });
  db.run("DELETE FROM kv WHERE scope='modelAliases'");
  db.run("UPDATE apiKeys SET connectionPolicy='malformed'");
  expect(await adapter.read(request(), routing)).toMatchObject({ reason: "local_key_policy_unavailable" });
});

it("uses recorded direct responses with model, cutoff and connection revision, excluding simulated health", async () => {
  const [a, b, c, d, e] = [1, 2, 3, 4, 5].map(identity);
  for (const id of [a, b, c, d, e]) addConnection(id);
  observe(a);
  observe(b, { instrumentation: "budget-simulated-json-v1" });
  observe(c, { sentModel: "other-model" });
  observe(d, { status: 429 });
  observe(e);
  client([a, b, c, d, e]);
  db.run("UPDATE providerConnections SET updatedAt=? WHERE id=?", [new Date(clock).toISOString(), e]);
  expect((await plan()).decision.considered.map(row => row.evidence.availability))
    .toEqual(["available", "unknown", "unknown", "unavailable", "unknown"]);
  const observedAt = clock - 20;
  const recent = (await plan()).decision.considered;
  expect(recent[0].evidence).toMatchObject({ availabilitySource: "direct_response", availabilityObservedAt: observedAt });
  expect(recent[3].evidence).toMatchObject({ availabilitySource: "direct_response", availabilityObservedAt: observedAt });
  for (const index of [1, 2, 4]) expect(recent[index].evidence.availabilityObservedAt).toBeNull();
  clock = observedAt + 5 * 60 * 1000 - 1;
  expect((await plan()).decision.order).toEqual([a]);
  clock++;
  const expired = (await plan()).decision;
  expect(expired.state).toBe("no_eligible_candidate");
  expect(expired.considered[0].reasons).toContain("availability_stale");
  expect(expired.considered.map(row => row.evidence.availability)).toEqual(["stale", "unknown", "unknown", "stale", "unknown"]);
  expect(expired.considered[0].evidence.availabilityObservedAt).toBe(observedAt);
});

it("distinguishes genuine absence, stale, conflicting, incompatible and unreadable evidence across candidates", async () => {
  const [fresh, never, stale, negative, conflict, incompatible, unreadable, cooled] =
    [1, 2, 3, 4, 5, 6, 7, 8].map(identity);
  addConnection(stale);
  observe(stale);
  clock += 5 * 60_000;
  for (const id of [fresh, never, negative, conflict, incompatible, unreadable]) addConnection(id);
  addConnection(cooled, { rateLimitedUntil: new Date(clock + 1000).toISOString() });
  observe(fresh);
  observe(negative, { status: 503 });
  // Multiple successes with the same timestamp must not hide the conflict.
  for (const status of [503, 201, 200]) observe(conflict, { status });
  observe(incompatible, { sentModel: "another-model" });
  client([fresh, never, stale, negative, conflict, incompatible, unreadable, cooled]);
  const all = db.all.bind(db);
  vi.spyOn(db, "all").mockImplementation((sql, args) => {
    if (args?.[0] === unreadable && sql.includes("GROUP BY response.occurredAt")) throw new Error("fixture read failure");
    return all(sql, args);
  });
  expect((await plan()).decision.order).toEqual([fresh]);
  const { decision } = await plan({ allowColdStart: true, priorityOrder: [never, conflict, fresh] });
  expect(decision.order).toEqual([never, fresh]);
  expect(decision.considered.map(c => c.evidence.availability))
    .toEqual(["available", "unknown", "stale", "unavailable", "unknown", "unknown", "unknown", "unknown"]);
  expect(decision.considered.slice(1).map(c => c.reasons.at(-1))).toEqual([
    "availability_cold_start", "availability_stale", "connection_unavailable", "availability_evidence_conflict",
    "availability_evidence_incompatible", "availability_read_failed", "connection_in_cooldown",
  ]);
  const denied = await plan({ allowColdStart: true, allowMonetarySpend: false });
  expect(denied.decision.order).toEqual([]);
  expect(denied.decision.considered[1].reasons).toContain("monetary_spend_not_allowed");
  expect(denied.decision.dispatch).toBe("not_authorized");
});

it("keeps legacy usage and an acknowledgment without a status out of Cold Start", async () => {
  const [legacy, incomplete] = [1, 2].map(identity);
  addConnection(legacy);
  addConnection(incomplete);
  observe(incomplete, { status: null });
  db.run("INSERT INTO usageHistory(timestamp,provider,model,connectionId) VALUES (?,'openai',?,?)",
    [new Date(clock - 50).toISOString(), model, legacy]);
  client([legacy, incomplete]);
  const { decision } = await plan({ allowColdStart: true });
  expect(decision.order).toEqual([]);
  for (const item of decision.considered) {
    expect(item.reasons).toEqual(["availability_evidence_incompatible"]);
    expect(item.evidence.coldStart).toBe("not_applicable");
  }
});

it("reuses the monetary evaluator and the explicit active tariffs to rank exact quotes", async () => {
  const [a, b, c, d] = [1, 2, 3, 4].map(identity);
  for (const id of [a, b, c, d]) { addConnection(id); observe(id); }
  client([a, b, c, d]);
  addBudget(a, { rate: "2" });
  addBudget(b, { rate: "1" });
  addBudget(c, { rate: "0", dailyLimit: "0" });
  addBudget(d, { incomplete: true });
  const view = await plan({ strategy: "lowest_estimated_cost", priorityOrder: [a, b] });
  expect(view.decision.order).toEqual([b, a]);
  const amount = view.decision.considered[1].evidence.comparableAmountNanoUsd;
  expect(BigInt(amount) * 2n).toBe(BigInt(view.decision.considered[0].evidence.comparableAmountNanoUsd));
  expect(view.decision.considered[1].limitations).toEqual(["real_dispatch_unavailable"]);
  expect(view.decision.considered[2].reasons).toContain("budget_exhausted");
  expect(view.diagnostics[3].issue).toBe("budget_manager_price_unknown");
  expect((await plan({}, request({ messages: [{ role: "user", content: fixtureText + " extra" }] }))).snapshot.candidates[1].cost.amount)
    .not.toBe(amount);
});

it("compares eligible estimates even when an incompatible quote is excluded by cooldown or policy", async () => {
  const [a, b, c] = [1, 2, 3].map(identity);
  addConnection(a);
  addConnection(b);
  addConnection(c, { ["modelLock_" + model]: new Date(clock + 1000).toISOString() });
  for (const id of [a, b, c]) observe(id);
  client([a, b, c]);
  addBudget(a, { rate: "2" });
  addBudget(b, { rate: "1" });
  addBudget(c, { padding: 150 });
  const options = { strategy: "lowest_estimated_cost" };
  const cooled = await plan(options);
  expect(cooled.snapshot.candidates[2].cost.estimateGroup).toBe(150);
  expect(cooled.decision.order).toEqual([b, a]);
  expect(cooled.decision.considered[2].reasons).toContain("connection_in_cooldown");
  db.run("UPDATE apiKeys SET connectionPolicy=?", [JSON.stringify({ mode: "restricted", connectionIds: [a, b] })]);
  clock += 2000;
  expect((await plan(options)).decision.order).toEqual([b, a]);
});

it("keeps incomparable estimator inputs and missing day openings out of the decision", async () => {
  const [a, b, c] = [1, 2, 3].map(identity);
  for (const id of [a, b, c]) { addConnection(id); observe(id); }
  client([a, b, c]);
  addBudget(a);
  addBudget(b, { padding: 150 });
  const { policy } = addBudget(c, { mode: "adaptive_daily" });
  let view = await plan({ strategy: "lowest_estimated_cost" });
  expect(view.decision.state).toBe("no_comparable_estimates");
  expect(view.diagnostics[2].issue).toBe("missing_day_opening");
  expect(db.get("SELECT count(*) AS count FROM budgetDayOpenings").count).toBe(0);
  budgets.openDay(policy.scopeId);
  view = await plan();
  expect(view.decision.order).toContain(c);
});

it("accounts for persisted commitments when simulating daily and monthly remaining capacity", async () => {
  const id = identity(1);
  addConnection(id);
  observe(id);
  client([id]);
  const { policy, tariff } = addBudget(id, { dailyLimit: "200000" });
  const registry = createAttemptRegistryRepository(db, { now });
  const epochId = randomUUID(), attemptId = randomUUID();
  registry.openEpoch({ id: epochId, instanceId: randomUUID(), route: "chat_completions", operation: "chat",
    transport: "http", instrumentationVersion: "budget-simulated-json-v1", openedAt: clock, barrierCertified: true });
  registry.prepare({ request: { id: randomUUID(), route: "chat_completions", requestedModel: canonical, receivedAt: clock },
    attempt: { id: attemptId, epochId, provider: "openai", connectionId: id, purpose: "primary" },
    eventId: randomUUID(), occurredAt: clock, knownAt: clock });
  expect((await plan()).decision.order).toEqual([id]);
  expect(budgets.reserve({ attemptId, scopeId: policy.scopeId, model, tariffRevision: tariff.revision,
    usage: { input: "150", cachedInput: "0", cacheWrite: "0", output: "0", reasoning: "0" } }).state).toBe("reserved");
  const view = await plan();
  expect(view.decision.order).toEqual([]);
  expect(view.diagnostics[0].issue).toBe("exceeds_daily_capacity");
  expect(db.get("SELECT state FROM budgetCommitments WHERE attemptId=?", [attemptId]).state).toBe("reserved");
});

it("revalidates policy, tariff, proof key and credential without relabeling invalid assignments as Observation", async () => {
  const [a, b, c, d] = [1, 2, 3, 4].map(identity);
  for (const id of [a, b, c, d]) { addConnection(id); observe(id); }
  client([a, b, c, d]);
  const tariff = addBudget(a).tariff;
  const policy = addBudget(b).policy;
  addBudget(c);
  addBudget(d);
  budgets.saveTariff({ ...tariff, revision: "t2", rates: { ...tariff.rates, output: "2" } });
  budgets.savePolicy({ ...policy, revision: "p2", dailyLimit: "50000" });
  db.run("UPDATE providerConnections SET data=json_set(data,'$.apiKey','fixture-replacement') WHERE id=?", [c]);
  db.run("UPDATE budgetTariffs SET savedAt=? WHERE scopeId=?", [clock + 1, "budget-" + d]);
  const view = await plan();
  expect(view.decision.order).toEqual([]);
  expect(view.diagnostics.map(row => row.issue)).toEqual([
    "budget_manager_tariff_changed", "budget_manager_policy_changed", "budget_manager_credential_changed", "budget_manager_tariff_changed",
  ]);
  expect(view.snapshot.candidates.every(row => row.mode === "budget_manager" && row.cost == null)).toBe(true);
  const withoutKey = createSmartRouterSnapshotAdapter(db, { now });
  expect((await plan({}, request(), withoutKey)).diagnostics[0].issue).toBe("budget_verification_unavailable");
});

it("does not promote verified aggregate evidence to a request bound or fall back to paid routing", async () => {
  const [strict, budget, conventional] = [1, 2, 3].map(identity);
  for (const id of [strict, budget, conventional]) { addConnection(id); observe(id); }
  client([strict, budget, conventional]);
  addBudget(budget);
  const quotas = createQuotaRepository(db, { now });
  quotas.putOrganization({ id: resource.organizationId, provider: "openai", externalId: "fixture-strict-external",
    credentialRef: "ref:fixture", config: { groups: [{ id: resource.groupId, limit: 2000, models: [model] }] } });
  quotas.bindConnection({ organizationId: resource.organizationId, connectionId: strict, apiKeyId: "fixture-admin-id", validFrom: clock });
  const strictRepo = createQuotaEnforcementRepository(db, { now });
  strictRepo.protectConnection(strict);
  strictRepo.publishEvidence({ ...resource, windowStart: windowStart - 86_400_000, revision: 1, evidenceId: randomUUID(),
    policyRevision: strictRepo.getPolicyRevision(resource), validUntil: windowStart, status: "verified_bound", baseline: "0", untrackedUpperBound: "0" });
  const view = await plan({ strategy: "quota_first", allowMonetarySpend: false });
  expect(view.decision.state).toBe("no_eligible_candidate");
  expect(view.diagnostics[0].issue).toBe("strict_submission_bound_unavailable");
  expect(view.decision.considered.slice(1).every(item => item.reasons.includes("monetary_spend_not_allowed"))).toBe(true);
  expect((await plan({ strategy: "quota_first", zeroAdditionalChargesRequired: true })).decision.order).toEqual([]);
});

it.each(["local_only", "reconciled"])("keeps %s Guard capacity unknown with issuance and consent but without coverage", async source => {
  const id = identity(1);
  addConnection(id);
  observe(id);
  client([id]);
  addGuard(id, { source });
  const view = await plan({ strategy: "quota_first" });
  expect(view.decision.order).toEqual([]);
  expect(view.diagnostics).toEqual([{ connectionId: id, issue: "guard_coverage_unavailable", externalUnreported: "unknown" }]);
  expect(view.decision.considered[0].evidence).toMatchObject({ financialStatus: "unknown",
    financialSource: source === "local_only" ? "local_cap" : "reconciled_quota" });
});

it.each(["1000", "10"])("evaluates a local Guard cap of %s through the actual staged coverage and ledger", async cap => {
  const id = identity(1);
  addConnection(id);
  observe(id);
  client([id]);
  const { repo, settings } = addGuard(id, { cap });
  controller = createGuardAdmissionController({ db, connectionId: id, model, profile, now });
  await controller.stage(windowStart);
  clock = windowStart + 10;
  expect((await plan({ strategy: "quota_first" })).diagnostics[0].issue).toBe("guard_coverage_unavailable");
  const attached = createSmartRouterSnapshotAdapter(db, { now, guardController: controller });
  const view = await plan({ strategy: "quota_first" }, request(), attached);
  expect(view.decision.order).toEqual(cap === "1000" ? [id] : []);
  expect(view.decision.considered[0].evidence.financialStatus).toBe(cap === "1000" ? "fits" : "exhausted");
  expect(view.decision.considered[0].evidence.operationalPath).toBe("unsupported");
  expect(view.diagnostics[0].externalUnreported).toBe("unknown");
  repo.setGuardPolicy({ ...settings, localCap: "15" });
  expect((await plan({}, request(), attached)).decision.order).toEqual([]);
  await controller.close();
  expect((await plan({}, request(), attached)).diagnostics[0].issue).toBe("guard_coverage_unavailable");
});

it("keeps conflicting and proxied credentials out of planning", async () => {
  const [guard, conflict, proxied] = [1, 2, 3].map(identity);
  addConnection(guard);
  addGuard(guard, { confirm: false });
  addConnection(conflict, { apiKey: credential(guard) });
  addConnection(proxied, { providerSpecificData: { proxyPoolId: "fixture-proxy" } });
  for (const id of [guard, conflict, proxied]) observe(id);
  client([guard, conflict, proxied]);
  const view = await plan();
  expect(view.decision.order).toEqual([]);
  expect(view.diagnostics.map(row => row.issue)).toEqual(["quota_credential_conflict", "quota_credential_conflict", null]);
});

it("keeps all SQLite tables unchanged and excludes private material with no network or selector activity", async () => {
  const id = identity(1);
  addConnection(id, { consecutiveUseCount: 73, lastUsedAt: "fixture-rotation-state" });
  observe(id);
  client([id]);
  addBudget(id);
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
  const tables = db.all("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").map(row => row.name);
  const contents = () => tables.map(name => db.all(`SELECT * FROM "${name}" ORDER BY rowid`));
  const before = contents();
  const changes = db.get("SELECT total_changes() AS count").count;
  const first = await plan();
  const second = await plan();
  expect(first.decision).toEqual(second.decision);
  expect(first.decision.dispatch).toBe("not_authorized");
  expect(JSON.stringify(first)).not.toMatch(/fixture-local-key|fixture-provider-private|fixture-message-private|credentialMac|fingerprint/);
  expect(contents()).toEqual(before);
  expect(db.get("SELECT total_changes() AS count").count).toBe(changes);
  expect(fetch).not.toHaveBeenCalled();
});

function adminApi() {
  return createSmartRouterAdminApi({ read: async () => db, now, verificationKey: () => proofKey,
    resolveSession: async token => token === "local" ? { authenticated: true } :
      token === "oidc" ? { authenticated: true, oidc: true } : null });
}

function adminRequest(input, { token = "local", origin = "http://local.invalid", headers } = {}) {
  const request = new Request("http://local.invalid/api/smart-router", input === undefined ? undefined : {
    method: "POST", headers: { origin, "content-type": "application/json", "x-smart-router-admin": "1", ...headers },
    body: JSON.stringify(input),
  });
  request.cookies = { get: () => token ? { value: token } : undefined };
  return request;
}

it("protects administrative reads, saves and simulation against unauthenticated and cross-origin callers", async () => {
  const handle = adminApi();
  const edit = { action: "save_preferences" };
  const simulation = { action: "simulate" };
  const freeDiscovery = { action: "refresh_openrouter_free" };
  for (const input of [undefined, edit, simulation, freeDiscovery]) {
    expect((await handle(adminRequest(input, { token: null }))).status).toBe(401);
    expect((await handle(adminRequest(input, { token: "oidc" }))).status).toBe(403);
  }
  for (const input of [edit, simulation, freeDiscovery]) {
    expect((await handle(adminRequest(input, { origin: "https://other.invalid" }))).status).toBe(403);
    expect((await handle(adminRequest(input, { headers: { "x-smart-router-admin": "0" } }))).status).toBe(403);
    expect((await handle(adminRequest(input, { headers: { "sec-fetch-site": "cross-site" } }))).status).toBe(403);
  }
  expect(db.get("SELECT count(*) AS count FROM kv WHERE scope='smartRouter'").count).toBe(0);
});

it("persists only validated preferences and rejects stale revisions and financial snapshots", async () => {
  const handle = adminApi();
  const index = await handle(adminRequest());
  expect(index.headers.get("cache-control")).toBe("private, no-store");
  const initial = (await index.json()).preferences;
  expect(initial).toMatchObject({ revision: null, strategy: "priority_order", allowMonetarySpend: false,
    allowColdStart: false, allowedModes: ["quota_only"] });
  expect(db.get("SELECT count(*) AS count FROM kv WHERE scope='smartRouter'").count).toBe(0);
  const edit = { action: "save_preferences", ...initial, ...routing, priorityOrder: [identity(2), identity(1)] };
  expect((await handle(adminRequest({ ...edit, authorized: true }))).status).toBe(400);
  expect((await handle(adminRequest({ ...edit, allowColdStart: "true" }))).status).toBe(400);
  expect((await handle(adminRequest({ ...edit, priorityOrder: [identity(1), identity(1)] }))).status).toBe(400);
  const { preferences } = await (await handle(adminRequest(edit))).json();
  expect(preferences).toMatchObject({ priorityOrder: edit.priorityOrder, revision: expect.any(String) });
  expect(await (await adminApi()(adminRequest())).json()).toMatchObject({ preferences });
  expect((await handle(adminRequest(edit))).status).toBe(409);
  expect((await handle(adminRequest({ action: "simulate", snapshot: {} }))).status).toBe(400);
  expect(db.get("SELECT count(*) AS count FROM kv WHERE scope='smartRouter'").count).toBe(1);
  expect(db.get("SELECT count(*) AS count FROM budgetCommitments").count).toBe(0);
  expect(db.get("SELECT count(*) AS count FROM inferenceAttempts").count).toBe(0);
});

it("keeps legacy preferences strict and applies an explicit administrative opt-in only to simulation", async () => {
  const [id, keyId] = [1, 2].map(identity);
  addConnection(id);
  client([id]);
  db.run("UPDATE apiKeys SET id=?", [keyId]);
  const revision = randomUUID();
  db.run("INSERT INTO kv(scope,key,value) VALUES ('smartRouter','preferences',?)",
    [JSON.stringify({ ...routing, revision, priorityOrder: [] })]);
  const handle = adminApi();
  const { preferences } = await (await handle(adminRequest())).json();
  expect(preferences).toMatchObject({ revision, allowColdStart: false });
  const simulate = { action: "simulate", keyId, model: canonical, text: fixtureText, maxCompletionTokens: 4 };
  expect((await (await handle(adminRequest(simulate))).json()).plan.order).toEqual([]);
  expect((await handle(adminRequest({ ...simulate, allowColdStart: true }))).status).toBe(400);
  const edit = { action: "save_preferences", ...preferences, allowColdStart: true };
  expect((await handle(adminRequest(edit))).status).toBe(200);
  const { plan: result } = await (await handle(adminRequest(simulate))).json();
  expect(result).toMatchObject({ order: [id], dispatch: "not_authorized" });
  expect(result.considered[0].evidence).toMatchObject({ availability: "unknown", coldStart: "allowed" });
  expect(db.get("SELECT count(*) AS n FROM inferenceAttempts").n).toBe(0);
});

it("resolves the selected local key, scrubs labels and simulates all strategies on saved preferences", async () => {
  const [a, b, c, keyId] = [1, 2, 3, 4].map(identity);
  for (const id of [a, b, c]) { addConnection(id); observe(id); }
  client([a, b, c]);
  db.run("UPDATE apiKeys SET id=?, name=?", [keyId, "Label with " + credential(b)]);
  db.run("UPDATE providerConnections SET name=? WHERE id=?", ["Label with " + localKey, a]);
  db.run("UPDATE providerConnections SET name='Secondary connection' WHERE id=?", [b]);
  addBudget(a, { rate: "2" });
  addBudget(b, { rate: "1" });
  const incoming = { action: "simulate", keyId, model: canonical, text: fixtureText, maxCompletionTokens: 4 };
  const handle = adminApi();
  const index = await (await handle(adminRequest())).json();
  expect(index.keys).toEqual([{ id: keyId, name: null }]);
  expect(index.connections).toContainEqual({ id: a, name: null });
  expect(index.connections).toContainEqual({ id: b, name: "Secondary connection" });
  expect((await handle(adminRequest({ ...incoming, keyId: identity(99) }))).status).toBe(404);
  expect((await handle(adminRequest({ ...incoming, text: "笑".repeat(1000) }))).status).toBe(400);

  let revision = index.preferences.revision;
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
  for (const [strategy, order] of [
    ["priority_order", [a, b, c]], ["quota_first", [a, b, c]], ["lowest_estimated_cost", [b, a]],
  ]) {
    const edit = { action: "save_preferences", ...routing, revision, strategy, priorityOrder: [a, b, c] };
    const saved = await (await handle(adminRequest(edit))).json();
    revision = saved.preferences.revision;
    const changes = db.get("SELECT total_changes() AS count").count;
    db.exec("PRAGMA query_only=ON");
    try {
      const response = await handle(adminRequest(incoming));
      expect(response.status).toBe(200);
      const serialized = await response.text();
      expect(serialized).not.toMatch(/fixture-local-key|fixture-provider-private|fixture-message-private|credentialMac|fingerprint|comparisonKey/);
      const { plan: actual } = JSON.parse(serialized);
      expect(actual).toMatchObject({ order, strategy, dispatch: "not_authorized" });
      const baseline = await adapter.read(request(), { ...routing, strategy, priorityOrder: [a, b, c] });
      for (const candidate of actual.considered) {
        expect(candidate.evidence.resourceEconomics).toMatchObject({
          access: { status: "configured", scope: "connection" },
          valuation: { estimate: { status: candidate.connectionId === c ? "unknown" : "estimated" } },
        });
        delete candidate.evidence.resourceEconomics;
      }
      expect(actual).toEqual(planSmartRoute(baseline.snapshot));
      expect(db.get("SELECT total_changes() AS count").count).toBe(changes);
    } finally {
      db.exec("PRAGMA query_only=OFF");
    }
  }
  const strict = { action: "save_preferences", ...routing, revision, priorityOrder: [], zeroAdditionalChargesRequired: true };
  const accepted = await (await handle(adminRequest(strict))).json();
  const result = await (await handle(adminRequest(incoming))).json();
  expect(result.plan).toMatchObject({ state: "no_eligible_candidate", order: [], dispatch: "not_authorized" });
  expect(result.plan.considered.every(row => row.reasons.includes("zero_additional_charges_required"))).toBe(true);
  expect((await handle(adminRequest({ ...strict, revision: accepted.preferences.revision, strategy: "lowest_estimated_cost",
    zeroAdditionalChargesRequired: false, allowedModes: ["observation"] }))).status).toBe(200);
  expect((await (await handle(adminRequest(incoming))).json()).plan.state).toBe("no_comparable_estimates");
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps the strict barrier when a direct candidate has a known reference tariff", async () => {
  const id = identity(1), keyId = identity(2), knownModel = "gpt-5.4-nano";
  addConnection(id);
  observe(id, { sentModel: knownModel });
  client([id], { models: ["openai/" + knownModel] });
  db.run("UPDATE apiKeys SET id=?", [keyId]);
  const handle = adminApi();
  const result = await handle(adminRequest({ action: "save_preferences", ...routing, revision: null, priorityOrder: [],
    zeroAdditionalChargesRequired: true }));
  expect(result.status).toBe(200);
  const simulate = await handle(adminRequest({ action: "simulate", keyId, model: "openai/" + knownModel,
    text: fixtureText, maxCompletionTokens: 4 }));
  expect(simulate.status).toBe(200);
  const { plan } = await simulate.json();
  expect(plan).toMatchObject({ state: "no_eligible_candidate", order: [], dispatch: "not_authorized" });
  expect(plan.considered[0]).toMatchObject({ eligible: false,
    reasons: expect.arrayContaining(["zero_additional_charges_required"]),
    evidence: { resourceEconomics: { valuation: { reference: { status: "known" } },
      exposure: { status: "unknown" } } } });
});
