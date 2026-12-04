import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBetterSqliteAdapter } from "@/lib/db/adapters/betterSqliteAdapter.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { createBudgetSimulationBindings, createOpenAiBudgetPilot } from "@/lib/budget/openAiBudgetPilot.js";

const model = "synthetic-model";
const body = { model: "openai/" + model, messages: [{ role: "user", content: "fixture message" }], max_completion_tokens: 4 };
const scopeId = "budget-scope";
const allDays = [0, 1, 2, 3, 4, 5, 6];
const policy = { scopeId, currency: "USD", revision: "p1", mode: "fixed_daily", dailyLimit: "300000",
  monthlyLimit: "12000000", eligibleWeekdays: allDays, timeZone: "UTC", zeroAdditionalChargesRequired: false };
const tariff = { scopeId, provider: "openai", model, revision: "t1", currency: "USD", priceKind: "standard",
  rates: { input: "1", cacheWrite: "1", cachedInput: "0.5", output: "1", reasoning: "2" } };
const settings = { scopeId, model, enabled: true, riskAccepted: true, acceptanceVersion: "estimated-spend-v1",
  profile: { inputPaddingPercent: 100, maxBodyBytes: 2048, maxCompletionTokens: 100 } };
const proofKey = Buffer.alloc(32, 7);
const start = Date.UTC(2026, 3, 25, 12);
const request = (input = body, { token = "fixture-client-one", path = "/v1/chat/completions", headers, signal } = {}) =>
  new Request("http://local.invalid" + path, { method: "POST", headers: { Authorization: "Bearer " + token, ...headers },
    body: JSON.stringify(input), signal });
const response = (input = 2, output = 1) => Response.json({ model, choices: [{ finish_reason: "stop" }],
  usage: { prompt_tokens: input, completion_tokens: output, prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 0 } } });
let directory, db, file, clock, repo, bindings, prepare, send;
const now = () => clock;

function addConnection(id, mode) {
  db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
    VALUES(?,'openai','apikey',1,?,'fixture','fixture')`, [id, JSON.stringify({ apiKey: "fixture-credential-" + id })]);
  if (mode) db.run("INSERT INTO quotaEnforcementConnections(connectionId,mode) VALUES(?,?)", [id, mode]);
}

function addClient(id, connections, models = [body.model]) {
  db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
    VALUES(?,?,1,'fixture',1,?,?)`, [id, "fixture-client-" + id, JSON.stringify(models),
    JSON.stringify({ mode: "restricted", connectionIds: connections })]);
}

const enable = (connectionId = "first", fields = {}, store = bindings) => store.enable({ ...settings, connectionId, ...fields });
const pilot = (connectionId = "first", options = {}) =>
  createOpenAiBudgetPilot({ db, connectionId, model, proofKey, now, prepareSimulation: prepare, ...options });
const commitments = () => db.all("SELECT * FROM budgetCommitments ORDER BY rowid");
const attempts = () => db.all("SELECT * FROM inferenceAttempts ORDER BY rowid");
const errorCode = async result => (await result.json()).error.code;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "budget-pilot-"));
  file = join(directory, "db.sqlite");
  db = createBetterSqliteAdapter(file, { manageSignals: false });
  db.exec("PRAGMA synchronous=FULL");
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  clock = start;
  repo = createBudgetReservationRepository(db, { now });
  bindings = createBudgetSimulationBindings(db, { proofKey, now });
  repo.savePolicy(policy);
  repo.saveTariff(tariff);
  addConnection("first");
  addClient("one", ["first"]);
  send = vi.fn(async () => response());
  prepare = vi.fn(async () => send);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("Simulated Budget Manager submission", () => {
  it.each(["fixed_daily", "adaptive_daily", "monthly_only"])("reserves, sends once and settles under %s", async mode => {
    repo.savePolicy({ ...policy, mode, revision: "p2" });
    enable();
    const result = await pilot()(request());
    expect(result.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0][0];
    expect(Object.keys(sent).sort()).toEqual(["body", "method", "signal"]);
    expect(Object.isFrozen(sent)).toBe(true);
    expect(JSON.parse(sent.body)).toMatchObject({ model, stream: false, n: 1, max_completion_tokens: 4 });
    const [commitment] = commitments();
    expect(commitment).toMatchObject({ state: "measured", tariffRevision: "t1", policyRevision: "p2", measured: "3000" });
    expect(commitment.reserved).toBe(String((Buffer.byteLength(sent.body) + 8) * 1000));
    expect(commitment.estimateInput).not.toContain("fixture message");
    expect(commitment.attemptId).toBe(attempts()[0].id);
    expect(attempts()).toHaveLength(1);
    expect(repo.inspect(scopeId)).toMatchObject({ monthly: { spent: "3000", pending: "0" }, providerReportedCharge: null });
    expect(repo.arm({ attemptId: commitment.attemptId, eventId: randomUUID() }).barrierRecorded).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ dailyLimit: "1" }, "exceeds_daily_capacity"],
    [{ monthlyLimit: "1" }, "exceeds_monthly_capacity"],
    [{ eligibleWeekdays: [1, 2, 3, 4, 5] }, "ineligible_day"],
    [{ eligibleWeekdays: [] }, "no_eligible_days_remaining"],
  ])("denies insufficient capacity or an ineligible day with no dispatch", async (config, reason) => {
    repo.savePolicy({ ...policy, ...config, revision: "p2" });
    enable();
    expect(await errorCode(await pilot()(request()))).toBe(reason);
    expect(send).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(commitments()).toEqual([]);
    expect(attempts()).toMatchObject([{ state: "not_sent" }]);
  });

  it("requires independent administrative enablement and rejects protected resources and client overrides", async () => {
    expect(() => enable("first", { riskAccepted: false })).toThrow();
    expect(await errorCode(await pilot()(request()))).toBe("budget_manager_acceptance_required");
    repo.savePolicy({ ...policy, zeroAdditionalChargesRequired: true, revision: "p2" });
    expect(() => enable()).toThrow("zero_additional_charges_required");
    repo.savePolicy({ ...policy, revision: "p3" });
    enable();
    const handle = pilot();
    expect((await handle(request({ ...body, scopeId: "other", tariffRevision: "cheap" }))).status).toBe(400);
    expect((await handle(request({ ...body, stream: true }))).status).toBe(400);
    expect((await handle(request(body, { headers: { "x-api-key": "fixture" } }))).status).toBe(401);
    expect((await handle(request(body, { token: "unrecognized" }))).status).toBe(401);
    expect((await handle(request(body, { path: "/v1/responses" }))).status).toBe(403);
    addClient("two", ["other"]);
    addClient("three", ["first"], ["openai/other-model"]);
    expect((await handle(request(body, { token: "fixture-client-two" }))).status).toBe(403);
    expect((await handle(request(body, { token: "fixture-client-three" }))).status).toBe(403);
    db.run("INSERT INTO kv(scope,key,value) VALUES('modelAliases',?,'{}')", [model]);
    expect((await handle(request())).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses absent pricing categories and stale or incompatible credentials", async () => {
    repo.saveTariff({ ...tariff, revision: "t2", rates: { input: "1" } });
    enable();
    expect(await errorCode(await pilot()(request()))).toBe("budget_manager_price_unknown");
    db.run("UPDATE providerConnections SET data=? WHERE id='first'", [JSON.stringify({ apiKey: "fixture-replaced" })]);
    expect(await errorCode(await pilot()(request()))).toBe("budget_manager_credential_changed");
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["policy", () => repo.savePolicy({ ...policy, revision: "p2" }), "policy_changed"],
    ["tariff", () => repo.saveTariff({ ...tariff, revision: "t2" }), "tariff_changed"],
    ["binding", () => bindings.disable("first", model), "submission_changed"],
    ["duplicate", () => {
      addConnection("second");
      db.run("UPDATE providerConnections SET data=(SELECT data FROM providerConnections WHERE id='first') WHERE id='second'");
    }, "submission_changed"],
    ["credential", () => db.run("UPDATE providerConnections SET data=? WHERE id='first'", [JSON.stringify({ apiKey: "fixture-rotated" })]), "submission_changed"],
    ["rollover", () => { clock += 86_400_000; }, "budget_window_changed"],
  ])("revalidates %s after preparation before arming the barrier", async (_field, change, reason) => {
    enable();
    prepare.mockImplementation(async () => { change(); return send; });
    const result = await pilot()(request());
    expect(await errorCode(result)).toBe(reason);
    expect(send).not.toHaveBeenCalled();
    expect(commitments()).toMatchObject([{ state: "released", barrierEventId: null }]);
  });

  it("requires fresh acceptance after a tariff revision and preserves the previous tariff", async () => {
    enable();
    const handle = pilot();
    expect((await handle(request())).status).toBe(200);
    repo.saveTariff({ ...tariff, revision: "t2" });
    expect(await errorCode(await handle(request()))).toBe("budget_manager_tariff_changed");
    expect(send).toHaveBeenCalledTimes(1);
    enable();
    expect((await handle(request())).status).toBe(200);
    expect(commitments().map(row => row.tariffRevision)).toEqual(["t1", "t2"]);
    expect(db.all("SELECT revision FROM budgetTariffs ORDER BY sequence").map(row => row.revision)).toEqual(["t1", "t2"]);
  });

  it("allows only one concurrent reservation across separately connected SQLite sessions", async () => {
    repo.savePolicy({ ...policy, revision: "p2", dailyLimit: "215000" });
    addConnection("second");
    addClient("two", ["second"]);
    enable();
    enable("second");
    const another = createBetterSqliteAdapter(file, { manageSignals: false });
    another.exec("PRAGMA synchronous=FULL");
    let resume;
    const wait = new Promise(resolve => { resume = resolve; });
    let confirmReserved;
    const reserved = new Promise(resolve => { confirmReserved = resolve; });
    const first = pilot("first", { prepareSimulation: async () => { confirmReserved(); await wait; return send; } })(request());
    try {
      await reserved;
      const [pending] = commitments();
      expect(createBudgetReservationRepository(another, { now }).arm({
        attemptId: pending.attemptId, eventId: randomUUID(),
      })).toEqual({ barrierRecorded: false, reason: "submission_changed" });
      expect(await errorCode(await pilot("second", { db: another })(request(body, { token: "fixture-client-two" })))).toBe("exceeds_daily_capacity");
      expect(send).not.toHaveBeenCalled();
    } finally {
      resume();
      await first;
      another.close();
    }
    expect((await first).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    expect(commitments()).toHaveLength(1);
  });

  it("accounts for an overrun and refuses a new submission after the limit is exhausted", async () => {
    enable();
    send.mockImplementation(async () => response(300, 2));
    const handle = pilot();
    expect((await handle(request())).status).toBe(200);
    expect(commitments()).toMatchObject([{ state: "measured", measured: "302000", tariffRevision: "t1" }]);
    expect(BigInt(commitments()[0].reserved)).toBeLessThan(302000n);
    expect(repo.inspect(scopeId).capacity).toBe("0");
    expect(await errorCode(await handle(request()))).toBe("daily_limit_reached");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("excludes both token modalities and never falls back", async () => {
    enable();
    for (const mode of ["quota_only", "quota_guard"]) {
      db.run("INSERT INTO quotaEnforcementConnections(connectionId,mode) VALUES('first',?) ON CONFLICT DO UPDATE SET mode=excluded.mode", [mode]);
      expect((await pilot()(request())).status).toBe(403);
      expect(() => enable()).toThrow("budget_simulation_credential_unavailable");
    }
    expect(send).not.toHaveBeenCalled();
    expect(commitments()).toEqual([]);
  });

  it("distinguishes preparation failure, incomplete usage and timeout", async () => {
    enable();
    const handle = pilot();
    prepare.mockRejectedValueOnce(new Error("fixture unavailable"));
    expect((await handle(request())).status).toBe(503);
    expect(send).not.toHaveBeenCalled();
    expect(commitments()).toMatchObject([{ state: "released" }]);
    send.mockRejectedValueOnce(new DOMException("fixture timeout", "TimeoutError"));
    expect((await handle(request())).status).toBe(502);
    expect(attempts().at(-1)).toMatchObject({ state: "uncertain", outcome: "timeout" });
    expect(commitments().at(-1)).toMatchObject({ state: "dispatch_possible", measured: null });
    send.mockResolvedValueOnce(Response.json({ model, choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 2 } }));
    expect((await handle(request())).status).toBe(200);
    expect(commitments().at(-1)).toMatchObject({ state: "dispatch_possible", measured: null });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("denies on persistence failure before reserve or barrier, retaining exposure after a settlement error", async () => {
    enable();
    const handle = pilot();
    const fail = (operation, when) => db.exec(`CREATE TRIGGER fail_budget BEFORE ${operation} ON budgetCommitments ${when}
      BEGIN SELECT RAISE(ABORT, 'synthetic write failed'); END`);
    fail("INSERT", "");
    expect((await handle(request())).status).toBe(503);
    expect(send).not.toHaveBeenCalled();
    expect(commitments()).toEqual([]);
    db.exec("DROP TRIGGER fail_budget");
    fail("UPDATE", "WHEN NEW.state='dispatch_possible'");
    expect((await handle(request())).status).toBe(503);
    expect(send).not.toHaveBeenCalled();
    expect(commitments()).toMatchObject([{ state: "released", barrierEventId: null }]);
    db.exec("DROP TRIGGER fail_budget");
    fail("UPDATE", "WHEN NEW.state='measured'");
    expect((await handle(request())).status).toBe(502);
    expect(send).toHaveBeenCalledTimes(1);
    expect(commitments().at(-1)).toMatchObject({ state: "dispatch_possible", measured: null });
    expect(repo.inspect(scopeId).reasons).toEqual(["unsettled_usage_evidence"]);
  });
});
