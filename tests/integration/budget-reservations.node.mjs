import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createBetterSqliteAdapter } from "../../src/lib/db/adapters/betterSqliteAdapter.js";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import { MIGRATIONS } from "../../src/lib/db/migrations/index.js";
import { createAttemptRegistryRepository } from "../../src/lib/db/repos/attemptRegistryRepo.js";
import { createBudgetReservationRepository } from "../../src/lib/db/repos/budgetReservationRepo.js";
import { TABLES, buildCreateTableSql } from "../../src/lib/db/schema.js";

const first = Date.parse("2026-04-25T12:00:00Z");
const model = "test-model";
const policy = { scopeId: "shared", revision: "p1", currency: "USD", mode: "fixed_daily", monthlyLimit: "12000",
  dailyLimit: "10000", timeZone: "UTC", eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6], zeroAdditionalChargesRequired: false };
const tariff = { scopeId: "shared", provider: "synthetic", model, revision: "t1", currency: "USD", priceKind: "standard",
  rates: { input: "1", output: "1", cachedInput: "1", cacheWrite: "1", reasoning: "1" } };

async function open(file, driver) {
  const db = driver === "node" ? await createNodeSqliteAdapter(file, { manageSignals: false }) : createBetterSqliteAdapter(file);
  db.exec("PRAGMA synchronous=FULL");
  return db;
}

async function setup(t, configuration = {}, driver = "node") {
  const directory = mkdtempSync(join(tmpdir(), "budget-reservations-"));
  const file = join(directory, "fixture.sqlite");
  const db = await open(file, driver);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  db.transaction(() => MIGRATIONS.forEach(migration => migration.up(db)));
  let time = first;
  const now = () => time;
  const repo = createBudgetReservationRepository(db, { now });
  const registry = createAttemptRegistryRepository(db, { now });
  const epochId = randomUUID();
  registry.openEpoch({ id: epochId, instanceId: randomUUID(), instrumentationVersion: "fixture", route: "chat_completions",
    operation: "chat", transport: "http", barrierCertified: true, openedAt: time });
  const config = { ...policy, ...configuration };
  repo.savePolicy(config);
  repo.saveTariff({ ...tariff, scopeId: config.scopeId });
  function prepare(tokens, connectionId = "connection-a", scopeId = config.scopeId) {
    const attemptId = randomUUID();
    registry.prepare({ request: { id: randomUUID(), route: "chat_completions", requestedModel: model, receivedAt: now() },
      attempt: { id: attemptId, provider: "synthetic", purpose: "primary", epochId, connectionId },
      eventId: randomUUID(), occurredAt: now(), knownAt: now() });
    return { attemptId, scopeId, model, tariffRevision: "t1",
      usage: { input: String(tokens), output: "0", cachedInput: "0", cacheWrite: "0", reasoning: "0" } };
  }
  function event(attemptId) {
    return { attemptId, eventId: randomUUID(), expectedVersion: db.get("SELECT version FROM inferenceAttempts WHERE id=?", [attemptId]).version,
      occurredAt: now(), knownAt: now() };
  }
  function usage(attemptId, input, completeness = "complete", counts = {}) {
    return registry.recordUsage({ ...event(attemptId), usage: { quality: "measured", source: "provider", completeness,
      inputTokens: String(input), outputTokens: "0", ...counts } }).eventId;
  }
  function finish(attemptId, state = "uncertain", outcome = "timeout") {
    return registry.finish({ ...event(attemptId), state, outcome });
  }
  return { db, file, now, repo, registry, config, prepare, event, usage, finish, setTime: value => { time = value; } };
}

if (process.argv[2] === "reserve-worker") {
  const db = await open(process.argv[3], process.argv[4]);
  process.on("message", async ({ input, time }) => {
    try {
      const result = createBudgetReservationRepository(db, { now: () => time }).reserve(input);
      db.close();
      process.send(result, () => process.disconnect());
    } catch (error) {
      process.send({ error: error.code ?? error.message }, () => process.disconnect());
    }
  });
  process.send("ready");
} else {
  test("006 upgrades 005 atomically and preserves existing records", async () => {
    const db = await createNodeSqliteAdapter(":memory:", { manageSignals: false });
    try {
      for (const [name, table] of Object.entries(TABLES)) {
        if (!name.startsWith("budget")) db.exec(buildCreateTableSql(name, table));
      }
      db.exec("INSERT INTO usageDaily(dateKey,data) VALUES ('2026-04-01','{}')");
      const upgrade = MIGRATIONS.find(item => item.version === 6);
      const broken = { exec(sql) {
        if (sql.includes("idx_budget_commitments_period")) throw new Error("injected DDL failure");
        db.exec(sql);
      } };
      assert.throws(() => db.transaction(() => upgrade.up(broken)), /injected DDL failure/);
      assert.equal(db.get("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name LIKE 'budget%'").n, 0);
      db.transaction(() => upgrade.up(db));
      db.transaction(() => upgrade.up(db));
      assert.equal(db.get("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name LIKE 'budget%'").n, 5);
      assert.equal(db.get("SELECT dateKey FROM usageDaily").dateKey, "2026-04-01");
      assert.equal(db.get("PRAGMA integrity_check").integrity_check, "ok");
      assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
    } finally { db.close(); }
  });

  test("one commitment consumes both limits, including sub-cent amounts and replays", async t => {
    const f = await setup(t);
    const firstAttempt = f.prepare(6);
    assert.deepEqual(f.repo.reserve(firstAttempt), { state: "reserved", reserved: "6000", replay: false });
    assert.equal(f.repo.reserve(firstAttempt).replay, true);
    assert.throws(() => f.repo.reserve({ ...firstAttempt, usage: { ...firstAttempt.usage, input: "7" } }), { code: "identity_conflict" });
    assert.deepEqual(f.repo.reserve(f.prepare(5, "connection-b")), { state: "denied", reason: "exceeds_daily_capacity" });
    assert.equal(f.repo.inspect("shared").daily.pending, "6000");
    assert.equal(f.repo.inspect("shared").monthly.pending, "6000");
    f.setTime(Date.parse("2026-04-26T00:00:00Z"));
    assert.equal(f.repo.reserve(f.prepare(6, "connection-b")).state, "reserved");
    assert.equal(f.repo.reserve(f.prepare(1)).reason, "monthly_limit_reached");
    assert.equal(f.repo.inspect("shared").monthly.pending, "12000");
    f.repo.savePolicy({ ...policy, scopeId: "different" });
    f.repo.saveTariff({ ...tariff, scopeId: "different" });
    assert.equal(f.repo.reserve(f.prepare(10, "connection-b", "different")).state, "reserved");
  });

  for (const mode of ["fixed_daily", "monthly_only"]) {
    test(`concurrent native SQLite processes share one ${mode} capacity`, async t => {
      const f = await setup(t, { mode, monthlyLimit: mode === "monthly_only" ? "10000" : "25000" });
      const inputs = Array.from({ length: 4 }, (_, index) => f.prepare(4, "connection-" + index));
      const workers = inputs.map((_, index) => fork(fileURLToPath(import.meta.url), ["reserve-worker", f.file, index % 2 ? "better" : "node"],
        { stdio: ["ignore", "ignore", "ignore", "ipc"] }));
      t.after(() => { for (const worker of workers) if (worker.exitCode === null) worker.kill(); });
      await Promise.all(workers.map(async worker => assert.equal((await once(worker, "message"))[0], "ready")));
      const results = await Promise.all(workers.map(async (worker, index) => {
        const result = once(worker, "message");
        worker.send({ input: inputs[index], time: first });
        return (await result)[0];
      }));
      assert.equal(results.filter(result => result.state === "reserved").length, 2);
      assert.equal(results.filter(result => result.state === "denied").length, 2);
      assert.equal(f.repo.inspect("shared").monthly.pending, "8000");
      assert.equal(f.db.get("SELECT COUNT(*) n FROM budgetDayOpenings").n, 1);
    });
  }

  test("monthly and adaptive openings survive reopen and count prior pending only once", async t => {
    const f = await setup(t, { mode: "adaptive_daily", monthlyLimit: "60000" });
    const firstView = f.repo.openDay("shared");
    assert.deepEqual(firstView.opening, { capturedAt: first, allocation: "10000" });
    assert.equal(f.repo.reserve(f.prepare(4)).state, "reserved");
    const reopened = await open(f.file, "better");
    try {
      const repo = createBudgetReservationRepository(reopened, { now: f.now });
      assert.deepEqual(repo.openDay("shared").opening, firstView.opening);
      assert.equal(repo.inspect("shared").capacity, "6000");
      f.setTime(Date.parse("2026-04-26T12:00:00Z"));
      assert.equal(repo.openDay("shared").daily.allocation, "11200");
      f.setTime(Date.parse("2026-05-01T12:00:00Z"));
      assert.equal(repo.openDay("shared").monthly.pending, "0");
      assert.equal(f.db.get("SELECT COUNT(*) n FROM budgetPeriods").n, 2);
      assert.equal(f.db.get("SELECT COUNT(*) n FROM budgetCommitments WHERE period='2026-04' AND state='reserved'").n, 1);
    } finally { reopened.close(); }
  });

  test("possible dispatch from a previous month blocks new commitments until attributed without moving its reservation", async t => {
    const f = await setup(t);
    const input = f.prepare(6);
    assert.equal(f.repo.reserve(input).state, "reserved");
    assert.equal(f.repo.arm({ attemptId: input.attemptId, eventId: randomUUID() }).barrierRecorded, true);
    f.finish(input.attemptId);
    f.setTime(Date.parse("2026-05-01T12:00:00Z"));
    assert.deepEqual(f.repo.reserve(f.prepare(1)), { state: "denied", reason: "prior_period_unresolved_dispatch" });
    const view = f.repo.openDay("shared");
    assert.equal(view.capacity, null);
    assert.deepEqual(view.earlierUncertain, { attempts: 1, reserved: "6000" });
    assert.equal(view.monthly.pending, "0");
    assert.equal(f.db.get("SELECT count(*) n FROM budgetDayOpenings WHERE period='2026-05'").n, 0);
    assert.equal(f.repo.settle({ attemptId: input.attemptId }).state, "dispatch_possible");

    const usageEventId = f.usage(input.attemptId, 3);
    const attribution = { day: "2026-05-01", usageEventId, evidenceId: randomUUID() };
    assert.equal(f.repo.settle({ attemptId: input.attemptId, attribution }).reason, "usage_or_attribution_unknown");
    assert.equal(f.repo.settle({ attemptId: input.attemptId, attribution: { ...attribution, day: "2026-04-25" } }).measured, "3000");
    assert.deepEqual({ ...f.db.get("SELECT period,state,measured FROM budgetCommitments WHERE attemptId=?", [input.attemptId]) },
      { period: "2026-04", state: "measured", measured: "3000" });
    assert.equal(f.repo.inspect("shared").earlierUncertain, null);
    assert.equal(f.repo.reserve(f.prepare(1)).state, "reserved");
    assert.equal(f.repo.inspect("shared").monthly.pending, "1000");
  });

  test("policy, tariff, token protection and rollover invalidate an unused barrier explicitly", async t => {
    const f = await setup(t, { mode: "monthly_only" });
    const pending = f.prepare(4);
    assert.equal(f.repo.reserve(pending).state, "reserved");
    const arm = attempt => f.repo.arm({ attemptId: attempt.attemptId, eventId: randomUUID() });
    f.repo.saveTariff({ ...tariff, revision: "t2" });
    assert.equal(arm(pending).reason, "tariff_changed");
    assert.equal(f.repo.reserve(f.prepare(4)).reason, "stale_or_missing_tariff_revision");
    const next = { ...f.prepare(4), tariffRevision: "t2" };
    assert.equal(f.repo.reserve(next).state, "reserved");
    f.repo.savePolicy({ ...f.config, revision: "p2", monthlyLimit: "20000" });
    assert.equal(arm(next).reason, "policy_changed");
    assert.equal(f.repo.reserve({ ...f.prepare(1), tariffRevision: "t2" }).reason, "policy_changed_since_opening");
    assert.equal(f.repo.inspect("shared").capacity, null);
    f.setTime(Date.parse("2026-04-26T12:00:00Z"));
    assert.equal(arm(next).reason, "policy_changed");
    const newer = { ...f.prepare(1, "alternate"), tariffRevision: "t2" };
    assert.equal(f.repo.reserve(newer).state, "reserved");
    f.db.run("INSERT INTO quotaEnforcementConnections VALUES (?,?)", ["alternate", "quota_guard"]);
    assert.equal(arm(newer).reason, "attempt_unavailable");
    f.setTime(Date.parse("2026-05-01T12:00:00Z"));
    const may = { ...f.prepare(1), tariffRevision: "t2" };
    assert.equal(f.repo.reserve(may).state, "reserved");
    f.setTime(Date.parse("2026-05-02T12:00:00Z"));
    assert.equal(arm(may).reason, "budget_window_changed");
  });

  test("barrier is atomic and single-use, including writes rolled back after updating the Registry", async t => {
    const f = await setup(t);
    const input = f.prepare(3);
    f.db.exec("CREATE TRIGGER fail_reserve BEFORE INSERT ON budgetCommitments BEGIN SELECT RAISE(ABORT,'fixture write failed'); END");
    assert.throws(() => f.repo.reserve(input), /fixture write failed/);
    assert.equal(f.db.get("SELECT COUNT(*) n FROM budgetDayOpenings").n, 0);
    assert.equal(f.db.get("SELECT COUNT(*) n FROM budgetPeriods").n, 0);
    f.db.exec("DROP TRIGGER fail_reserve");
    assert.equal(f.repo.reserve(input).state, "reserved");
    f.db.exec("CREATE TRIGGER fail_barrier BEFORE UPDATE ON budgetCommitments BEGIN SELECT RAISE(ABORT,'fixture barrier failed'); END");
    const request = { attemptId: input.attemptId, eventId: randomUUID() };
    assert.throws(() => f.repo.arm(request), /fixture barrier failed/);
    assert.equal(f.db.get("SELECT state FROM inferenceAttempts WHERE id=?", [input.attemptId]).state, "prepared");
    assert.equal(f.db.get("SELECT COUNT(*) n FROM inferenceAttemptEvents WHERE kind='dispatch'").n, 0);
    f.db.exec("DROP TRIGGER fail_barrier");
    assert.deepEqual(f.repo.arm(request), { barrierRecorded: true });
    assert.equal(f.repo.arm(request).barrierRecorded, false);
    assert.equal(f.db.get("SELECT COUNT(*) n FROM inferenceAttemptEvents WHERE kind='dispatch'").n, 1);
    f.db.exec("PRAGMA synchronous=NORMAL");
    assert.throws(() => f.repo.reserve(f.prepare(1)), { code: "quota_storage_unavailable" });
  });

  test("uncertainty survives timeout, late measured revisions settle once, and overruns block", async t => {
    const f = await setup(t);
    const input = f.prepare(6);
    const { attemptId } = input;
    f.repo.reserve(input);
    f.repo.arm({ attemptId, eventId: randomUUID() });
    f.usage(attemptId, 4, "partial");
    f.finish(attemptId);
    assert.equal(f.repo.settle({ attemptId }).state, "dispatch_possible");
    assert.equal(f.repo.inspect("shared").monthly.pending, "6000");
    const settle = (usageEventId, day = "2026-04-25") => f.repo.settle({
      attemptId, attribution: { day, usageEventId, evidenceId: randomUUID() },
    });
    const version = f.usage(attemptId, 11);
    assert.equal(settle(version, "2026-04-26").reason, "usage_or_attribution_unknown");
    assert.equal(f.repo.reserve(f.prepare(1)).reason, "unsettled_usage_evidence");
    assert.deepEqual(settle(version), { state: "measured", measured: "11000", providerReportedCharge: null, exceeded: true });
    assert.equal(f.repo.inspect("shared").monthly.pending, "0");
    assert.equal(f.repo.inspect("shared").monthly.spent, "11000");
    assert.equal(f.repo.reserve(f.prepare(1)).reason, "daily_limit_reached");
    const revised = f.usage(attemptId, 4);
    assert.equal(f.repo.inspect("shared").capacity, null);
    assert.equal(settle(revised).measured, "4000");
    assert.equal(f.repo.inspect("shared").capacity, "6000");
    assert.equal(settle(version).reason, "usage_or_attribution_unknown");
  });

  test("new returned-model evidence can invalidate a previously calculated valuation", async t => {
    const f = await setup(t);
    const { attemptId, ...input } = f.prepare(4);
    f.repo.reserve({ ...input, attemptId });
    f.repo.arm({ attemptId, eventId: randomUUID() });
    f.finish(attemptId);
    const usageEventId = f.usage(attemptId, 1);
    const attribution = { day: "2026-04-25", usageEventId, evidenceId: randomUUID() };
    assert.equal(f.repo.settle({ attemptId, attribution }).measured, "1000");
    f.registry.observeReturnedModel({ ...f.event(attemptId), returnedModel: "different-model" });
    assert.equal(f.repo.inspect("shared").capacity, null);
    assert.equal(f.repo.settle({ attemptId, attribution }).reason, "measured_cost_unknown");
  });

  test("settlement uses pinned prices and requires certified no-send or sufficient measured categories", async t => {
    const f = await setup(t);
    const noSend = f.prepare(3);
    f.repo.reserve(noSend);
    f.finish(noSend.attemptId, "not_sent", "cancelled");
    assert.equal(f.repo.settle({ attemptId: noSend.attemptId }).state, "released");
    assert.equal(f.repo.inspect("shared").monthly.pending, "0");
    const attempt = f.prepare(3);
    f.repo.reserve(attempt);
    f.repo.arm({ attemptId: attempt.attemptId, eventId: randomUUID() });
    f.finish(attempt.attemptId);
    f.repo.saveTariff({ ...tariff, revision: "t2", rates: { ...tariff.rates, input: "2", cacheWrite: "2" } });
    const usageEventId = f.usage(attempt.attemptId, 2);
    const settle = { attemptId: attempt.attemptId, attribution: { day: "2026-04-25", usageEventId, evidenceId: randomUUID() } };
    assert.equal(f.repo.settle(settle).measured, "2000");
    assert.equal(f.repo.settle(settle).measured, "2000");
    assert.throws(() => f.repo.settle({ ...settle, attribution: { ...settle.attribution, evidenceId: randomUUID() } }),
      { code: "identity_conflict" });
    f.repo.saveTariff({ ...tariff, revision: "t3", rates: { ...tariff.rates, cacheWrite: "4" } });
    const ambiguous = { ...f.prepare(1), tariffRevision: "t3" };
    f.repo.reserve(ambiguous);
    f.repo.arm({ attemptId: ambiguous.attemptId, eventId: randomUUID() });
    f.finish(ambiguous.attemptId);
    const ambiguousEvent = f.usage(ambiguous.attemptId, 1);
    assert.equal(f.repo.settle({ attemptId: ambiguous.attemptId, attribution: { day: "2026-04-25", usageEventId: ambiguousEvent,
      evidenceId: randomUUID() } }).reason, "measured_cost_unknown");
    assert.equal(f.repo.inspect("shared").monthly.pending, "1000");
  });
}
