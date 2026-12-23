import { createResourceLifecycle } from "../quota/resourceLifecycle.js";
import { openRouterProvenance } from "../modelCatalog/openRouterCatalog.js";
import { createOpenRouterResourceClient } from "./client.js";
import { describeFreeDiscovery } from "./freeDiscovery.js";

export const OPENROUTER_LIFECYCLE_JOB = "openrouter:resource-lifecycle";
const BATCH = 8;
const errors = new Set(["authorization", "configuration", "rate_limited", "partial_response", "http_error", "credential_changed"]);
const indexed = rows => Object.fromEntries(rows.map(row => [row.id, row]));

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
  const lifecycle = createResourceLifecycle(db, { provider: "openrouter", namespace: "openRouterLifecycle", proofKey, now,
    async observe({ target, previous, focusModel, signal: operationSignal, readShared, writeShared }) {
      let partial = false;
      let publicCatalog = readShared("catalog");
      if (!publicCatalog || publicCatalog.validUntil <= now()) {
        const observedAt = now();
        const rows = await client.catalog(undefined, { signal: operationSignal, strict: true });
        publicCatalog = { rows, observedAt, validUntil: observedAt + 60_000 };
        writeShared("catalog", publicCatalog);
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
      return { partial, models, cursor: offset + page.length, removalCursor: removalOffset + removals.length,
        key: economics.key, credits: economics.credits, known, changes };
    },
  });

  function status(id, { model } = {}) {
    const snapshot = lifecycle.status(id);
    if (!snapshot) return null;
    const { previous, ...status } = snapshot;
    const modelRecord = model && previous?.models?.[model];
    const observation = modelRecord ? {
      model: modelRecord.listed === false ? null : modelRecord.model,
      publicListing: modelRecord.model,
      endpoints: modelRecord.removed || modelRecord.listed === false ? [] :
        (modelRecord.currentTags ?? []).map(tag => modelRecord.endpoints[tag].row),
      catalog: modelRecord.catalog,
      key: previous.key,
    } : null;
    return { ...status, key: previous?.key ?? null, credits: previous?.credits ?? null,
      models: Object.values(previous?.models ?? {}).filter(row => row.model.freeVariant && row.listed && !row.removed)
        .slice(0, 100).map(({ model }) => ({ id: model.id, provenance: model.provenance })),
      ...(model && { freeDiscovery: describeFreeDiscovery(model, observation, now()) }),
      dispatch: "not_authorized" };
  }

  return { ...lifecycle, status };
}
