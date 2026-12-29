import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBetterSqliteAdapter } from "../../src/lib/db/adapters/betterSqliteAdapter.js";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import { buildCreateTableSql, TABLES, SCHEMA_VERSION } from "../../src/lib/db/schema.js";
import m007 from "../../src/lib/db/migrations/007-budget-provider-rejection.js";
import { createAttemptRegistryRepository } from "../../src/lib/db/repos/attemptRegistryRepo.js";
import { createBudgetReservationRepository } from "../../src/lib/db/repos/budgetReservationRepo.js";

// Upgrade path from 0.1.0-preview.5: migration 006, SCHEMA_VERSION 7.
const PREVIEW_MIGRATION = "6";
const PREVIEW_SCHEMA = "7";

const previewCommitments = {
  ...TABLES.budgetCommitments,
  columns: { ...TABLES.budgetCommitments.columns,
    state: "TEXT NOT NULL CHECK (state IN ('reserved', 'dispatch_possible', 'measured', 'released'))" },
  constraints: TABLES.budgetCommitments.constraints.map(constraint =>
    constraint.replace("('dispatch_possible', 'measured', 'provider_rejected')", "('dispatch_possible', 'measured')")),
  indexes: ["CREATE INDEX IF NOT EXISTS idx_budget_commitments_period ON budgetCommitments(scopeId, period, day) WHERE state <> 'released'"],
};

const scopeId = "fixture-scope";
const model = "fixture-model";
const clock = Date.UTC(2026, 0, 15, 12);
const now = () => clock;
let temp, db;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "budget-rejection-migration-"));
  vi.stubEnv("DATA_DIR", temp);
  vi.resetModules();
});

afterEach(() => {
  db?.close();
  db = null;
  vi.unstubAllEnvs();
  fs.rmSync(temp, { recursive: true, force: true });
});

// One commitment in every state that preview.5 can persist.
function seedLedger(adapter) {
  const registry = createAttemptRegistryRepository(adapter, { now });
  const budget = createBudgetReservationRepository(adapter, { now });
  const epochId = randomUUID();
  budget.savePolicy({ scopeId, revision: "p1", currency: "USD", mode: "fixed_daily", monthlyLimit: "10000000",
    dailyLimit: "1000000", timeZone: "UTC", eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6], zeroAdditionalChargesRequired: false });
  budget.saveTariff({ scopeId, provider: "openai", model, revision: "t1", currency: "USD", priceKind: "standard",
    rates: { input: "1", output: "1", cachedInput: "1", cacheWrite: "1", reasoning: "1" } });
  registry.openEpoch({ id: epochId, instanceId: randomUUID(), instrumentationVersion: "fixture-v1",
    route: "chat_completions", operation: "chat", transport: "http", barrierCertified: true, openedAt: clock });

  for (const state of ["reserved", "released", "dispatch_possible", "measured"]) {
    const attemptId = randomUUID();
    let { version } = registry.prepare({
      request: { id: randomUUID(), route: "chat_completions", requestedModel: "openai/" + model, receivedAt: clock },
      attempt: { id: attemptId, epochId, provider: "openai", connectionId: randomUUID(), purpose: "primary" },
      eventId: randomUUID(), occurredAt: clock, knownAt: clock });
    const event = () => ({ attemptId, expectedVersion: version, eventId: randomUUID(), occurredAt: clock, knownAt: clock });
    expect(budget.reserve({ attemptId, scopeId, model, tariffRevision: "t1",
      usage: { input: "10", output: "5", cachedInput: "0", cacheWrite: "0", reasoning: "0" } }).state).toBe("reserved");
    if (state === "released") {
      registry.finish({ ...event(), state: "not_sent", outcome: "cancelled", noSendEvidence: "before_transport_invocation" });
      expect(budget.settle({ attemptId }).state).toBe("released");
    }
    if (state === "dispatch_possible" || state === "measured") {
      expect(budget.arm({ attemptId, eventId: randomUUID() }).barrierRecorded).toBe(true);
      version = adapter.get("SELECT version FROM inferenceAttempts WHERE id=?", [attemptId]).version;
    }
    if (state === "measured") {
      version = registry.acknowledge({ ...event(), httpStatus: 200, providerAccepted: "unknown", source: "transport" }).version;
      const usageEvent = event();
      version = registry.recordUsage({ ...usageEvent, usage: { quality: "measured", source: "provider",
        completeness: "complete", inputTokens: "8", outputTokens: "3", cachedInputTokens: "0", reasoningTokens: "0" } }).version;
      registry.finish({ ...event(), state: "closed", outcome: "completed" });
      expect(budget.settle({ attemptId, attribution: { day: "2026-01-15", usageEventId: usageEvent.eventId,
        evidenceId: randomUUID() } }).state).toBe("measured");
    }
  }
}

const tableNames = adapter => adapter.all(
  "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'requestDetails' ORDER BY name",
).map(row => row.name);
// _meta carries the version stamps that the upgrade is expected to change.
const contents = adapter => Object.fromEntries(tableNames(adapter).filter(name => name !== "_meta")
  .map(name => [name, adapter.all(`SELECT * FROM ${name} ORDER BY rowid`)]));
const meta = (adapter, key) => adapter.get("SELECT value FROM _meta WHERE key=?", [key]).value;
const ledgerSql = adapter => adapter.get("SELECT sql FROM sqlite_master WHERE name='budgetCommitments'").sql;

function expectSound(adapter) {
  expect(adapter.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  expect(adapter.all("PRAGMA foreign_key_check")).toEqual([]);
}

describe.each([
  ["better-sqlite3", createBetterSqliteAdapter],
  ["node:sqlite", createNodeSqliteAdapter],
])("Budget provider rejection migration on %s", (_, createAdapter) => {
  async function previewDatabase() {
    const { DATA_FILE, BACKUPS_DIR, ensureDirs } = await import("@/lib/db/paths.js");
    ensureDirs();
    db = await createAdapter(DATA_FILE);
    db.exec("PRAGMA synchronous = FULL"); // Required by the monetary ledger writer.
    db.transaction(() => {
      for (const [name, def] of Object.entries(TABLES)) {
        const table = name === "budgetCommitments" ? previewCommitments : def;
        db.exec(buildCreateTableSql(name, table));
        for (const index of table.indexes ?? []) db.exec(index);
      }
      db.exec(`INSERT INTO _meta(key,value) VALUES
        ('schemaVersion','${PREVIEW_MIGRATION}'), ('backupSchemaVersion','${PREVIEW_SCHEMA}')`);
    });
    seedLedger(db);
    return { backups: BACKUPS_DIR };
  }

  it("preserves every record, keeps integrity and leaves a restorable backup", async () => {
    const { backups } = await previewDatabase();
    const before = contents(db);
    expect(before.budgetCommitments.map(row => row.state)).toEqual(["reserved", "released", "dispatch_possible", "measured"]);
    expect(() => db.run("UPDATE budgetCommitments SET state='provider_rejected' WHERE state='dispatch_possible'"))
      .toThrow(/CHECK/i);

    const { runMigrationOnce } = await import("@/lib/db/migrate.js");
    await runMigrationOnce(db);
    expect(meta(db, "schemaVersion")).toBe("7");
    expect(meta(db, "backupSchemaVersion")).toBe(String(SCHEMA_VERSION));
    expect(contents(db)).toEqual(before);
    expectSound(db);
    expect(ledgerSql(db)).toContain("'provider_rejected'");
    expect(db.get("SELECT sql FROM sqlite_master WHERE name='idx_budget_commitments_period'").sql)
      .toContain("'provider_rejected'");

    const [backup, ...others] = fs.readdirSync(backups).filter(name => name.startsWith(`schema-${PREVIEW_SCHEMA}-to-${SCHEMA_VERSION}`));
    expect(others).toEqual([]);
    const restoredFile = path.join(temp, "restored.sqlite");
    fs.copyFileSync(path.join(backups, backup, "data.sqlite"), restoredFile);
    const restored = await createAdapter(restoredFile);
    try {
      expectSound(restored);
      expect(contents(restored)).toEqual(before);
      expect(meta(restored, "schemaVersion")).toBe(PREVIEW_MIGRATION);
      expect(ledgerSql(restored)).not.toContain("provider_rejected");
    } finally {
      restored.close();
    }
  });

  it("enforces the new state rules on the rebuilt table", async () => {
    await previewDatabase();
    const { runMigrationOnce } = await import("@/lib/db/migrate.js");
    await runMigrationOnce(db);
    db.run("UPDATE budgetCommitments SET state='provider_rejected' WHERE state='dispatch_possible'");
    expect(() => db.run("UPDATE budgetCommitments SET state='provider_rejected' WHERE state='reserved'")).toThrow(/CHECK/i);
    expect(() => db.run("UPDATE budgetCommitments SET attemptId='missing' WHERE state='reserved'")).toThrow(/FOREIGN KEY/i);
    expectSound(db);
  });

  it("rolls the table rebuild back when the migration fails midway", async () => {
    await previewDatabase();
    const before = contents(db);
    const sql = ledgerSql(db);
    const failing = { ...db, get: db.get.bind(db), exec: statement => {
      if (statement.startsWith("DROP TABLE")) throw new Error("fixture interruption");
      return db.exec(statement);
    } };
    expect(() => db.transaction(() => m007.up(failing))).toThrow("fixture interruption");
    expect(contents(db)).toEqual(before);
    expect(ledgerSql(db)).toBe(sql);
    expectSound(db);
  });
});
