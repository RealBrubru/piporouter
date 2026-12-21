import { createHmac, randomUUID } from "node:crypto";
import { writeImmediate } from "../db/repos/reservationTransaction.js";
import { exactOpenRouterModel, openRouterProvenance } from "../modelCatalog/openRouterCatalog.js";
import { isDirectOpenAiConnection } from "../quota/openAiProtectedRequest.js";
import { delayAfterFailure } from "../quota/scheduler.js";
import { validId } from "../routing/smartRouterPreferences.js";
import { createOpenRouterResourceClient } from "./client.js";
import { describeFreeDiscovery } from "./freeDiscovery.js";

export const OPENROUTER_LIFECYCLE_JOB = "openrouter:resource-lifecycle";
const CONFIG = "openRouterLifecycleConfig";
const STATE = "openRouterLifecycleState";
const RUNS = "openRouterLifecycleRuns";
const GLOBAL = "openRouterLifecyclePublic";
const BATCH = 8;
const LEASE_MS = 120_000;
const DEFAULT_MINUTES = 15;
const get = (db, scope, key) => JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [scope, key])?.value ?? "null");
const set = (db, scope, key, value) => db.run(`INSERT INTO kv(scope,key,value) VALUES (?,?,?)
  ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`, [scope, key, JSON.stringify(value)]);
const indexed = rows => Object.fromEntries(rows.map(row => [row.id, row]));
const issue = code => Object.assign(new Error(code), { code });
const errors = new Set(["authorization", "configuration", "rate_limited", "partial_response", "http_error", "credential_changed"]);
const validInterval = value => Number.isSafeInteger(value) && value >= 1 && value <= 1440;

function connection(db, id, proofKey) {
  if (!validId(id) || !Buffer.isBuffer(proofKey) || proofKey.length < 32) return null;
  const row = db.get(`SELECT data FROM providerConnections
    WHERE id=? AND provider='openrouter' AND authType='apikey' AND isActive=1`, [id]);
  const data = row && JSON.parse(row.data);
  if (!isDirectOpenAiConnection(data)) return null;
  const apiKey = data.apiKey;
  return { apiKey, identity: createHmac("sha256", proofKey)
    .update(JSON.stringify(["openrouter-lifecycle", id, apiKey])).digest("hex") };
}

function recordChanges(changes, kind, subject, before, after, evidence) {
  if (before == null || after == null || before === after) return;
  changes.push({ kind, ...subject, before, after, evidence });
}

function observePrice(changes, subject, previous = {}, current, evidence) {
  if (current?.prompt == null || current?.completion == null) return previous;
  const updated = { ...previous };
  for (const [component, value] of Object.entries(current)) {
    if (value == null) continue;
    recordChanges(changes, "price_changed", { ...subject, component }, previous[component], value, evidence);
    updated[component] = value;
  }
  const charge = price => price.prompt == null || price.completion == null ? null
    : Object.values(price).some(value => value !== "0") ? "paid" : "zero";
  // An omitted previously priced component does not prove a transition to zero.
  if (Object.keys(previous).every(key => current[key] != null)) {
    recordChanges(changes, "price_class_changed", subject, charge(previous), charge(updated), evidence);
  }
  return updated;
}

function modelObservation(changes, model, previous) {
  const subject = { model: model.id };
  if (!previous?.model || previous.removed) {
    changes.push({ kind: "model_added", ...subject, evidence: model.provenance });
    if (model.freeVariant) changes.push({ kind: "free_variant_added", ...subject, evidence: model.provenance });
  }
  const expiration = model.expirationDate ?? previous?.expiration ?? null;
  if (model.expirationDate && model.expirationDate !== previous?.expiration) {
    changes.push({ kind: "expiration_announced", ...subject, after: expiration, evidence: model.provenance });
  }
  const datePassed = Boolean(model.expirationDate && Date.parse(model.expirationDate + "T00:00:00Z") + 86_400_000 <= model.provenance.observedAt);
  if (datePassed && previous?.expiredDate !== model.expirationDate) {
    changes.push({ kind: "expiration_date_passed", ...subject, after: expiration, evidence: model.provenance });
  }
  return { ...previous, model, expiration, ...(datePassed && { expiredDate: model.expirationDate }), removed: null,
    knownPrice: observePrice(changes, subject, previous?.knownPrice, model.pricing, model.provenance) };
}

function mergeEndpoints(changes, model, previous = {}, observed) {
  const endpoints = { ...previous };
  for (const row of observed) {
    const old = endpoints[row.tag];
    const subject = { model, endpoint: row.tag };
    if (!old) changes.push({ kind: "endpoint_added", ...subject, evidence: row.provenance });
    recordChanges(changes, "endpoint_status_changed", subject, old?.knownStatus, row.status, row.provenance);
    recordChanges(changes, "endpoint_output_limit_changed", subject, old?.knownOutput, row.maxOutput, row.provenance);
    endpoints[row.tag] = { row, knownStatus: row.status ?? old?.knownStatus, knownOutput: row.maxOutput ?? old?.knownOutput,
      knownPrice: observePrice(changes, subject, old?.knownPrice, row.pricing, row.provenance) };
  }
  return { endpoints, currentTags: observed.map(row => row.tag) };
}

export function createOpenRouterLifecycle(db, { proofKey, now = Date.now, client = createOpenRouterResourceClient({ now }) } = {}) {
  const config = id => get(db, CONFIG, id);
  const state = (id, identity) => get(db, STATE, id + "/" + identity);
  const lease = () => get(db, GLOBAL, "lease");
  // Advisory metadata uses the Collector's normal SQLite durability.
  // Lease ownership requires a shared native WAL, even across processes.
  function write(callback) {
    if (!["better-sqlite3", "node:sqlite"].includes(db.driver) || db.get("PRAGMA journal_mode").journal_mode !== "wal") {
      throw issue("configuration");
    }
    return writeImmediate(db, callback);
  }

  function configure(id, enabled, intervalMinutes) {
    if (typeof enabled !== "boolean" || !validInterval(intervalMinutes)) return null;
    return write(() => {
      const target = connection(db, id, proofKey);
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

  function status(id, { model } = {}) {
    const settings = config(id);
    const target = connection(db, id, proofKey);
    if (!target) return null;
    const identity = target.identity;
    const previous = state(id, identity);
    const history = db.all(`SELECT value FROM kv WHERE scope=? AND key LIKE ? ORDER BY rowid DESC LIMIT 20`,
      [RUNS, id + "/" + identity + "/%"]).map(row => {
      const run = JSON.parse(row.value);
      return { ...run, changeCount: run.changes.length, changes: run.changes.slice(0, 50) };
    });
    const modelRecord = model && previous?.models?.[model];
    const observation = modelRecord ? {
      model: modelRecord.listed === false ? null : modelRecord.model,
      publicListing: modelRecord.model,
      endpoints: modelRecord.removed || modelRecord.listed === false ? [] :
        (modelRecord.currentTags ?? []).map(tag => modelRecord.endpoints[tag].row),
      catalog: modelRecord.catalog,
      key: previous.key,
    } : null;
    const activeLease = lease();
    return { enabled: settings?.enabled ?? false, intervalMinutes: settings?.intervalMinutes ?? DEFAULT_MINUTES,
      credentialChanged: Boolean(settings && settings.identity !== identity),
      inProgress: activeLease?.id === id && activeLease?.identity === identity && activeLease.until > now(),
      nextAt: previous?.nextAt ?? null, lastAttempt: previous?.lastAttempt ?? null, lastSuccess: previous?.lastSuccess ?? null,
      key: previous?.key ?? null, credits: previous?.credits ?? null, history,
      models: Object.values(previous?.models ?? {}).filter(row => row.model.freeVariant && row.listed && !row.removed)
        .slice(0, 100).map(({ model }) => ({ id: model.id, provenance: model.provenance })),
      ...(model && { freeDiscovery: describeFreeDiscovery(model, observation, now()) }),
      dispatch: "not_authorized" };
  }

  function due(at) {
    if (!proofKey || lease()?.until > at || get(db, GLOBAL, "backoff")?.until > at) return null;
    let selected = null;
    for (const { key: id, value } of db.all("SELECT key,value FROM kv WHERE scope=? ORDER BY key", [CONFIG])) {
      const { enabled, identity } = JSON.parse(value);
      if (!enabled || connection(db, id, proofKey)?.identity !== identity) continue;
      const nextAt = state(id, identity)?.nextAt ?? 0;
      if (nextAt <= at && (!selected || nextAt < selected.nextAt)) selected = { id, nextAt };
    }
    return selected?.id ?? null;
  }

  async function collect(id, { manual = false, signal, focusModel } = {}) {
    if (signal?.aborted || !proofKey) return { state: "unavailable" };
    const acquired = write(() => {
      const at = now();
      const target = connection(db, id, proofKey);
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
      let publicCatalog = get(db, GLOBAL, "catalog");
      if (!publicCatalog || publicCatalog.validUntil <= now()) {
        const observedAt = now();
        const rows = await client.catalog(undefined, { signal: operationSignal, strict: true });
        publicCatalog = { rows, observedAt, validUntil: observedAt + 60_000 };
        write(() => {
          if (lease()?.token === ticket.token) set(db, GLOBAL, "catalog", publicCatalog);
        });
      }
      const catalog = await client.catalog(target.apiKey, { signal: operationSignal, strict: true });
      const economics = await client.account(target.apiKey, operationSignal);
      const publicModels = indexed(publicCatalog.rows);
      const visible = indexed(catalog.filter(row => row.exactSelection && row.textOnly));
      const models = { ...previous?.models };
      const changes = [];
      const stamp = catalog[0].provenance;
      for (const model of Object.values(visible)) {
        models[model.id] = { ...modelObservation(changes, model, models[model.id]), listed: true, catalog: stamp };
      }
      const missing = Object.keys(models).filter(model => !visible[model] && !publicModels[model] && !models[model].removed).sort();
      const dueModels = Object.keys(visible).sort();
      const offset = (previous?.cursor ?? 0) % Math.max(1, dueModels.length);
      const page = [...dueModels.slice(offset), ...dueModels.slice(0, offset)].slice(0, BATCH);
      const removalOffset = (previous?.removalCursor ?? 0) % Math.max(1, missing.length);
      const removals = [...missing.slice(removalOffset), ...missing.slice(0, removalOffset)].slice(0, BATCH);
      for (const model of removals) {
        if (await client.modelMissing(model, operationSignal)) {
          const evidence = openRouterProvenance("/api/v1/model/{author}/{slug}", now(), "catalog_reference");
          models[model] = { ...models[model], removed: evidence };
          changes.push({ kind: "model_removed", model, evidence });
        }
      }
      for (const model of Object.keys(models).filter(id => !visible[id])) {
        const old = models[model];
        if (old.listed && publicModels[model]) changes.push({ kind: "credential_listing_changed", model, before: true, after: false, evidence: stamp });
        models[model] = { ...old, listed: false, catalog: { ...stamp, removed: Boolean(old.removed) } };
      }
      for (const model of new Set([...page, ...(visible[focusModel] ? [focusModel] : [])])) {
        try {
          const rows = await client.endpoints(model, target.apiKey, operationSignal);
          Object.assign(models[model], mergeEndpoints(changes, model, models[model].endpoints, rows));
        } catch (failure) {
          if (failure.code === "rate_limited" || failure.code === "authorization" || operationSignal.aborted) throw failure;
          partial = true;
          changes.push({ kind: "endpoint_collection_failed", model, after: errors.has(failure.code) ? failure.code : "lookup_failed",
            evidence: openRouterProvenance("/api/v1/models/{author}/{slug}/endpoints", now(), model) });
        }
      }
      const known = { ...previous?.known };
      for (const [scope, record, fields] of [["key", economics.key, ["limit", "remaining", "reset"]], ["credits", economics.credits, ["total", "remaining"]]]) {
        for (const field of fields) {
          if (record?.[field] == null) continue;
          const fieldKey = scope + "." + field;
          recordChanges(changes, scope === "key" ? "key_limit_changed" : "account_credits_changed", { component: fieldKey },
            known[fieldKey], record[field], record.evidence);
          known[fieldKey] = record[field];
        }
      }
      published = { models, cursor: offset + page.length, removalCursor: removalOffset + removals.length,
        key: economics.key, credits: economics.credits, known, changes };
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
      if (connection(db, id, proofKey)?.identity !== target.identity || currentSettings?.revision !== settings?.revision) {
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
