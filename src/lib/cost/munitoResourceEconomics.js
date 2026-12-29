import { MUNITO_CHAT_MODELS, MUNITO_FREE_CONTEXT_TOKENS, MUNITO_REVIEWED_AT, munitoModel, munitoReferencePrice } from "../modelCatalog/munitoCatalog.js";

const DAY = 86_400_000;
export const MUNITO_EVIDENCE_TTL_MS = 3_600_000;

// The API documents usage_tier without listing its values. Read only the unambiguous ones.
export function munitoTier(value) {
  const normalized = String(value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  return normalized === "free" ? "free" : /^tier[1-4]$/.test(normalized) ? "paid" : "unknown";
}

function tierFact(declaration, account, observedAt, at) {
  const declared = declaration.declaredTier && declaration.validUntil > at ? declaration.declaredTier : null;
  const observed = account ? munitoTier(account.organization.usageTier) : "unknown";
  if (observed === "unknown") {
    return { value: declared ?? "unknown", source: declared ? "administrator" : null, reportedValue: account?.organization.usageTier ?? null, observedAt: null };
  }
  const conflict = Boolean(declared) && declared !== observed;
  return { value: conflict ? "unknown" : observed, source: conflict ? "conflict" : "admin_api",
    reportedValue: account.organization.usageTier, observedAt };
}

function allowance(model, tier, at) {
  const resetsAt = at - at % DAY + DAY;
  if (model.lifecycle === "alias") return { dailyTokens: null, reason: "alias_counter_unverified", resetsAt };
  if (model.freeDailyTokens === null) return { dailyTokens: null, reason: "paid_tier_only", resetsAt: null };
  return { dailyTokens: model.freeDailyTokens, source: "published_terms", resetsAt, countsCachedInput: true,
    applies: tier.value === "free" ? "yes" : tier.value === "paid" ? "no" : "unknown" };
}

// Regional suffixes and announced aliases may be reported under their own ID.
// Count them against the serving model: overcounting only lowers the estimate.
function reportedTokens(model, usage, at) {
  return usage.models.reduce((total, row) => {
    const base = row.id.split("@")[0];
    return base === model.id || munitoModel(base, at)?.servedBy === model.id ? total + row.totalTokens : total;
  }, 0);
}

function capacity(model, tier, usage, nominal, at) {
  const unknown = reason => ({ state: "unknown", remainingTokens: null, reason });
  if (tier.value !== "free" || tier.source !== "admin_api") return unknown("free_tier_not_observed");
  if (nominal.dailyTokens === null) return unknown(nominal.reason);
  if (!usage || usage.dayStart !== at - at % DAY) return unknown("no_usage_for_current_utc_day");
  const used = reportedTokens(model, usage, at);
  // Derived from reported usage. Concurrent and later requests are not included.
  return { state: "estimate", remainingTokens: Math.max(0, nominal.dailyTokens - used), usedTokens: used,
    through: usage.through, guaranteed: false };
}

/** Separate published allowance, observed capacity and possible charge. Never authorizes dispatch. */
export function readMunitoResourceEconomics(declaration, evidence, observedAt, at) {
  const fresh = Number.isSafeInteger(observedAt) && at >= observedAt && at - observedAt < MUNITO_EVIDENCE_TTL_MS;
  const account = fresh ? evidence?.account ?? null : null;
  const listed = fresh ? evidence?.models ?? null : null;
  const tier = tierFact(declaration, account, observedAt, at);
  // A declaration alone never establishes that requests are free of charge.
  const charge = tier.value === "paid" ? { state: "possible", reason: "paid_usage_tier" }
    : tier.value === "free" && tier.source === "admin_api"
      ? { state: "not_expected_while_free", reason: "adding_credits_or_auto_top_up_changes_the_tier" }
      : { state: "unknown", reason: "usage_tier_not_observed" };
  const ids = [...new Set([...MUNITO_CHAT_MODELS, ...(listed ?? [])])];
  return {
    provider: "munito", evaluatedAt: at, termsReviewedAt: MUNITO_REVIEWED_AT, dispatch: "not_authorized",
    evidence: { observedAt: observedAt ?? null, fresh, organizationLink: declaration.adminRef ? "administrator_declared" : null },
    tier, charge, providerSpend: account?.spend ?? null,
    models: ids.map(id => {
      const model = munitoModel(id, at);
      if (!model) return { id, listed: true, reviewed: false, charge: { state: "unknown", reason: "unreviewed_model" },
        nominalAllowance: null, knownCapacity: { state: "unknown", remainingTokens: null, reason: "unreviewed_model" }, referencePrice: null };
      const nominalAllowance = allowance(model, tier, at);
      return {
        id, reviewed: true, listed: listed ? listed.includes(id) : null, lifecycle: model.lifecycle,
        servedBy: model.servedBy, aliasFrom: model.aliasFrom, replacement: model.replacement,
        context: { publishedTokens: model.contextTokens, effectiveTokens: tier.value === "paid" ? model.contextTokens
          : tier.value === "free" ? Math.min(model.contextTokens, MUNITO_FREE_CONTEXT_TOKENS) : null },
        paidTierOnly: model.freeDailyTokens === null,
        nominalAllowance, publishedFreeRates: model.freeRates,
        knownCapacity: capacity(model, tier, account?.usage, nominalAllowance, at),
        availability: tier.value === "free" ? "spare_capacity_only" : "unknown",
        referencePrice: munitoReferencePrice(id, declaration.region, at),
      };
    }),
  };
}
