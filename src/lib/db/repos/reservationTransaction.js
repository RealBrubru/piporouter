import { requireValue } from "./attemptRegistryState.js";

export function assertQuotaEnforcementStorage(db) {
  requireValue(["better-sqlite3", "node:sqlite"].includes(db.driver) &&
    db.get("PRAGMA synchronous").synchronous >= 2 &&
    db.get("PRAGMA journal_mode").journal_mode === "wal" &&
    db.get("PRAGMA foreign_keys").foreign_keys === 1, "quota_storage_unavailable");
}

export function writeReservation(db, callback) {
  assertQuotaEnforcementStorage(db);
  return writeImmediate(db, callback);
}

const immediateWriters = new WeakSet();

export function writeImmediate(db, callback) {
  if (immediateWriters.has(db)) return db.transaction(callback);
  db.exec("BEGIN IMMEDIATE");
  immediateWriters.add(db);
  try {
    const result = callback();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.raw.inTransaction ?? db.raw.isTransaction ?? true) db.exec("ROLLBACK");
    throw error;
  } finally {
    immediateWriters.delete(db);
  }
}
