import { createHmac, randomUUID } from "node:crypto";
import { parseJson } from "../db/helpers/jsonCol.js";
import { writeImmediate } from "../db/repos/reservationTransaction.js";
import { isDirectOpenAiConnection } from "../quota/openAiProtectedRequest.js";
import { delayAfterFailure } from "../quota/scheduler.js";
import { validId } from "../routing/smartRouterPreferences.js";

const LEASE_MS = 120_000;
const DEFAULT_MINUTES = 15;
const get = (db, scope, key) => JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [scope, key])?.value ?? "null");
const set = (db, scope, key, value) => db.run(`INSERT INTO kv(scope,key,value) VALUES (?,?,?)
  ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`, [scope, key, JSON.stringify(value)]);
export const lifecycleIssue = (code, details) => Object.assign(new Error(code), { code }, details);
const errors = new Set(["authorization", "configuration", "rate_limited", "partial_response", "http_error", "credential_changed"]);
const validInterval = value => Number.isSafeInteger(value) && value >= 1 && value <= 1440;

export function lifecycleCredential(db, id, proofKey, provider) {
  if (!validId(id) || !Buffer.isBuffer(proofKey) || proofKey.length < 32) return null;
  const row = db.get(`SELECT data FROM providerConnections
    WHERE id=? AND provider=? AND authType='apikey' AND isActive=1`, [id, provider]);
  const data = row && parseJson(row.data);
  if (!isDirectOpenAiConnection(data)) return null;
  const apiKey = data.apiKey;
  return { apiKey, identity: createHmac("sha256", proofKey)
    .update(JSON.stringify([provider + "-lifecycle", id, apiKey])).digest("hex") };
}

// Shared Collector scheduling, persistence, and credential-scoped history.
export function createResourceLifecycle(db, { provider, namespace, proofKey, now = Date.now, resolveTarget, observe }) {
  const CONFIG = namespace + "Config";
  const STATE = namespace + "State";
  const RUNS = namespace + "Runs";
  const GLOBAL = namespace + "Public";
  const connection = resolveTarget ?? (id => lifecycleCredential(db, id, proofKey, provider));
  const config = id => get(db, CONFIG, id);
  const state = (id, identity) => get(db, STATE, id + "/" + identity);
  const lease = () => get(db, GLOBAL, "lease");
  // Advisory metadata uses the Collector's normal SQLite durability.
  // Lease ownership requires a shared native WAL, even across processes.
  function write(callback) {
    if (!["better-sqlite3", "node:sqlite"].includes(db.driver) || db.get("PRAGMA journal_mode").journal_mode !== "wal") {
      throw lifecycleIssue("configuration");
    }
    return writeImmediate(db, callback);
  }

  function configure(id, enabled, intervalMinutes) {
    if (typeof enabled !== "boolean" || !validInterval(intervalMinutes)) return null;
    return write(() => {
      const target = connection(id);
      if (!target) return null;
      const old = config(id);
      const settings = { enabled, intervalMinutes, identity: target.identity, revision: randomUUID() };
      set(db, CONFIG, id, settings);
      if (old?.identity === target.identity && old.intervalMinutes !== intervalMinutes) {
        const previous = state(id, target.identity);
        if (previous?.nextAt && !previous.failures) set(db, STATE, id + "/" + target.identity, { ...previous, nextAt: now() });
      }
      return { enabled, intervalMinutes };
    });
  }

  function status(id) {
    const settings = config(id);
    const target = connection(id);
    if (!target) return null;
    const identity = target.identity;
    const previous = state(id, identity);
    const history = db.all(`SELECT value FROM kv WHERE scope=? AND key LIKE ? ORDER BY rowid DESC LIMIT 20`,
      [RUNS, id + "/" + identity + "/%"]).map(row => {
      const run = JSON.parse(row.value);
      return { ...run, changeCount: run.changes.length, changes: run.changes.slice(0, 50) };
    });
    const activeLease = lease();
    return { enabled: settings?.enabled ?? false, intervalMinutes: settings?.intervalMinutes ?? DEFAULT_MINUTES,
      credentialChanged: Boolean(settings && settings.identity !== identity),
      inProgress: activeLease?.id === id && activeLease?.identity === identity && activeLease.until > now(),
      nextAt: previous?.nextAt ?? null, lastAttempt: previous?.lastAttempt ?? null, lastSuccess: previous?.lastSuccess ?? null,
      history, previous };
  }

  function due(at) {
    if (!proofKey || lease()?.until > at || get(db, GLOBAL, "backoff")?.until > at) return null;
    let selected = null;
    for (const { key: id, value } of db.all("SELECT key,value FROM kv WHERE scope=? ORDER BY key", [CONFIG])) {
      const { enabled, identity } = JSON.parse(value);
      if (!enabled || connection(id)?.identity !== identity) continue;
      const nextAt = state(id, identity)?.nextAt ?? 0;
      if (nextAt <= at && (!selected || nextAt < selected.nextAt)) selected = { id, nextAt };
    }
    return selected?.id ?? null;
  }

  async function collect(id, { manual = false, signal, focusModel } = {}) {
    if (signal?.aborted || !proofKey) return { state: "unavailable" };
    const acquired = write(() => {
      const at = now();
      const target = connection(id);
      if (!target) return { state: "unavailable" };
      const settings = config(id);
      if (!manual && (!settings?.enabled || settings.identity !== target.identity)) return { state: "disabled" };
      if (lease()?.until > at) return { state: "busy" };
      if (get(db, GLOBAL, "backoff")?.until > at) return { state: "backoff" };
      const previous = state(id, target.identity);
      if (previous?.nextAt > at && (!manual || previous.failures)) return { state: "backoff" };
      const ticket = { id, identity: target.identity, token: randomUUID(), until: at + LEASE_MS };
      set(db, GLOBAL, "lease", ticket);
      return { target, previous, settings, ticket, at };
    });
    if (!acquired.ticket) return acquired;
    const { target, previous, settings, ticket, at } = acquired;
    const budget = AbortSignal.timeout(90_000);
    const operationSignal = signal ? AbortSignal.any([signal, budget]) : budget;
    const key = id + "/" + target.identity;
    let published;
    let error;
    let partial = false;
    try {
      ({ partial, ...published } = await observe({
        target, previous, manual, focusModel, signal: operationSignal,
        readShared: key => get(db, GLOBAL, key),
        writeShared: (key, value) => write(() => {
          if (lease()?.token === ticket.token) set(db, GLOBAL, key, value);
        }),
      }));
      operationSignal.throwIfAborted();
    } catch (caught) {
      error = caught;
    }

    return write(() => {
      const current = lease();
      if (current?.token !== ticket.token || current.until <= now()) return { state: "superseded" };
      db.run("DELETE FROM kv WHERE scope=? AND key='lease'", [GLOBAL]);
      if (signal?.aborted) return { state: "cancelled" };
      const currentSettings = config(id);
      const currentTarget = connection(id);
      if (currentTarget?.identity !== target.identity || currentTarget?.revision !== target.revision ||
          currentSettings?.revision !== settings?.revision) {
        return { state: "superseded" };
      }
      const finishedAt = now();
      const code = error ? (errors.has(error.code) ? error.code : "lookup_failed") : partial ? "partial_response" : "succeeded";
      const failures = error || partial ? Math.min((previous?.failures ?? 0) + 1, 16) : 0;
      const interval = (settings?.intervalMinutes ?? DEFAULT_MINUTES) * 60_000;
      const nextAt = finishedAt + (error ? delayAfterFailure(error, failures) : partial
        ? Math.max(interval, delayAfterFailure(null, failures)) : interval);
      if (code === "rate_limited") set(db, GLOBAL, "backoff", { until: nextAt });
      const attempt = { startedAt: at, finishedAt, code, nextAt, trigger: manual ? "manual" : "scheduled" };
      if (error || published.changes.length) set(db, RUNS, key + "/" + ticket.token, { ...attempt, changes: error ? [] : published.changes });
      const { changes, ...evidence } = !error ? published : {};
      set(db, STATE, key, { ...previous, ...evidence, lastSuccess: code === "succeeded" ? finishedAt : previous?.lastSuccess ?? null,
        lastAttempt: attempt, failures, nextAt });
      return { state: code };
    });
  }
  return { configure, status, due, collect };
}
