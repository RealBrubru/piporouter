import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBudgetExecutionBindings, createBudgetSimulationBindings } from "@/lib/budget/budgetSimulationBindings.js";
import { BUDGET_EXECUTION_RISK_VERSION } from "@/lib/budget/budgetExecutionConstants.js";
import { createAttemptRegistryRepository } from "@/lib/db/repos/attemptRegistryRepo.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { assertLegacyQuotaDispatch, filterLegacyQuotaConnections } from "@/lib/db/repos/quotaCredentialIdentity.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { markGuardPilotDirectory } from "@/lib/quota/guardPilotFiles.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { createBudgetManagerExecution } from "@/lib/routing/budgetManagerExecution.js";
import { readSmartRouterPreferences, writeSmartRouterPreferences } from "@/lib/routing/smartRouterPreferences.js";

const ids = ["10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002"];
const scopeId = "fixture-budget";
const model = "gpt-5.4-nano";
const snapshot = "gpt-5.4-nano-2026-03-17";
const canonical = "openai/" + model;
const proofKey = Buffer.alloc(32, 6);
const token = "fixture-local-token";
const body = { model: canonical, messages: [{ role: "user", content: "Synthetic text" }], max_completion_tokens: 4 };
const profile = { inputPaddingPercent: 100, maxBodyBytes: 1024, maxCompletionTokens: 16 };
const policy = { scopeId, mode: "fixed_daily", revision: "p1", currency: "USD", monthlyLimit: "2000000", dailyLimit: "200000",
  timeZone: "UTC", eligibleWeekdays: [0,1,2,3,4,5,6], zeroAdditionalChargesRequired: false };
const tariff = (scope = scopeId, rate = "1", revision = "t1") => ({ scopeId: scope, provider: "openai", model,
  revision, currency: "USD", priceKind: "standard",
  rates: { input: rate, cachedInput: rate, cacheWrite: rate, output: rate, reasoning: rate } });
const consent = (connectionId, scope = scopeId) => ({ connectionId, scopeId: scope, model,
  enabled: true, riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION, profile });
let folder, db, repo, bindings, clock, upstream, runtime, calls, respond;
const now = () => clock;
const credential = index => "fixture-budget-provider-" + index;
const commitments = () => db.all("SELECT * FROM budgetCommitments ORDER BY rowid");
const currentDay = () => new Date(now()).toISOString().slice(0, 10);

function reply(res, { status = 200, input = 2, output = 1, usage = true, returned = snapshot } = {}) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ model: returned, choices: [{ finish_reason: "stop" }],
    ...(usage ? { usage: { prompt_tokens: input, ...(output === null ? {} : { completion_tokens: output }) } } : {}) }));
}

function addConnection(index) {
  const id = ids[index], time = new Date(clock - 600_000).toISOString();
  db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
    VALUES (?,'openai','apikey',1,?,?,?)`, [id, JSON.stringify({ apiKey: credential(index) }), time, time]);
  return id;
}

function observe(id, status = 200) {
  const r = createAttemptRegistryRepository(db, { now });
  const at = clock - 20, epochId = randomUUID(), attemptId = randomUUID();
  r.openEpoch({ id: epochId, instanceId: randomUUID(), instrumentationVersion: "openai-direct-v3",
    route: "chat_completions", operation: "chat", transport: "http", barrierCertified: false, openedAt: at });
  let version = r.prepare({ request: { id: randomUUID(), route: "chat_completions", requestedModel: canonical, receivedAt: at },
    attempt: { id: attemptId, epochId, provider: "openai", connectionId: id, purpose: "primary" },
    eventId: randomUUID(), occurredAt: at, knownAt: at }).version;
  const event = () => ({ attemptId, expectedVersion: version, eventId: randomUUID(), occurredAt: at, knownAt: at });
  version = r.markDispatchPossible({ ...event(), sentModel: model, binding: { status: "unknown" } }).version;
  version = r.acknowledge({ ...event(), httpStatus: status, providerAccepted: "unknown", source: "transport" }).version;
  r.finish({ ...event(), state: "closed", outcome: status < 300 ? "completed" : "provider_error" });
}

function prepare({ config = {}, second = false, split = false, cold = true, known = false, secondKnown = false,
  strategy = "lowest_estimated_cost", maxTime = 500, cost = tariff(), permission = {} } = {}) {
  repo.savePolicy({ ...policy, ...config });
  repo.saveTariff(cost);
  const members = [addConnection(0)];
  bindings.enable(consent(ids[0]));
  if (second) {
    members.push(addConnection(1));
    if (split) {
      repo.savePolicy({ ...policy, scopeId: "fixture-second" });
      repo.saveTariff(tariff("fixture-second", "0.25"));
    }
    bindings.enable(consent(ids[1], split ? "fixture-second" : scopeId));
    if (secondKnown) observe(ids[1]);
  }
  if (known) observe(ids[0]);
  db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
    VALUES ('fixture-local',?,1,?,1,?,?)`, [token, new Date(clock).toISOString(), JSON.stringify([canonical]),
    JSON.stringify({ mode: "restricted", connectionIds: members })]);
  expect(writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), strategy, priorityOrder: members,
    allowedModes: ["budget_manager"], allowMonetarySpend: true, allowColdStart: cold, ...permission })).toBeTruthy();
  runtime = createBudgetManagerExecution({ db, proofKey, connectionIds: members, model, expectedKeyId: "fixture-local",
    now, timeoutMs: maxTime, loopbackOrigin: "http://127.0.0.1:" + upstream.address().port });
}

function invoke(input = body, key = token) {
  return runtime.handle(new Request("http://127.0.0.1/v1/chat/completions", { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key }, body: JSON.stringify(input) }));
}

function changeBeforeBarrier(change) {
  const exec = db.exec.bind(db);
  let updated = false;
  vi.spyOn(db, "exec").mockImplementation(sql => {
    if (!updated && sql === "BEGIN IMMEDIATE" && commitments().some(row => row.state === "reserved")) {
      updated = true;
      change();
    }
    return exec(sql);
  });
}

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "budget-execution-"));
  const file = join(folder, "fixture.sqlite");
  markGuardPilotDirectory(file);
  db = await openQuotaPilotWriter(file, { manageSignals: false });
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  clock = Date.UTC(2026, 3, 30, 23, 55);
  repo = createBudgetReservationRepository(db, { now });
  bindings = createBudgetExecutionBindings(db, { proofKey, now });
  runtime = undefined;
  respond = reply;
  calls = [];
  upstream = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      calls.push({ authorization: req.headers.authorization, path: req.url, body: JSON.parse(Buffer.concat(chunks)) });
      respond(res);
    });
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.close();
  await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); });
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

it.each(["monthly_only", "fixed_daily", "adaptive_daily"])("dispatches once and settles the reviewed snapshot in %s", async mode => {
  prepare({ config: { mode, monthlyLimit: mode === "adaptive_daily" ? "200000" : policy.monthlyLimit } });
  expect((await invoke()).status).toBe(200);
  expect(calls).toEqual([{ authorization: "Bearer " + credential(0), path: "/v1/chat/completions",
    body: { ...body, model, n: 1, stream: false } }]);
  const [row] = commitments();
  expect(row).toMatchObject({ state: "measured", measured: "3000", policyRevision: "p1", tariffRevision: "t1", day: currentDay() });
  expect(row.reserved).toBe(String((Buffer.byteLength(JSON.stringify(calls[0].body)) + 4) * 1000));
  expect(row.estimateInput).not.toContain("Synthetic text");
  const view = repo.inspect(scopeId);
  expect(view).toMatchObject({ monthly: { spent: "3000", pending: "0" }, providerReportedCharge: null });
  expect(view.opening.allocation).toBe(mode === "monthly_only" ? null : "200000");
  expect(db.get("SELECT COUNT(*) AS n FROM inferenceAttemptEvents WHERE kind='dispatch'").n).toBe(1);
  expect(repo.arm({ attemptId: row.attemptId, eventId: randomUUID() }).barrierRecorded).toBe(false);
});

it("requires separate live consent and does not trust simulation assignments", async () => {
  repo.savePolicy(policy);
  repo.saveTariff(tariff());
  addConnection(0);
  const simulation = createBudgetSimulationBindings(db, { proofKey, now });
  expect(() => bindings.enable({ ...consent(ids[0]), acceptanceVersion: "estimated-spend-v1" })).toThrow();
  simulation.enable({ ...consent(ids[0]), acceptanceVersion: "estimated-spend-v1" });
  expect(bindings.resolve(ids[0], model, now()).reason).toBe("budget_execution_acceptance_required");
  expect(() => bindings.enable(consent(ids[0]))).toThrow("budget_execution_scope_conflict");
  expect(() => createBudgetManagerExecution({ db, proofKey, connectionIds: [ids[0]], model, expectedKeyId: "fixture-local", now }))
    .toThrow("inventory unavailable");
  expect(calls).toEqual([]);
});

it("quarantines a live or revoked binding from legacy routing, including duplicate wire use", async () => {
  prepare();
  const rows = db.all("SELECT id,data FROM providerConnections");
  expect(filterLegacyQuotaConnections(db, rows)).toEqual([]);
  expect(() => assertLegacyQuotaDispatch(db, ids[0], { Authorization: "Bearer " + credential(0) })).toThrow();
  addConnection(1);
  db.run("UPDATE providerConnections SET data=(SELECT data FROM providerConnections WHERE id=?) WHERE id=?", ids);
  expect(filterLegacyQuotaConnections(db, db.all("SELECT id,data FROM providerConnections"))).toEqual([]);
  bindings.revoke(ids[0], model);
  expect(filterLegacyQuotaConnections(db, rows)).toEqual([]);
  expect((await invoke()).status).toBe(403);
  expect(calls).toEqual([]);
});

it.each(["daily limit", "monthly limit", "ineligible day", "missing tariff", "strict", "cold disabled", "expired", "spend denied"])(
  "makes no submissions with %s", async reason => {
    prepare({ cold: reason !== "cold disabled", config: reason === "daily limit" ? { dailyLimit: "1" }
      : reason === "monthly limit" ? { monthlyLimit: "1" } : reason === "ineligible day" ? { eligibleWeekdays: [0] } : {},
      cost: reason === "missing tariff" ? { ...tariff(), rates: { input: "1" } } : undefined,
      known: reason === "expired",
      permission: { zeroAdditionalChargesRequired: reason === "strict", allowMonetarySpend: reason !== "spend denied" } });
    if (reason === "expired") clock += 300_000;
    expect((await invoke()).status).toBe(403);
    expect(commitments()).toEqual([]);
    expect(calls).toEqual([]);
  });

it("chooses a genuinely cheaper comparable live estimate and restricts it to the local key", async () => {
  prepare({ second: true, split: true, known: true, secondKnown: true });
  expect((await invoke()).status).toBe(200);
  expect(calls.map(c => c.authorization)).toEqual(["Bearer " + credential(1)]);
  db.run("UPDATE apiKeys SET connectionPolicy=? WHERE id='fixture-local'",
    [JSON.stringify({ mode: "restricted", connectionIds: [ids[0]] })]);
  expect((await invoke()).status).toBe(200);
  expect(calls.map(c => c.authorization)).toEqual(["Bearer " + credential(1), "Bearer " + credential(0)]);
  expect(commitments().map(row => row.measured)).toEqual(["750", "3000"]);
});

it.each(["policy", "tariff", "credential", "revocation", "day", "month"])(
  "releases the known pre-send commitment after %s changes", async reason => {
    if (reason === "day") clock -= 86_400_000;
    prepare({ known: true });
    changeBeforeBarrier(() => {
      if (reason === "policy") repo.savePolicy({ ...policy, revision: "p2" });
      if (reason === "tariff") repo.saveTariff(tariff(scopeId, "2", "t2"));
      if (reason === "credential") db.run("UPDATE providerConnections SET data=? WHERE id=?",
        [JSON.stringify({ apiKey: "fixture-rotated-key" }), ids[0]]);
      if (reason === "revocation") bindings.revoke(ids[0], model);
      if (reason === "day" || reason === "month") clock += 86_400_000;
    });
    expect((await invoke()).status).toBe(403);
    expect(commitments()).toMatchObject([{ state: "released", barrierEventId: null }]);
    expect(calls).toEqual([]);
  });

it.each(["fixed_daily", "adaptive_daily"])("counts concurrent connections against one %s scope before usage arrives", async mode => {
  prepare({ second: true, known: true, secondKnown: true, maxTime: 1000,
    config: { mode, monthlyLimit: mode === "adaptive_daily" ? "200000" : policy.monthlyLimit } });
  let entered, finish;
  const reached = new Promise(resolve => { entered = resolve; });
  respond = res => { finish = () => reply(res); entered(); };
  const first = invoke();
  await reached;
  expect((await invoke()).status).toBe(403);
  finish();
  expect((await first).status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(commitments()).toHaveLength(1);
  expect(db.get("SELECT count(*) AS n FROM budgetDayOpenings").n).toBe(1);
});

it("records a complete measured overrun and leaves no capacity for a second submission", async () => {
  prepare({ known: true });
  respond = res => reply(res, { input: 300, output: 5 });
  expect((await invoke()).status).toBe(200);
  expect(commitments()[0]).toMatchObject({ state: "measured", measured: "305000" });
  expect(repo.inspect(scopeId)).toMatchObject({ monthly: { spent: "305000", pending: "0" } });
  expect((await invoke()).status).toBe(403);
  expect(calls).toHaveLength(1);
});

it.each(["timeout", "incomplete", "HTTP error", "unreviewed snapshot"])(
  "retains uncertain exposure and never switches connections after %s", async reason => {
    prepare({ second: true, split: true, maxTime: 80 });
    respond = res => {
      if (reason === "timeout") return;
      if (reason === "incomplete") reply(res, { output: null });
      if (reason === "HTTP error") reply(res, { status: 429, usage: false });
      if (reason === "unreviewed snapshot") reply(res, { returned: "gpt-5.4-nano-unreviewed" });
    };
    expect((await invoke()).status).toBe(reason === "timeout" ? 502 : reason === "HTTP error" ? 429 : 200);
    expect(commitments()).toMatchObject([{ state: "dispatch_possible", measured: null }]);
    expect(calls.map(call => call.authorization)).toEqual(["Bearer " + credential(1)]);
  });

it("fails closed if recording the persistent barrier fails", async () => {
  prepare({ second: true, split: true });
  const run = db.run.bind(db);
  vi.spyOn(db, "run").mockImplementation((sql, args) => {
    if (sql.includes("UPDATE budgetCommitments SET state='dispatch_possible'")) throw new Error("fixture persistence failure");
    return run(sql, args);
  });
  expect((await invoke()).status).toBe(503);
  expect(commitments()).toMatchObject([{ state: "released", barrierEventId: null }]);
  expect(db.get("SELECT COUNT(*) AS n FROM inferenceAttemptEvents WHERE kind='dispatch'").n).toBe(0);
  expect(calls).toEqual([]);
  expect((await invoke()).status).toBe(503);
  expect(calls).toEqual([]);
});

it("uses the newly opened month after known settlement and keeps the prior month intact", async () => {
  prepare({ known: true, config: { mode: "adaptive_daily", monthlyLimit: "10000000" } });
  expect((await invoke()).status).toBe(200);
  clock += 86_400_000;
  observe(ids[0]);
  expect((await invoke()).status).toBe(200);
  expect(commitments().map(row => [row.period, row.measured])).toEqual([["2026-04","3000"],["2026-05","3000"]]);
  expect(repo.inspect(scopeId).monthly.spent).toBe("3000");
  expect(db.get("SELECT COUNT(*) AS n FROM budgetDayOpenings").n).toBe(2);
});

it("retains unresolved exposure across the month boundary and blocks new commitments", async () => {
  prepare({ known: true });
  respond = res => reply(res, { usage: false });
  expect((await invoke()).status).toBe(200);
  clock += 86_400_000;
  observe(ids[0]);
  expect((await invoke()).status).toBe(403);
  expect(repo.inspect(scopeId)).toMatchObject({ state: "paused", reasons: ["prior_period_unresolved_dispatch"] });
  expect(commitments()).toMatchObject([{ period: "2026-04", state: "dispatch_possible" }]);
  expect(calls).toHaveLength(1);
});

it("does not open the live transport on a database used for loopback", async () => {
  prepare();
  await runtime.close();
  expect(() => createBudgetManagerExecution({ db, proofKey, connectionIds: [ids[0]], model,
    expectedKeyId: "fixture-local", now })).toThrow("cannot mix live and loopback");
  expect(calls).toEqual([]);
});
