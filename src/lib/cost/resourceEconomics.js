import { resolveReviewedModel } from "open-sse/providers/modelCatalog.js";
import { openAiStandardTariff } from "./openAiTariff.js";
import { parseJson } from "../db/helpers/jsonCol.js";
import { createQuotaRepository } from "../db/repos/quotaRepo.js";
import { readOpenAiGuardBinding } from "../quota/openAiGuardBinding.js";
import { isDirectOpenAiConnection } from "../quota/openAiProtectedRequest.js";

const DAY = 86_400_000;
const MODEL = /^openai\/(?!sk-|gh[pousr]_|github_pat_)[a-z0-9][a-z0-9_.:-]{0,100}$/;
const count = value => Number.isSafeInteger(value) && value >= 0;
const unknown = reason => ({ status: "unknown", reason });
const modelIdentity = id => resolveReviewedModel("openai", id)?.model ?? id;

function empty(reason) {
  return {
    access: unknown(reason),
    consumption: {
      quota: unknown(reason), incentives: unknown(reason), promotionalCredits: unknown("provider_credit_balance_unavailable"),
      purchasedCredits: unknown("provider_credit_balance_unavailable"), billable: unknown("billable_usage_unattributed"),
    },
    exposure: unknown("additional_charge_exclusion_unproven"),
    valuation: {
      reference: unknown(reason), estimate: unknown("applicable_request_estimate_unavailable"),
      calculated: unknown("applicable_historical_tariff_unavailable"), reported: unknown("reported_charge_unattributed"),
    },
  };
}

function freshBucket(snapshot, start, at, maxAge) {
  const buckets = snapshot?.observations?.filter(bucket => bucket.start * 1000 === start) ?? [];
  if (buckets.length !== 1 || buckets[0].omitted) return { reason: "provider_observation_unavailable" };
  const bucket = buckets[0];
  const expires = bucket.collectedAt + maxAge;
  if (!count(bucket.collectedAt) || !count(expires) || bucket.collectedAt > at) return { reason: "provider_observation_unavailable" };
  if (snapshot.status !== "valid" || expires <= at) return { reason: "provider_observation_stale" };
  const end = Math.min(bucket.end, bucket.observedWindow.end) * 1000;
  const observedStart = Math.max(bucket.start, bucket.observedWindow.start) * 1000;
  if (!count(end) || !count(observedStart) || end <= observedStart || end > bucket.collectedAt || !Array.isArray(bucket.rows)) {
    return { reason: "provider_observation_unavailable" };
  }
  return { bucket, window: { start: observedStart, end }, validUntil: Math.min(expires, start + DAY) };
}

function readIncentives(db, organization, repo, binding, { model, requestedModel, configuredModel, connectionId, at, updatedAt, start, query }) {
  const observed = freshBucket(repo.readSnapshot(organization.id, { ...query, source: "usage" }, { history: true }),
    start, at, organization.config.usageStaleAfterMs);
  if (observed.reason) return { incentive: unknown(observed.reason) };
  const proof = readOpenAiGuardBinding(db, { connectionId, model: configuredModel, at, requireIssuance: true });
  if (!binding.projectId || proof.status !== "confirmed" || proof.binding.organizationId !== binding.organizationId ||
      proof.binding.apiKeyId !== binding.apiKeyId || proof.binding.validFrom !== binding.validFrom ||
      observed.window.start < Math.max(updatedAt, binding.validFrom)) {
    return { incentive: unknown("credential_scope_unverified") };
  }

  let included = null, outside = false;
  const seen = new Set();
  for (const row of observed.bucket.rows) {
    if (!row || row.project_id !== binding.projectId || row.api_key_id !== binding.apiKeyId ||
        modelIdentity(row.model) !== model || (requestedModel !== model && row.model !== requestedModel)) continue;
    const dimension = JSON.stringify([row.model, row.service_tier]);
    if (seen.has(dimension) || !count(row.input_tokens) || !count(row.output_tokens) ||
        (row.service_tier === "incentivized-tier") !== (row.incentive === "incentivized")) {
      return { incentive: unknown("conflicting_provider_observations") };
    }
    seen.add(dimension);
    const amount = BigInt(row.input_tokens) + BigInt(row.output_tokens);
    if (row.incentive === "incentivized") included = (included ?? 0n) + amount;
    else if (row.incentive === "other" && typeof row.service_tier === "string" && row.service_tier && amount > 0n) outside = true;
  }
  const observation = { source: "collector_usage", scope: "credential_model", window: observed.window,
    observedAt: observed.bucket.collectedAt, validUntil: Math.min(observed.validUntil, proof.validUntil ?? Infinity, binding.validTo ?? Infinity) };
  return {
    incentive: included === null ? unknown("matching_incentive_unobserved")
      : { status: "observed", ...observation, unit: "tokens", amount: String(included) },
    outsideIncentive: outside ? observation : null,
  };
}

/** Server-owned, read-only economic facts. The optional request estimate is diagnostic. */
export function readOpenAiResourceEconomics(db, { connectionId, model, path, at, estimatedAmountNanoUsd } = {}) {
  if (path !== "direct" || typeof connectionId !== "string" || typeof model !== "string" || !MODEL.test(model) ||
      !count(at) || at >= Number.MAX_SAFE_INTEGER - DAY) return empty("unsupported_economic_context");
  const readDb = db.readTransaction ? { ...db, transaction: db.readTransaction } : db;
  return readDb.transaction(() => {
    const row = readDb.get("SELECT provider, authType, updatedAt, data FROM providerConnections WHERE id=?", [connectionId]);
    if (row?.provider !== "openai" || row.authType !== "apikey" || !isDirectOpenAiConnection(parseJson(row.data))) {
      return empty("unsupported_economic_context");
    }
    const view = empty("quota_binding_unavailable");
    view.evaluatedAt = at;
    view.access = { status: "configured", kind: "api_key", plan: "unknown", source: "connection_configuration", scope: "connection" };
    const bareModel = model.slice("openai/".length);
    const canonical = modelIdentity(bareModel);
    const tariff = openAiStandardTariff(bareModel);
    view.valuation.reference = tariff ? { status: "known", scope: "provider_model", source: tariff.source,
      basis: tariff.basis, priceKind: tariff.priceKind, revision: tariff.revision, currency: tariff.currency,
      unit: "per_million_tokens", rates: tariff.rates, ...(tariff.verifiedOn ? { verifiedOn: tariff.verifiedOn } : {}) }
      : unknown("reference_tariff_unavailable");
    if (typeof estimatedAmountNanoUsd === "string" && /^(0|[1-9]\d{0,29})$/.test(estimatedAmountNanoUsd)) {
      view.valuation.estimate = { status: "estimated", source: "local_budget", scope: "connection_model",
        basis: "estimated", currency: "USD", amountNanoUsd: estimatedAmountNanoUsd, evaluatedAt: at };
      if (estimatedAmountNanoUsd !== "0") view.exposure = { status: "possible", reason: "positive_request_estimate",
        source: "local_budget", scope: "connection_model", evaluatedAt: at };
    }

    const bindings = readDb.all("SELECT organizationId,apiKeyId,projectId,validFrom,validTo FROM quotaConnectionBindings " +
      "WHERE connectionId=? AND validFrom<=? AND (validTo IS NULL OR validTo>?) LIMIT 2", [connectionId, at, at]);
    const binding = bindings[0];
    if (!binding) return view;
    const updatedAt = Date.parse(row.updatedAt);
    const repo = createQuotaRepository(readDb, { now: () => at });
    const org = repo.getOrganization(binding.organizationId);
    if (bindings.length !== 1 || org?.provider !== "openai" || !count(updatedAt) || updatedAt > at || updatedAt > binding.validFrom) {
      view.consumption.quota = view.consumption.incentives = unknown("quota_binding_incompatible");
      return view;
    }
    const start = Math.floor(at / DAY) * DAY;
    const query = { start: start / 1000, end: (start + DAY) / 1000 };
    const costs = freshBucket(repo.readSnapshot(org.id, { ...query, source: "costs" }, { history: true }),
      start, at, org.config.costsStaleAfterMs);
    if (costs.bucket?.rows.some(row => row?.amount?.value != null)) {
      view.valuation.reported = { ...unknown("organization_charge_unattributed"), source: "collector_costs",
        scope: "organization", window: costs.window, observedAt: costs.bucket.collectedAt, validUntil: costs.validUntil };
    }
    const groups = org.config.groups.filter(group => group.models.some(id => modelIdentity(id) === canonical));
    if (groups.length !== 1) {
      view.consumption.quota = view.consumption.incentives = unknown(groups.length ? "quota_group_conflict" : "quota_group_unclassified");
      return view;
    }
    const group = groups[0];
    view.consumption.quota = { status: "configured", source: "quota_group_configuration", scope: "organization_group",
      unit: group.unit === "tokens" ? "tokens" : "other", nominalLimit: String(group.limit),
      validFrom: binding.validFrom, validUntil: binding.validTo };
    if (group.unit !== "tokens" || org.config.timeZone !== "UTC" || org.config.renewalTime !== "00:00") {
      view.consumption.incentives = unknown("unsupported_quota_window");
      return view;
    }
    view.consumption.quota.window = { start, end: start + DAY };
    const configuredModel = group.models.includes(bareModel) ? bareModel : canonical;
    const usage = readIncentives(readDb, org, repo, binding, { model: canonical, requestedModel: bareModel, configuredModel,
      connectionId, updatedAt, start, query, at });
    view.consumption.incentives = usage.incentive;
    if (usage.outsideIncentive) view.exposure = { ...usage.outsideIncentive, status: "possible", reason: "other_provider_tier_observed" };
    return view;
  });
}
