import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBetterSqliteAdapter } from "../../src/lib/db/adapters/betterSqliteAdapter.js";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import { createSqlJsAdapter } from "../../src/lib/db/adapters/sqljsAdapter.js";
import { createAttemptRegistryRepository } from "../../src/lib/db/repos/attemptRegistryRepo.js";
import { createQuotaRepository } from "../../src/lib/db/repos/quotaRepo.js";
import { createQuotaEnforcementRepository } from "../../src/lib/db/repos/quotaEnforcementRepo.js";
import { MIGRATIONS } from "../../src/lib/db/migrations/index.js";
import { SCHEMA_VERSION, TABLES, buildCreateTableSql } from "../../src/lib/db/schema.js";
import { QUOTA_GUARD_RISK_VERSION } from "../../src/lib/quota/quotaGuard.js";

const START = Date.UTC(2026, 0, 3);
const DAY = 86_400_000;
const route = "chat_completions";

async function open(file, driver) {
  const db = driver === "node" ? await createNodeSqliteAdapter(file) : createBetterSqliteAdapter(file);
  db.exec("PRAGMA synchronous = FULL");
  return db;
}

function readGuardFixture(db) {
  const row = db.get("SELECT value FROM kv WHERE scope='fixture' AND key='guard_input'");
  return row && JSON.parse(row.value);
}

function setup(db, mode = "quota_only") {
  let clock = START + 1000;
  const now = () => clock;
  const quota = createQuotaRepository(db, { now });
  const registry = createAttemptRegistryRepository(db, { now, verifyInactiveInstance: async () => true });
  const enforcement = createQuotaEnforcementRepository(db, { now, mode, readGuardInputs: readGuardFixture });
  const epochId = randomUUID();
  const instanceId = randomUUID();
  registry.openEpoch({ id: epochId, instanceId, instrumentationVersion: "fixture", route,
    operation: "chat", transport: "http", barrierCertified: true, openedAt: clock });
  const defaultGroups = [{ id: "group", limit: 100, models: ["synthetic-model"] },
    { id: "other_group", limit: 100, models: ["other-model"] }];
  function organization(id, groups = defaultGroups, safetyMargin = 0.1) {
    quota.putOrganization({ id, provider: "openai", externalId: "ext_" + id, credentialRef: "ref:synthetic",
      config: { groups, safetyMargin } });
  }
  function connection(id, organizationId = "org", protect = true) {
    db.run(`INSERT INTO providerConnections(id, provider, authType, isActive, data, createdAt, updatedAt)
      VALUES(?, 'openai', 'apikey', 1, '{}', 'synthetic', 'synthetic')`, [id]);
    const record = quota.bindConnection({ organizationId, connectionId: id, apiKeyId: "api_" + id, validFrom: START });
    if (protect) enforcement.protectConnection(id);
    return { organizationId, apiKeyId: record.apiKeyId, validFrom: record.validFrom,
      credentialVersionId: randomUUID(), evidenceId: randomUUID() };
  }
  function evidence(overrides = {}) {
    const { organizationId = "org", groupId = "group", windowStart = START } = overrides;
    const input = { organizationId, groupId, windowStart, revision: 1, evidenceId: randomUUID(),
      policyRevision: enforcement.getPolicyRevision({ organizationId, groupId }), validUntil: windowStart + DAY,
      status: "verified_bound", baseline: "10", untrackedUpperBound: "5", ...overrides };
    enforcement.publishEvidence(input);
    return input;
  }
  function submission({ connectionId = "c1", binding, tokens = "10", model = "synthetic-model", previous,
    purpose = "primary", eligibility = "allowed", windowStart = START } = {}) {
    const attemptId = randomUUID();
    const requestId = previous?.requestId ?? randomUUID();
    const receivedAt = previous?.receivedAt ?? now();
    registry.prepare({ attempt: { id: attemptId, epochId, provider: "openai", connectionId,
      previousAttemptId: previous?.input.attemptId, purpose },
    request: { id: requestId, route, requestedModel: previous?.requestedModel ?? model, receivedAt },
    eventId: randomUUID(), occurredAt: now(), knownAt: now() });
    return { requestId, receivedAt, requestedModel: previous?.requestedModel ?? model, input: { attemptId, model, eligibility, binding,
      [mode === "quota_guard" ? "estimate" : "bound"]: tokens === null ? null : { tokens, windowStart, evidenceId: randomUUID() } } };
  }
  function event(s) {
    const { attemptId } = s.input;
    const version = db.get("SELECT version FROM inferenceAttempts WHERE id = ?", [attemptId]).version;
    return { attemptId, eventId: randomUUID(), expectedVersion: version, occurredAt: now(), knownAt: now() };
  }
  function arm(s) {
    return enforcement.arm({ attemptId: s.input.attemptId, credentialVersionId: s.input.binding.credentialVersionId, eventId: randomUUID() });
  }
  function usage(s, inputTokens, outputTokens, completeness = "complete") {
    const e = event(s);
    registry.recordUsage({ ...e, usage: { quality: "measured", source: "provider", completeness,
      inputTokens, outputTokens, cachedInputTokens: inputTokens, reasoningTokens: outputTokens } });
    return { windowStart: s.input.bound.windowStart, usageEventId: e.eventId, evidenceId: randomUUID() };
  }
  function finish(s, state = "closed") {
    if (state === "closed") registry.acknowledge({ ...event(s), source: "transport", providerAccepted: "unknown", httpStatus: 200 });
    registry.finish({ ...event(s), state, outcome: state === "closed" ? "completed" : state === "not_sent" ? "cancelled" : "timeout" });
  }
  organization("org");
  const binding = connection("c1");
  return { quota, registry, enforcement, organization, connection, evidence, submission, arm, usage, finish, binding, instanceId,
    settle: (s, attribution) => enforcement.settle({ attemptId: s.input.attemptId, attribution }),
    now, advance: to => { clock = to; }, db };
}

async function database(t, driver = "better") {
  const dir = mkdtempSync(join(tmpdir(), "quota-enforcement-"));
  const file = join(dir, "db.sqlite");
  const db = await open(file, driver);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  return { db, file };
}

async function fixture(t, driver, mode) {
  const { db, file } = await database(t, driver);
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  return { ...setup(db, mode), file };
}

async function contend(file, inputs, mode = "quota_only") {
  const workers = inputs.map((input, index) => fork(new URL(import.meta.url), [
    JSON.stringify({ file, input, mode: input.protectMode ?? mode, driver: index % 2 === 0 ? "better" : "node" }),
  ], { execArgv: [] }));
  let ready = 0;
  return Promise.all(workers.map(worker => new Promise((resolve, reject) => {
    let result;
    worker.on("message", message => {
      if (message === "ready") {
        if (++ready === workers.length) for (const child of workers) child.send("go");
      } else result = message;
    });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code !== 0 || !result) reject(new Error("Worker exit " + code));
      else resolve(result);
    });
  }))).finally(() => { for (const worker of workers) if (worker.exitCode === null) worker.kill(); });
}

if (process.send) {
  const { file, input, driver, mode } = JSON.parse(process.argv[2]);
  const db = await open(file, driver);
  const timer = setTimeout(() => { throw new Error("Concurrency fixture timed out"); }, 10_000);
  process.once("message", () => {
    clearTimeout(timer);
    const repository = createQuotaEnforcementRepository(db, { now: () => START + 1000, mode,
      readGuardInputs: readGuardFixture });
    if (input.protectConnectionId) {
      try {
        repository.protectConnection(input.protectConnectionId);
        process.send({ protected: true });
      } catch (error) {
        process.send({ protected: false, reason: error.code });
      }
      db.close();
      process.disconnect();
      return;
    }
    const decision = repository.reserve(input);
    if (mode === "quota_guard") {
      let calls = 0;
      const simulatedSend = () => { calls++; };
      if (decision.state === "reserved") {
        const permit = repository.arm({ attemptId: input.attemptId, eventId: randomUUID(),
          credentialVersionId: input.binding.credentialVersionId });
        if (permit.dispatch) simulatedSend();
      }
      process.send({ ...decision, calls });
    } else process.send(decision);
    db.close();
    process.disconnect();
  });
  process.send("ready");
} else {
  test("concurrent policy activations cannot protect the same raw credential under multiple IDs", async t => {
    const { db, file } = await fixture(t);
    db.run("DELETE FROM quotaEnforcementConnections");
    for (const id of ["c1", "c2"]) {
      db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
        VALUES (?, 'openai', 'apikey', 1, ?, 'synthetic', 'synthetic')
        ON CONFLICT(id) DO UPDATE SET data=excluded.data`, [id, JSON.stringify({ apiKey: "fixture-duplicated-key" })]);
    }
    const outcomes = await contend(file, [{ protectConnectionId: "c1" }, { protectConnectionId: "c2" }]);
    assert.deepEqual(outcomes, Array.from({ length: 2 }, () => ({ protected: false, reason: "QUOTA_CREDENTIAL_CONFLICT" })));
    assert.equal(db.get("SELECT count(*) AS count FROM quotaEnforcementConnections").count, 0);
  });

  test("concurrent modalities with different credentials cannot protect the same organization", async t => {
    const { db, file, connection } = await fixture(t);
    db.run("DELETE FROM quotaEnforcementConnections");
    connection("c2", "org", false);
    const outcomes = await contend(file, [{ protectConnectionId: "c1", protectMode: "quota_only" },
      { protectConnectionId: "c2", protectMode: "quota_guard" }]);
    assert.equal(outcomes.filter(outcome => outcome.protected).length, 1);
    assert.equal(outcomes.find(outcome => !outcome.protected).reason, "modality_conflict");
    assert.equal(db.get("SELECT count(*) AS count FROM quotaEnforcementConnections").count, 1);
  });

  test("migration 004 adds its three tables atomically to schema 003 without altering prior rows", async t => {
    const { db } = await database(t);
    for (const [name, table] of Object.entries(TABLES)) {
      if (!name.startsWith("budget") && !name.startsWith("quotaEnforcement") && name !== "quotaGuardPolicies") {
        db.exec(buildCreateTableSql(name, table));
      }
    }
    db.run("INSERT INTO _meta VALUES ('schemaVersion','3')");
    db.run("INSERT INTO apiKeys(id,key,createdAt) VALUES ('synthetic','synthetic-key','synthetic')");
    const migration = MIGRATIONS[3];
    assert.equal(migration.version, 4);
    assert.throws(() => db.transaction(() => {
      migration.up(db);
      db.run("UPDATE _meta SET value='4' WHERE key='schemaVersion'");
      throw new Error("injected");
    }), /injected/);
    assert.equal(db.get("SELECT name FROM sqlite_master WHERE name='quotaEnforcementDecisions'"), undefined);
    assert.equal(db.get("SELECT value FROM _meta WHERE key='schemaVersion'").value, "3");
    db.transaction(() => { migration.up(db); db.run("UPDATE _meta SET value='4' WHERE key='schemaVersion'"); });
    migration.up(db);
    assert.equal(db.get("SELECT key FROM apiKeys WHERE id='synthetic'").key, "synthetic-key");
    assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
    assert.equal(db.get("SELECT count(*) AS count FROM quotaEnforcementDecisions").count, 0);
  });

  test("the application migrator backs up schema 003 and stamps pending migrations only after commit", async t => {
    const dir = mkdtempSync(join(tmpdir(), "quota-enforcement-migrator-"));
    const previousDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dir;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier.startsWith("@/")) specifier = new URL("../../src/" + specifier.slice(2), import.meta.url).href;
        return next(specifier, context);
      },
    });
    const { DATA_FILE, BACKUPS_DIR, ensureDirs } = await import("../../src/lib/db/paths.js");
    const { runMigrationOnce } = await import("../../src/lib/db/migrate.js");
    hooks.deregister();
    ensureDirs();
    const db = await open(DATA_FILE, "better");
    t.after(() => {
      db.close();
      if (previousDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previousDir;
      rmSync(dir, { recursive: true });
    });
    for (const [name, table] of Object.entries(TABLES)) {
      if (!name.startsWith("budget") && !name.startsWith("quotaEnforcement") && name !== "quotaGuardPolicies") {
        db.exec(buildCreateTableSql(name, table));
      }
    }
    db.exec("INSERT INTO _meta VALUES ('schemaVersion','3'), ('backupSchemaVersion','4')");
    db.exec("INSERT INTO usageDaily(dateKey,data) VALUES ('2026-01-01','{\"requests\":1}')");
    db.run("INSERT INTO apiKeys(id,key,createdAt) VALUES (?,?,?)", ["fixture-upgrade", "fixture-local-key", "fixture"]);
    const preUpgrade = db.all("SELECT * FROM apiKeys");
    const failing = { ...db, exec(sql) {
      if (sql.includes("idx_qe_commitments")) throw new Error("synthetic DDL failure");
      return db.exec(sql);
    } };
    await assert.rejects(runMigrationOnce(failing), /synthetic DDL failure/);
    assert.equal(db.get("SELECT name FROM sqlite_master WHERE name='quotaEnforcementDecisions'"), undefined);
    assert.equal(db.get("SELECT value FROM _meta WHERE key='schemaVersion'").value, "3");
    await runMigrationOnce(db);
    assert.equal(db.get("SELECT value FROM _meta WHERE key='schemaVersion'").value, String(MIGRATIONS.at(-1).version));
    assert.equal(db.get("SELECT value FROM _meta WHERE key='backupSchemaVersion'").value, String(SCHEMA_VERSION));
    assert.equal(db.get("SELECT data FROM usageDaily").data, '{"requests":1}');
    assert.deepEqual(db.all("SELECT * FROM apiKeys"), preUpgrade);
    assert.equal(db.get("PRAGMA integrity_check").integrity_check, "ok");
    assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
    const backup = readdirSync(BACKUPS_DIR).find(name => name.startsWith(`schema-4-to-${SCHEMA_VERSION}`));
    assert.ok(backup);
    const restored = await open(join(BACKUPS_DIR, backup, "data.sqlite"), "better");
    try {
      assert.equal(restored.get("SELECT value FROM _meta WHERE key='schemaVersion'").value, "3");
      assert.equal(restored.get("SELECT name FROM sqlite_master WHERE name='quotaEnforcementEvidence'"), undefined);
      assert.equal(restored.get("SELECT data FROM usageDaily").data, '{"requests":1}');
    } finally {
      restored.close();
    }
  });

  test("Observation gives no permit and unknown, stale, unclassified, unbound and ineligible attempts deny", async t => {
    const f = await fixture(t);
    const attempt = overrides => f.submission({ binding: f.binding, ...overrides });
    const reason = options => f.enforcement.reserve(attempt(options).input).reason;
    const open = f.connection("observation", "org", false);
    const observed = attempt({ connectionId: "observation", binding: open });
    assert.deepEqual(f.enforcement.reserve(observed.input), { state: "observation" });
    assert.equal(f.arm(observed).dispatch, false);
    assert.equal(reason({}), "insufficient_evidence");
    assert.equal(reason({ binding: null }), "unverified_binding");
    assert.equal(reason({ model: "unclassified" }), "unclassified_scope");
    assert.equal(reason({ eligibility: "unknown" }), "ineligible_connection");
    assert.equal(reason({ tokens: null }), "unbounded_submission");
    assert.equal(reason({ purpose: "probe" }), "unsupported_attempt");
    f.evidence({ validUntil: f.now() + 1 });
    f.advance(f.now() + 1);
    assert.equal(reason({}), "insufficient_evidence");
  });

  test("capacity is exact across connections, isolated by group and organization, replay-safe", async t => {
    const f = await fixture(t);
    f.evidence();
    f.evidence({ groupId: "other_group" });
    f.organization("org2");
    const otherOrganization = f.connection("c3", "org2");
    f.evidence({ organizationId: "org2" });
    const secondConnection = f.connection("c2");
    const a = f.submission({ binding: f.binding, tokens: "75" });
    assert.equal(f.enforcement.reserve(a.input).state, "reserved");
    assert.equal(f.enforcement.reserve(a.input).replay, true);
    assert.throws(() => f.enforcement.reserve({ ...a.input, model: "different" }), /identity_conflict/);
    const b = f.submission({ connectionId: "c2", binding: secondConnection, tokens: "1" });
    assert.equal(f.enforcement.reserve(b.input).reason, "quota_exhausted");
    assert.equal(f.enforcement.reserve(b.input).replay, true);
    const otherGroup = f.submission({ binding: f.binding, model: "other-model", tokens: "75" });
    const otherOrg = f.submission({ connectionId: "c3", binding: otherOrganization, tokens: "75" });
    assert.equal(f.enforcement.reserve(otherGroup.input).state, "reserved");
    assert.equal(f.enforcement.reserve(otherOrg.input).state, "reserved");
    assert.deepEqual(f.arm(a), { dispatch: true, dispatchBefore: START + DAY });
    assert.equal(f.arm(a).dispatch, false);
  });

  test("concurrent SQLite connections (both native drivers) cannot oversubscribe across keys", { timeout: 20_000 }, async t => {
    const f = await fixture(t);
    f.evidence();
    const b = f.connection("c2");
    const inputs = Array.from({ length: 8 }, (_, index) => f.submission(index % 2 === 0 ?
      { binding: f.binding, tokens: "25" } : { connectionId: "c2", binding: b, tokens: "25" }).input);
    const results = await contend(f.file, inputs);
    assert.equal(results.filter(result => result.state === "reserved").length, 3);
    assert.equal(results.filter(result => result.reason === "quota_exhausted").length, 5);
    assert.equal(f.db.get("SELECT count(*) AS count FROM quotaEnforcementDecisions WHERE state='reserved'").count, 3);
  });

  test("Guard processes sharing two credentials cannot exceed the same estimated budget", { timeout: 20_000 }, async t => {
    const f = await fixture(t, "better", "quota_guard");
    const resource = { organizationId: "org", groupId: "group" };
    const revision = f.enforcement.setGuardPolicy({ ...resource, source: "local_only", localCap: "75",
      zeroAdditionalChargesRequired: false, maxCollectionAgeMs: 0, maxObservationTailMs: 0, maxReportingLagMs: 0 });
    f.enforcement.acceptGuardRisk({ ...resource, revision, version: QUOTA_GUARD_RISK_VERSION,
      accepted: true, externalUnknownAccepted: true });
    f.db.run("INSERT INTO kv(scope,key,value) VALUES ('fixture','guard_input',?)", [JSON.stringify({
      revision: randomUUID(), windowStart: START, validUntil: START + DAY,
      localCoverage: { status: "complete", knownAt: f.now() },
    })]);
    const connection = f.connection("c2");
    const inputs = Array.from({ length: 8 }, (_, index) => f.submission(index % 2 === 0 ?
      { binding: f.binding, tokens: "20" } : { connectionId: "c2", binding: connection, tokens: "20" }).input);
    const results = await contend(f.file, inputs, "quota_guard");
    assert.equal(results.filter(result => result.state === "reserved").length, 3);
    assert.equal(results.filter(result => result.reason === "quota_exhausted").length, 5);
    assert.equal(results.reduce((total, result) => total + result.calls, 0), 3);
    assert.equal(f.db.get("SELECT count(*) AS count FROM quotaEnforcementDecisions WHERE state='dispatch_possible' AND mode='quota_guard'").count, 3);
    assert.equal(f.db.get("SELECT count(*) AS count FROM inferenceAttemptEvents WHERE kind='dispatch'").count, 3);
  });

  test("005 upgrades a 004 ledger with an existing strict decision and rolls back on copy failure", async t => {
    const f = await fixture(t);
    f.evidence();
    const a = f.submission({ binding: f.binding });
    f.enforcement.reserve(a.input);
    const decision = "quotaEnforcementDecisions";
    const connection = "quotaEnforcementConnections";
    const oldColumns = Object.keys(TABLES[decision].columns).filter(key =>
      !["mode", "guardPolicyRevision", "guardEvidenceRevision"].includes(key));
    const list = oldColumns.join(",");
    const before = f.db.get(`SELECT ${list} FROM ${decision}`);
    f.db.transaction(() => {
      f.db.exec("DROP TABLE quotaGuardPolicies");
      f.db.exec(`ALTER TABLE ${connection} DROP COLUMN mode`);
      f.db.exec(`ALTER TABLE ${decision} RENAME TO mock_new_ledger`);
      const def = TABLES[decision];
      f.db.exec(buildCreateTableSql(decision, {
        columns: Object.fromEntries(oldColumns.map(key => [key, def.columns[key]])),
        constraints: [def.constraints[0],
          "CHECK (state = 'denied' OR (organizationId IS NOT NULL AND groupId IS NOT NULL AND unit IS NOT NULL AND windowStart IS NOT NULL AND policyDigest IS NOT NULL AND evidenceId IS NOT NULL))",
          def.constraints[3]],
      }));
      f.db.exec(`INSERT INTO ${decision}(${list}) SELECT ${list} FROM mock_new_ledger`);
      f.db.exec("DROP TABLE mock_new_ledger");
      f.db.exec(TABLES[decision].indexes[0]);
    });
    const migration = MIGRATIONS.find(entry => entry.version === 5);
    const failOnCopy = { ...f.db, exec(sql) {
      if (/^INSERT INTO quotaEnforcementDecisions \(/.test(sql)) throw new Error("synthetic copy failure");
      return f.db.exec(sql);
    } };
    assert.throws(() => f.db.transaction(() => migration.up(failOnCopy)), /synthetic copy failure/);
    assert.equal(f.db.all(`PRAGMA table_info(${decision})`).some(column => column.name === "mode"), false);
    assert.deepEqual(f.db.get(`SELECT ${list} FROM ${decision}`), before);
    f.db.transaction(() => migration.up(f.db));
    f.db.transaction(() => migration.up(f.db));
    assert.deepEqual(f.db.get(`SELECT ${list} FROM ${decision}`), before);
    assert.deepEqual(f.db.get(`SELECT mode,guardPolicyRevision,guardEvidenceRevision FROM ${decision}`),
      { mode: "quota_only", guardPolicyRevision: null, guardEvidenceRevision: null });
    assert.deepEqual(f.db.all("PRAGMA foreign_key_check"), []);
    assert.equal(f.arm(a).dispatch, true);
  });

  test("revisions invalidate pending dispatch without dropping commitments, falling back, or authorizing replay", async t => {
    const f = await fixture(t);
    const old = f.evidence();
    f.enforcement.publishEvidence(old);
    const a = f.submission({ binding: f.binding, tokens: "60" });
    assert.equal(f.enforcement.reserve(a.input).state, "reserved");
    f.evidence({ revision: 2, baseline: "11" });
    assert.equal(f.arm(a).reason, "evidence_changed");
    assert.throws(() => f.enforcement.publishEvidence(old), /stale_revision/);
    f.evidence({ revision: 3, status: "unknown", baseline: null, untrackedUpperBound: null });
    assert.equal(f.enforcement.reserve(f.submission({ binding: f.binding }).input).reason, "insufficient_evidence");
    f.finish(a, "not_sent");
    assert.deepEqual(f.settle(a), { state: "released" });
    assert.deepEqual(f.settle(a), { state: "released" });
    assert.equal(f.arm(a).dispatch, false);
  });

  for (const [amount, expected, nextReason] of [["20", "20", null], ["30", "30", null], ["31", "31", "bound_exceeded"]]) {
    test("settlement accounts once for measured " + amount + " against reserve 30", async t => {
      const f = await fixture(t);
      f.evidence();
      const a = f.submission({ binding: f.binding, tokens: "30" });
      assert.equal(f.enforcement.reserve(a.input).state, "reserved");
      assert.equal(f.arm(a).dispatch, true);
      f.finish(a);
      const proof = f.usage(a, amount, "0");
      assert.equal(f.settle(a).reason, "usage_or_attribution_unknown");
      assert.deepEqual(f.settle(a, proof), { state: "measured", measured: expected, exceeded: Number(amount) > 30 });
      const b = f.submission({ binding: f.binding, tokens: String(75 - Number(amount)) });
      assert.equal(f.enforcement.reserve(b.input).reason, nextReason);
      if (nextReason === null) {
        const c = f.submission({ binding: f.binding, tokens: "1" });
        assert.equal(f.enforcement.reserve(c.input).reason, "quota_exhausted");
      }
    });
  }

  test("partial, timeout and retry/fallback keep exposure; late proof settles; revised usage blocks pending settlement", async t => {
    const f = await fixture(t);
    f.evidence();
    const b = f.connection("c2");
    const a = f.submission({ binding: f.binding, tokens: "50" });
    f.enforcement.reserve(a.input);
    assert.equal(f.arm(a).dispatch, true);
    f.usage(a, "5", null, "partial");
    f.finish(a, "uncertain");
    assert.equal(f.settle(a).state, "dispatch_possible");
    const retry = f.submission({ binding: f.binding, purpose: "retry", previous: a, tokens: "25" });
    const fallback = f.submission({ connectionId: "c2", binding: b, purpose: "fallback", previous: retry, tokens: "1" });
    assert.equal(f.enforcement.reserve(retry.input).state, "reserved");
    assert.equal(f.enforcement.reserve(fallback.input).reason, "quota_exhausted");
    const proof = f.usage(a, "4", "1");
    assert.equal(f.settle(a, proof).measured, "5");
    const revised = f.usage(a, "4", "6");
    assert.equal(f.enforcement.reserve(f.submission({ binding: f.binding }).input).reason, "usage_revision_pending");
    assert.equal(f.settle(a, revised).measured, "10");
    assert.equal(f.enforcement.reserve(f.submission({ binding: f.binding, tokens: "40" }).input).state, "reserved");
  });

  test("known partial usage above the bound blocks new permits immediately", async t => {
    const f = await fixture(t);
    f.evidence();
    const a = f.submission({ binding: f.binding, tokens: "10" });
    f.enforcement.reserve(a.input);
    f.arm(a);
    f.usage(a, "11", null, "partial");
    assert.equal(f.enforcement.reserve(f.submission({ binding: f.binding }).input).reason, "bound_exceeded");
  });

  test("an authoritative correction downward frees only the difference without dropping the ledger", async t => {
    const f = await fixture(t);
    f.evidence({ baseline: "20" });
    const a = f.submission({ binding: f.binding, tokens: "65" });
    assert.equal(f.enforcement.reserve(a.input).state, "reserved");
    f.evidence({ revision: 2, baseline: "10" });
    const b = f.submission({ binding: f.binding, tokens: "10" });
    assert.equal(f.enforcement.reserve(b.input).state, "reserved");
    const c = f.submission({ binding: f.binding, tokens: "1" });
    assert.equal(f.enforcement.reserve(c.input).reason, "quota_exhausted");
  });

  test("restart and UTC rollover do not discard reservations; recovery only releases certified no-send", async t => {
    const f = await fixture(t, "node");
    f.evidence();
    const before = f.submission({ binding: f.binding });
    const after = f.submission({ binding: f.binding });
    f.enforcement.reserve(before.input);
    f.enforcement.reserve(after.input);
    f.arm(after);
    const reopened = await open(f.file, "better");
    t.after(() => reopened.close());
    assert.equal(createQuotaEnforcementRepository(reopened, { now: f.now }).reserve(after.input).state, "dispatch_possible");
    f.advance(START + DAY + 1);
    const today = () => f.submission({ binding: f.binding, windowStart: START + DAY });
    assert.equal(f.arm(before).reason, "unbounded_submission");
    assert.equal(f.enforcement.reserve(today().input).reason, "insufficient_evidence");
    f.evidence({ windowStart: START + DAY });
    assert.equal(f.enforcement.reserve(today().input).reason, "prior_window_unresolved");
    await f.registry.recoverOpen({ instanceId: f.instanceId, evidenceId: randomUUID(), evidenceKind: "confirmed_exit",
      occurredAt: f.now(), knownAt: f.now() });
    assert.equal(f.settle(before).state, "released");
    assert.equal(f.settle(after).state, "dispatch_possible");
    assert.equal(f.db.get("SELECT state FROM inferenceAttempts WHERE id=?", [after.input.attemptId]).state, "uncertain");
    const proof = f.usage(after, "2", "1");
    assert.equal(f.settle(after, { ...proof, windowStart: START + DAY }).reason, "usage_or_attribution_unknown");
    assert.equal(f.settle(after, proof).measured, "3");
  });

  test("storage errors roll back decisions and dispatch event together; weak durability cannot grant", async t => {
    const f = await fixture(t);
    f.evidence();
    const a = f.submission({ binding: f.binding });
    f.db.exec(`CREATE TRIGGER quota_deny_insert BEFORE INSERT ON quotaEnforcementDecisions BEGIN SELECT raise(ABORT,'injected'); END`);
    assert.throws(() => f.enforcement.reserve(a.input), /injected/);
    assert.equal(f.db.get("SELECT count(*) AS count FROM quotaEnforcementDecisions").count, 0);
    f.db.exec("DROP TRIGGER quota_deny_insert");
    f.enforcement.reserve(a.input);
    f.db.exec(`CREATE TRIGGER quota_deny_update BEFORE UPDATE ON quotaEnforcementDecisions BEGIN SELECT raise(ABORT,'injected'); END`);
    assert.throws(() => f.arm(a), /injected/);
    assert.equal(f.db.get("SELECT count(*) AS count FROM inferenceAttemptEvents WHERE kind='dispatch'").count, 0);
    assert.equal(f.db.get("SELECT state FROM inferenceAttempts WHERE id=?", [a.input.attemptId]).state, "prepared");
    f.db.exec("DROP TRIGGER quota_deny_update");
    assert.equal(f.arm(a).dispatch, true);
    f.db.exec("PRAGMA synchronous=NORMAL");
    assert.throws(() => f.enforcement.reserve(f.submission({ binding: f.binding }).input), /quota_storage_unavailable/);
    const wasm = await createSqlJsAdapter(f.file + ".wasm");
    t.after(() => wasm.close());
    assert.throws(() => createQuotaEnforcementRepository(wasm).protectConnection("c1"), /quota_storage_unavailable/);
  });

  test("credential rotations and policy changes invalidate prior permits", async t => {
    const f = await fixture(t);
    f.evidence();
    const a = f.submission({ binding: f.binding });
    f.enforcement.reserve(a.input);
    assert.equal(f.enforcement.arm({ attemptId: a.input.attemptId, eventId: randomUUID(),
      credentialVersionId: randomUUID() }).reason, "credential_changed");
    f.advance(f.now() + 1);
    f.quota.bindConnection({ organizationId: "org", connectionId: "c1", apiKeyId: "rotated_key", validFrom: f.now() });
    assert.equal(f.arm(a).reason, "unverified_binding");
    const binding = { ...f.binding, apiKeyId: "rotated_key", validFrom: f.now(), credentialVersionId: randomUUID() };
    const b = f.submission({ binding });
    f.enforcement.reserve(b.input);
    f.organization("org", undefined, 0.2);
    assert.equal(f.arm(b).reason, "insufficient_evidence");
    f.evidence({ revision: 2 });
    assert.equal(f.enforcement.reserve(f.submission({ binding }).input).reason, "policy_changed");
  });

  test("a scheduled binding rotation caps the one-shot dispatch deadline", async t => {
    const f = await fixture(t);
    f.evidence();
    const end = f.now() + 1_000;
    f.quota.bindConnection({ organizationId: "org", connectionId: "c1", apiKeyId: "next_key", validFrom: end });
    const a = f.submission({ binding: f.binding });
    const b = f.submission({ binding: f.binding });
    assert.equal(f.enforcement.reserve(a.input).state, "reserved");
    assert.equal(f.enforcement.reserve(b.input).state, "reserved");
    assert.deepEqual(f.arm(a), { dispatch: true, dispatchBefore: end });
    f.advance(end);
    assert.equal(f.arm(b).reason, "unverified_binding");
  });

  test("returning to a previous day cannot authorize against a ledger with newer commitments", async t => {
    const f = await fixture(t);
    f.evidence();
    const previousDay = f.submission({ binding: f.binding });
    const notArmed = f.submission({ binding: f.binding });
    assert.equal(f.enforcement.reserve(notArmed.input).state, "reserved");
    f.finish(notArmed, "not_sent");
    f.settle(notArmed);
    f.advance(START + DAY + 1000);
    f.evidence({ windowStart: START + DAY });
    const today = f.submission({ binding: f.binding, windowStart: START + DAY });
    assert.equal(f.enforcement.reserve(today.input).state, "reserved");
    f.advance(START + 2000);
    assert.equal(f.enforcement.reserve(previousDay.input).reason, "clock_regressed");
  });
}
