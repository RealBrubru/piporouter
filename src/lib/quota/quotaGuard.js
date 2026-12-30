import { classifyQuotaModel, exactDecimal, formatDecimal, reconcileQuota, selectQuotaAttempts } from "./reconciliation.js";

export const QUOTA_GUARD_RISK_VERSION = "quota-guard-risk-v1";
/** Accepts a local cap for this gateway only, beside the organization's shared allowance. */
export const QUOTA_GUARD_SHARED_RISK_VERSION = "quota-guard-risk-v2";
/** Each kind of policy has its own terms. One acceptance never stands in for the other. */
export const guardRiskVersion = settings => settings?.sharedAllowance === true ? QUOTA_GUARD_SHARED_RISK_VERSION : QUOTA_GUARD_RISK_VERSION;
const DAY = 86_400_000;
const MARGIN_SCALE = 18;
const MARGIN_DENOMINATOR = 10n ** BigInt(MARGIN_SCALE);
const SCOPE_FIELDS = ["organizationId", "groupId", "policyRevision", "unit"];
const max = (a, b) => a > b ? a : b;
const min = (a, b) => a < b ? a : b;
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const sameWindow = (left, right) => left?.start === right.start && left?.end === right.end;
const sameScope = (left, right) => !!left && SCOPE_FIELDS.every(field => left[field] === right[field]);

/** Usable part of a whole-token limit. The withheld part rounds up. */
export function guardCapAfterMargin(limit, safetyMargin) {
  const margin = exactDecimal(safetyMargin, MARGIN_SCALE, "guard margin");
  return limit - (limit * margin + MARGIN_DENOMINATOR - 1n) / MARGIN_DENOMINATOR;
}

/**
 * Tokens that count against each limit. `prior` is the usage sealed by a same-day
 * admission and `live` the latest report, both without the dedicated key in
 * `externalTokens`, so a submission of this gateway is counted once, from its ledger.
 */
export function guardUsage({ sharedAllowance, prior, live, observed, pending, retained = 0n }) {
  const highest = field => max(BigInt(prior?.[field] ?? "0"), BigInt(live?.[field] ?? "0"));
  const measured = observed ?? 0n, previous = highest("previousTokens");
  // A higher provider total for the dedicated key challenges exclusive coverage and cannot be attributed.
  // Approved exposure without a result can explain it up to its reservation, which `pending` already counts.
  if (highest("credentialTokens") > measured + previous + retained) return { reason: "dedicated_usage_unattributed" };
  const local = measured + pending, total = highest("externalTokens") + previous + local;
  return sharedAllowance === true ? { local, organization: total } : { local: total, organization: null };
}

function validateConsent(config, context, blockers) {
  const { riskAcceptance } = config;
  if (config.zeroAdditionalChargesRequired !== false) blockers.add("zero_charge_requirement");
  if (riskAcceptance?.accepted !== true || riskAcceptance.version !== guardRiskVersion(config) ||
      !sameScope(riskAcceptance.scope, context.scope) || riskAcceptance.source !== config.source ||
      !isTime(riskAcceptance.acceptedAt) || riskAcceptance.acceptedAt > context.evaluation.evaluatedAt) {
    blockers.add("risk_acceptance_required");
  }
  if (config.source === "local_only" && riskAcceptance?.externalUnknownAccepted !== true) {
    blockers.add("local_only_external_risk_acceptance_required");
  }
}

function localExposure(policy, attempts, context, quantity, blockers) {
  const { evaluation, evaluatedWindow } = context;
  const selected = selectQuotaAttempts(policy, attempts.filter(attempt => attempt.knownAt <= evaluation.knowledgeAt), []);
  const remoteWindows = context.observations
    .filter(item => item.status !== "omitted" && item.observedWindow.start >= evaluatedWindow.start &&
      item.observedWindow.end <= evaluatedWindow.end)
    .map(item => item.observedWindow);
  let commitments = 0n;
  let possiblyIncluded = 0n;
  for (const attempt of selected) {
    if (["outsideGroup", "notIncentivized"].includes(classifyQuotaModel(policy, attempt))) continue;
    if (attempt.window.start === evaluatedWindow.end) blockers.add("local_cutoff_attribution_unknown");
    if (attempt.window.start >= evaluatedWindow.end || attempt.window.end <= evaluatedWindow.start) continue;
    if (attempt.window.start < context.window.start || attempt.window.end > context.window.end) {
      blockers.add("local_window_attribution_unknown");
    }
    if (["observed", "estimated"].includes(attempt.state) &&
        remoteWindows.some(window => attempt.window.start < window.end && attempt.window.end > window.start)) {
      possiblyIncluded += quantity(attempt.amount);
    }
    if (attempt.state === "observed") continue;
    const estimated = attempt.state === "estimated" ? quantity(attempt.amount) : 0n;
    const reserved = quantity(attempt.reserved ?? "0");
    const bound = attempt.upperBound ? quantity(attempt.upperBound.amount) : 0n;
    const exposure = max(estimated, max(reserved, bound));
    if (attempt.state !== "estimated" && !attempt.upperBound && reserved === 0n) {
      blockers.add("local_exposure_unknown");
    }
    // Estimate and reservation describe the same attempt. Retain only the
    // exposure above its estimate when adding pending commitments to totals.
    commitments += exposure - estimated;
  }
  return { commitments, possiblyIncluded };
}

function estimateForAttempt(estimate, context, policy, quantity, blockers) {
  if (!estimate || !sameScope(estimate.scope, context.scope) || !sameWindow(estimate.window, context.window) ||
      !policy.models.includes(estimate.model)) {
    blockers.add("attempt_estimate_unavailable_or_incompatible");
    return null;
  }
  try {
    const amount = quantity(estimate.amount);
    if (amount > 0n) return amount;
  } catch {
    // Invalid estimates cannot be used to evaluate an attempted submission.
  }
  blockers.add("attempt_estimate_invalid");
  return null;
}

function estimatedRange({ remote, local, overlap, commitments, possiblyIncluded, quantity }) {
  const remoteTotal = quantity(remote.incentivized);
  const possibleFromRemote = quantity(remote.gateway) + quantity(remote.originUnknown);
  const confirmed = quantity(overlap.amount);
  const unresolved = min(possiblyIncluded - confirmed, possibleFromRemote - confirmed);
  const upper = remoteTotal + local - confirmed + commitments;
  return { lower: upper - unresolved, upper, unresolved };
}

const paused = code => ({ status: "paused", blockers: [code], projection: null });

/**
 * Passive estimate over Reconciliation's normalized evidence, never a permit.
 * A future trusted reader must assemble nonduplicated attempt identities and scopes.
 */
export function evaluateQuotaGuard(input) {
  return calculateQuotaGuard(input, false);
}

export function diagnoseQuotaGuard(input) {
  return calculateQuotaGuard(input, true);
}

function calculateQuotaGuard({ config, reconciliation, attemptEstimate } = {}, diagnostic) {
  if (config?.mode !== "quota_guard") return paused("quota_guard_not_selected");
  if (!["reconciled", "local_only"].includes(config.source)) return paused("invalid_guard_source");
  const policy = reconciliation?.policy;
  if (!policy || !isTime(policy.window?.start) || policy.window.start % DAY !== 0 ||
      policy.window.end - policy.window.start !== DAY) return paused("invalid_utc_window");

  let context;
  try {
    // Local-only caps cover all local usage of the configured models. The tier
    // of that usage does not make it free or remove it from the local cap.
    const input = config.source === "local_only" ? {
      ...reconciliation,
      observations: [],
      evidence: [],
      attempts: (reconciliation.attempts ?? []).map(attempt => ({ ...attempt, incentive: "unknown" })),
    } : reconciliation;
    context = reconcileQuota(input);
    const blockers = new Set(context.indicative.blockers
      .map(reason => reason.code)
      .filter(code => code !== "local_without_upper_bound" &&
        (config.source !== "local_only" || !code.startsWith("remote_"))));
    const { scope, window, evaluation, remote, local, quality, overlap } = context;
    validateConsent(config, context, blockers);
    if (evaluation.mode !== "contemporaneous" || evaluation.evaluatedAt < window.start ||
        evaluation.evaluatedAt >= window.end) blockers.add("evaluation_outside_current_window");

    const diagnostics = {
      scope, window, evaluation, source: config.source,
      remote: remote ? { reported: remote.incentivized, externalReported: remote.external, originUnknown: remote.originUnknown } : null,
      externalUnreported: "unknown",
      quality: quality ? {
        local: quality.local, collection: config.source === "reconciled" ? quality.collection : null,
        completeness: config.source === "reconciled" ? quality.completeness : null,
        temporal: config.source === "reconciled" ? quality.temporal : null,
        population: config.source === "reconciled" ? quality.population : null,
      } : null,
      accounting: null,
      nominalLimit: context.limit,
      localCap: null,
      operationalCap: null,
    };
    if (!quality) return { ...diagnostics, status: "paused", blockers: [...blockers], projection: null };
    const { scale } = policy;
    const quantity = value => exactDecimal(value, scale, "quota guard quantity");
    const format = value => formatDecimal(value, scale);
    const estimated = diagnostic ? null : estimateForAttempt(attemptEstimate, context, policy, quantity, blockers);
    const { commitments, possiblyIncluded } = localExposure(policy, input.attempts ?? [], context, quantity, blockers);
    const observedLocal = quantity(local.observed);
    const estimatedLocal = quantity(local.estimated);
    const localTotal = observedLocal + estimatedLocal;
    diagnostics.accounting = {
      observedLocal: local.observed, estimatedLocal: local.estimated,
      localCoverage: quality.local.status,
      commitmentsAboveEstimates: format(commitments),
      overlapConfirmed: config.source === "reconciled" ? overlap.amount : null,
      ignoredProofs: config.source === "reconciled" ? overlap.rejected.length : null,
    };

    let cap = quantity(context.thresholdAfterMargin);
    let range = { lower: localTotal + commitments, upper: localTotal + commitments, unresolved: null };
    if (config.source === "local_only") {
      try {
        const localCap = quantity(config.localCap);
        if (localCap <= 0n || localCap > quantity(context.limit)) blockers.add("invalid_local_cap");
        else {
          cap = guardCapAfterMargin(localCap, policy.safetyMargin);
          diagnostics.localCap = format(localCap);
        }
      } catch {
        blockers.add("invalid_local_cap");
      }
    } else {
      if (quality.collection.status !== "recent") blockers.add("remote_collection_not_recent");
      const referenceEnd = context.indicative.referenceWindow?.end;
      if (referenceEnd == null || context.evaluatedWindow.end - referenceEnd > policy.maxObservationTailMs) {
        blockers.add("remote_horizon_insufficient");
      }
      if (remote) range = estimatedRange({ remote, local: localTotal, commitments, possiblyIncluded, overlap, quantity });
    }

    diagnostics.operationalCap = blockers.has("invalid_local_cap") ? null : format(cap);
    if (blockers.size) return { ...diagnostics, status: "paused", blockers: [...blockers], projection: null };

    const available = max(0n, cap - range.upper);
    const status = available === 0n ? "exhausted" : diagnostic ? "diagnostic" : estimated > available ? "estimate_exceeds_available" : "within_estimate";
    return {
      ...diagnostics, status, blockers: [],
      projection: {
        basis: config.source === "local_only" ? "local_cap_only" : "reported_and_local_estimates",
        accountedExposure: { lower: format(range.lower), upper: format(range.upper) },
        possibleAdditionalOverlap: format(range.unresolved),
        availableConservative: format(available),
        excessConservative: format(max(0n, range.upper - cap)),
        attemptEstimate: format(estimated),
      },
    };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    // Conflicting revisions, invalid amounts or mis-scoped evidence cannot
    // produce an admission estimate. No other calculation mode is tried.
    return paused("invalid_reconciliation_evidence");
  }
}
