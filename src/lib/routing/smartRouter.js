import { exactOpenRouterModel } from "../modelCatalog/openRouterCatalog.js";

import { isAnthropicModel } from "../modelCatalog/anthropicCatalog.js";
import { isGeminiModel } from "../modelCatalog/geminiCatalog.js";

const STRATEGIES = new Set(["priority_order", "quota_first", "lowest_estimated_cost"]);
const MODES = new Set(["observation", "quota_only", "quota_guard", "budget_manager"]);
const AVAILABILITY = new Set(["available", "unavailable", "stale", "unknown"]);
const AVAILABILITY_SOURCES = new Set(["direct_response", "connection_status", "provider_catalog"]);
const UNKNOWN_AVAILABILITY_REASONS = {
  read_failed: "availability_read_failed",
  incompatible: "availability_evidence_incompatible",
  conflicting: "availability_evidence_conflict",
};
const PATHS = new Set(["ready_for_revalidation", "simulated_only", "unsupported"]);
const COST_BASES = new Set(["theoretical", "estimated", "measured_at_rate", "reported"]);
const CAPACITY = new Set(["fits", "exhausted", "unknown"]);
const QUALITY = new Set(["verified_bound", "estimated", "unknown"]);
const SOURCES = new Set(["verified_quota", "reconciled_quota", "local_cap", "local_budget"]);
const CONNECTION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MODEL_ID = /^openai\/(?!sk-|gh[pousr]_|github_pat_)[a-z0-9][a-z0-9_.:-]{0,159}$/i;
const NANO_USD = /^(?:0|[1-9]\d{0,29})$/;

const member = (set, value) => set.has(value) ? value : "unknown";
const time = value => Number.isSafeInteger(value) && value >= 0;
const id = value => typeof value === "string" && CONNECTION_ID.test(value);
const model = value => typeof value === "string" && ((value.startsWith("openai/") && MODEL_ID.test(value)) ||
  (value.startsWith("openrouter/") && exactOpenRouterModel(value.slice(11))) ||
  (value.startsWith("gemini/") && isGeminiModel(value.slice(7))) ||
  (value.startsWith("anthropic/") && isAnthropicModel(value.slice(10))));
const costUnits = value => typeof value === "string" && NANO_USD.test(value);
const validAt = (fact, at) => time(fact?.observedAt) && time(fact?.validUntil) && fact.observedAt <= at && at < fact.validUntil;
const matches = (fact, candidate) => fact?.connectionId === candidate.connectionId && fact.model === candidate.model;

/** The same availability gate is used at planning and at the protected barrier. */
export function assessSmartRouterAvailability(observation, allowColdStart, at, allowStaleResume = false) {
  let availability = member(AVAILABILITY, observation?.status);
  if (availability === "available" && !validAt(observation, at)) availability = "stale";
  const noObservation = availability === "unknown" && observation?.reason === "no_observation" &&
    observation.source === "unknown" && observation.observedAt == null && observation.validUntil == null;
  const coldStart = noObservation ? (allowColdStart === true ? "allowed" : "disabled") : "not_applicable";
  // Resuming admits one more submission after a success that expired. The
  // evidence stays stale and never counts as current availability.
  const resume = availability === "stale" && allowStaleResume === true && observation?.lastSucceeded === true;
  const reason = {
    available: null, unavailable: "connection_unavailable", stale: resume ? null : "availability_stale",
    unknown: noObservation ? (coldStart === "allowed" ? null : "availability_unknown")
      : (Object.hasOwn(UNKNOWN_AVAILABILITY_REASONS, observation?.reason)
        ? UNKNOWN_AVAILABILITY_REASONS[observation.reason] : "availability_unknown"),
  }[availability];
  return { availability, reason, coldStart };
}

function costEvidence(candidate, comparisonKey, at) {
  const cost = candidate.cost;
  if (cost == null) return { state: "unknown", basis: "unknown" };
  const basis = member(COST_BASES, cost.basis);
  if (!matches(cost, candidate) || basis !== "estimated" || cost.currency !== "USD" ||
      typeof comparisonKey !== "string" || !comparisonKey || cost.comparisonKey !== comparisonKey) {
    return { state: "incompatible", basis };
  }
  if (!costUnits(cost.amount)) return { state: "unknown", basis };
  if (!validAt(cost, at)) return { state: "stale", basis };
  return { state: "comparable", basis, amount: cost.amount };
}

function checkFinancial(candidate, request, at, reasons) {
  const { mode, financial } = candidate;
  const { policy, comparisonKey } = request;
  if (!MODES.has(mode) || !policy.allowedModes.includes(mode)) {
    reasons.push("protection_mode_not_allowed");
    return 0;
  }
  if (policy.zeroAdditionalChargesRequired && mode !== "quota_only") {
    reasons.push("zero_additional_charges_required");
    return 0;
  }
  // Conventional routing and both estimated protection modes can incur costs.
  // An authorization to plan them must be explicit and separate from ranking.
  if (mode !== "quota_only" && !policy.allowMonetarySpend) {
    reasons.push("monetary_spend_not_allowed");
    return 0;
  }
  if (mode === "observation") return 0;

  if (!matches(financial, candidate) || financial.mode !== mode ||
      typeof comparisonKey !== "string" || !comparisonKey || financial.comparisonKey !== comparisonKey) {
    reasons.push("financial_evidence_unavailable");
    return 0;
  }
  if (!validAt(financial, at)) reasons.push("financial_evidence_stale");
  const strict = mode === "quota_only";
  if (financial.quality !== (strict ? "verified_bound" : "estimated")) reasons.push("financial_evidence_insufficient");
  const compatibleSource = strict ? financial.source === "verified_quota"
    : mode === "quota_guard" ? ["reconciled_quota", "local_cap"].includes(financial.source)
      : financial.source === "local_budget";
  if (!compatibleSource) reasons.push("financial_evidence_insufficient");
  if (!strict && financial.riskAcceptance !== "valid") reasons.push("risk_acceptance_required");
  if (financial.status === "exhausted") reasons.push(mode === "budget_manager" ? "budget_exhausted" : "quota_unavailable");
  else if (financial.status !== "fits") reasons.push("financial_capacity_unknown");

  // These ranks only apply after every gate is satisfied.
  if (strict) return 2;
  return financial.source === "reconciled_quota" ? 1 : 0;
}

function assess(candidate, request, at, strategy) {
  const reasons = [];
  if (candidate.path !== "direct" || typeof candidate.model !== "string" || !candidate.model.startsWith(candidate.provider + "/") ||
      (candidate.provider !== "openai" && !(["openrouter", "gemini", "anthropic"].includes(candidate.provider) && candidate.mode === "budget_manager"))) {
    reasons.push("unsupported_candidate");
  }
  if (!request.access.connectionIds.includes(candidate.connectionId)) reasons.push("connection_not_authorized");
  if (candidate.model !== request.model || !request.access.models.includes(candidate.model)) reasons.push("model_not_authorized");
  if (candidate.active !== true) reasons.push("connection_inactive");
  const observation = candidate.availability;
  const { availability, reason: availabilityReason, coldStart } =
    assessSmartRouterAvailability(observation, request.policy.allowColdStart, at, request.policy.allowStaleResume);
  if (availabilityReason) reasons.push(availabilityReason);
  if (candidate.cooldownUntil !== null) {
    if (!time(candidate.cooldownUntil)) reasons.push("cooldown_unknown");
    else if (candidate.cooldownUntil > at) reasons.push("connection_in_cooldown");
  }
  const quotaRank = checkFinancial(candidate, request, at, reasons);
  const eligible = reasons.length === 0;
  const cost = costEvidence(candidate, request.comparisonKey, at);
  const costRequired = strategy === "lowest_estimated_cost";
  const included = eligible && (!costRequired || cost.state === "comparable");
  if (eligible) {
    if (included) {
      reasons.push("eligible_for_planning");
      if (coldStart === "allowed") reasons.push("availability_cold_start");
      if (quotaRank) reasons.push("applicable_quota_capacity");
    }
    if (costRequired && !included) reasons.push("estimated_cost_" + cost.state);
  }

  const operationalPath = member(PATHS, candidate.operationalPath);
  const financial = matches(candidate.financial, candidate) && candidate.financial.mode === candidate.mode &&
    request.comparisonKey && candidate.financial.comparisonKey === request.comparisonKey ? candidate.financial : null;
  return {
    quotaRank,
    cost: included && cost.amount != null ? BigInt(cost.amount) : null,
    publicView: {
      connectionId: candidate.connectionId, mode: member(MODES, candidate.mode), eligible, included,
      reasons: [...new Set(reasons)],
      evidence: {
        availability, coldStart, availabilitySource: member(AVAILABILITY_SOURCES, observation?.source),
        availabilityObservedAt: time(observation?.observedAt) && observation.observedAt <= at ? observation.observedAt : null,
        financialStatus: member(CAPACITY, financial?.status),
        financialQuality: member(QUALITY, financial?.quality), financialSource: member(SOURCES, financial?.source),
        costBasis: cost.basis, costStatus: cost.state, comparableAmountNanoUsd: eligible ? cost.amount ?? null : null,
        operationalPath,
      },
      limitations: [operationalPath === "ready_for_revalidation" ? "dispatch_revalidation_required" : "real_dispatch_unavailable"],
    },
  };
}

/** Rank a trusted, credential-free snapshot. No operation in this module authorizes dispatch. */
export function planSmartRoute({ strategy, evaluatedAt, request, candidates, priorityOrder = [] } = {}) {
  const plan = { strategy: STRATEGIES.has(strategy) ? strategy : null, state: "invalid_input",
    considered: [], order: [], reasons: [], dispatch: "not_authorized" };
  const access = request?.access;
  const policy = request?.policy;
  if (!plan.strategy || !time(evaluatedAt) || !model(request?.model) ||
      !Array.isArray(access?.connectionIds) || !Array.isArray(access?.models) ||
      !Array.isArray(policy?.allowedModes) || !Array.from(policy.allowedModes).every(mode => MODES.has(mode)) ||
      (request.comparisonKey != null && (typeof request.comparisonKey !== "string" || !request.comparisonKey)) ||
      typeof policy.allowMonetarySpend !== "boolean" || typeof policy.zeroAdditionalChargesRequired !== "boolean" ||
      (policy.allowColdStart !== undefined && typeof policy.allowColdStart !== "boolean") ||
      (policy.allowStaleResume !== undefined && typeof policy.allowStaleResume !== "boolean") ||
      !Array.isArray(priorityOrder) || !Array.from(priorityOrder).every(id) || new Set(priorityOrder).size !== priorityOrder.length ||
      !Array.isArray(candidates) || !Array.from(candidates).every(candidate => id(candidate?.connectionId)) ||
      new Set(candidates.map(candidate => candidate.connectionId)).size !== candidates.length) {
    return { ...plan, reasons: ["invalid_planning_snapshot"] };
  }

  const priorities = new Map(priorityOrder.map((connectionId, index) => [connectionId, index]));
  const stableOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  let assessed = candidates.map(candidate => assess(candidate, request, evaluatedAt, strategy));
  const comparable = (entry) => entry.publicView.eligible && entry.publicView.evidence.costStatus === "comparable";
  const groups = new Set(assessed.flatMap((entry, index) => comparable(entry) ? [candidates[index].cost.estimateGroup ?? null] : []));
  if (groups.size > 1) {
    assessed = assessed.map((entry, index) => {
      const candidate = candidates[index];
      return comparable(entry) ? assess({ ...candidate, cost: { ...candidate.cost, comparisonKey: null } }, request, evaluatedAt, strategy) : entry;
    });
  }
  const included = assessed.filter(entry => entry.publicView.included);
  included.sort((left, right) => {
    if (strategy === "quota_first" && left.quotaRank !== right.quotaRank) return right.quotaRank - left.quotaRank;
    if (strategy === "lowest_estimated_cost" && left.cost !== right.cost) return stableOrder(left.cost, right.cost);
    const a = left.publicView.connectionId;
    const b = right.publicView.connectionId;
    return stableOrder(priorities.get(a) ?? Infinity, priorities.get(b) ?? Infinity) || stableOrder(a, b);
  });

  const state = included.length ? "planned" : assessed.some(entry => entry.publicView.eligible)
    ? "no_comparable_estimates" : "no_eligible_candidate";
  return { ...plan, state, reasons: state === "planned" ? [] : [state],
    considered: assessed.map(entry => entry.publicView).sort((a, b) => stableOrder(a.connectionId, b.connectionId)),
    order: included.map(entry => entry.publicView.connectionId) };
}
