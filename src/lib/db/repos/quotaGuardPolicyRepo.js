import { isOpenAiGuardProfile } from "../../quota/openAiGuardEstimate.js";
import { randomUUID } from "node:crypto";
import { diagnoseQuotaGuard, evaluateQuotaGuard, guardCapAfterMargin, guardRiskVersion, guardUsage } from "../../quota/quotaGuard.js";
import { PRIOR_USAGE_MAX_AGE, readSharedUsage } from "../../quota/quotaGuardCoverage.js";
import { fields, opaqueId, requireValue, textId, timestamp } from "./attemptRegistryState.js";

const ID = /^[a-z0-9_-]{1,160}$/i;
const DAY = 86_400_000;
const RESOURCE = ["organizationId", "groupId"];
const TOLERANCE = ["maxCollectionAgeMs", "maxObservationTailMs", "maxReportingLagMs"];

export function createQuotaGuardPolicyStore(db, { write, now, getPolicy, readGuardInputs, coverageOwnerId, configureQuota }) {
  const read = (organizationId, groupId) => db.get(
    "SELECT * FROM quotaGuardPolicies WHERE organizationId = ? AND groupId = ?", [organizationId, groupId]);
  const hasStrictConnection = (organizationId, at) => db.get(`SELECT 1 FROM quotaConnectionBindings b
    JOIN quotaEnforcementConnections p ON p.connectionId = b.connectionId
    WHERE b.organizationId = ? AND p.mode = 'quota_only'
      AND (b.validTo IS NULL OR b.validTo > ?) LIMIT 1`, [organizationId, at]);

  function setGuardPolicy(input) {
    fields(input, [...RESOURCE, "source", "localCap", "zeroAdditionalChargesRequired", "estimator",
      "nominalLimit", "safetyMargin", "expectedRevision", "unresolvedBlocksDispatch", "sharedAllowance", ...TOLERANCE]);
    const ids = RESOURCE.map(key => textId(input[key], ID));
    const { source, zeroAdditionalChargesRequired } = input;
    requireValue(["reconciled", "local_only"].includes(source) && typeof zeroAdditionalChargesRequired === "boolean");
    const localCap = input.localCap ?? null;
    requireValue(source === "local_only" ? typeof localCap === "string" && /^[1-9][0-9]{0,39}$/.test(localCap) : localCap === null);
    const { estimator, unresolvedBlocksDispatch, sharedAllowance } = input;
    requireValue(sharedAllowance === undefined || (sharedAllowance === true && source === "local_only"));
    requireValue(unresolvedBlocksDispatch === undefined || unresolvedBlocksDispatch === true);
    if (estimator !== undefined) {
      fields(estimator, ["model", "inputPaddingPercent", "maxBodyBytes", "maxCompletionTokens", "conversation", "reasoningEffort", "tools"]);
      requireValue(isOpenAiGuardProfile(estimator));
    }
    if (input.nominalLimit !== undefined || input.safetyMargin !== undefined) {
      requireValue(Number.isSafeInteger(input.nominalLimit) && input.nominalLimit > 0 &&
        Number.isFinite(input.safetyMargin) && input.safetyMargin >= 0 && input.safetyMargin < 1);
    }
    const settings = JSON.stringify({ source, localCap, zeroAdditionalChargesRequired, unresolvedBlocksDispatch, sharedAllowance, ...(estimator ? {
      estimator: { model: estimator.model, inputPaddingPercent: estimator.inputPaddingPercent,
        maxBodyBytes: estimator.maxBodyBytes, maxCompletionTokens: estimator.maxCompletionTokens,
        conversation: estimator.conversation, reasoningEffort: estimator.reasoningEffort, tools: estimator.tools },
    } : {}),
      ...Object.fromEntries(TOLERANCE.map(key => [key, timestamp(input[key])])) });
    return write(() => {
      const at = timestamp(now());
      const previous = read(...ids);
      if (Object.hasOwn(input, "expectedRevision")) {
        const expected = input.expectedRevision === null ? null : opaqueId(input.expectedRevision);
        requireValue((previous?.revision ?? null) === expected, "policy_changed");
      }
      if (input.nominalLimit !== undefined) configureQuota(...ids, input.nominalLimit, input.safetyMargin);
      const current = getPolicy(...ids);
      requireValue(current && (localCap === null || BigInt(localCap) <= BigInt(current.group.limit)), "unclassified_scope");
      requireValue(!estimator || current.group.models.includes(estimator.model), "unclassified_scope");
      const start = Math.floor(at / DAY) * DAY;
      requireValue(!hasStrictConnection(ids[0], at) && !db.get(`SELECT 1 FROM quotaEnforcementDecisions
        WHERE organizationId=? AND groupId=? AND mode='quota_only' AND state NOT IN ('denied','released')
          AND (windowStart>=? OR state<>'measured') LIMIT 1`, [...ids, start]), "modality_conflict");
      if (previous?.settings === settings && previous.basePolicyDigest === current.digest) return previous.revision;
      const revision = randomUUID();
      db.run(`INSERT INTO quotaGuardPolicies (organizationId,groupId,revision,basePolicyDigest,settings,acceptance)
        VALUES (?,?,?,?,?,NULL) ON CONFLICT(organizationId,groupId) DO UPDATE SET
        revision=excluded.revision,basePolicyDigest=excluded.basePolicyDigest,settings=excluded.settings,acceptance=NULL`,
      [...ids, revision, current.digest, settings]);
      return revision;
    });
  }

  function acceptGuardRisk(input) {
    fields(input, [...RESOURCE, "revision", "version", "accepted", "externalUnknownAccepted"]);
    const ids = RESOURCE.map(key => textId(input[key], ID));
    const revision = opaqueId(input.revision);
    requireValue(input.accepted === true && typeof input.externalUnknownAccepted === "boolean", "risk_acceptance_required");
    return write(() => {
      const row = read(...ids);
      requireValue(row?.revision === revision && getPolicy(...ids)?.digest === row.basePolicyDigest, "policy_changed");
      const settings = JSON.parse(row.settings);
      const { source, zeroAdditionalChargesRequired } = settings;
      requireValue(input.version === guardRiskVersion(settings) && zeroAdditionalChargesRequired === false &&
        (source !== "local_only" || input.externalUnknownAccepted), "risk_acceptance_required");
      if (!row.acceptance) db.run("UPDATE quotaGuardPolicies SET acceptance=? WHERE organizationId=? AND groupId=?", [
        JSON.stringify({ accepted: true, source, version: input.version, acceptedAt: timestamp(now()),
          scope: { organizationId: ids[0], groupId: ids[1], unit: "tokens", policyRevision: revision },
          externalUnknownAccepted: input.externalUnknownAccepted }), ...ids,
      ]);
    });
  }

  function revokeGuardRisk(input) {
    fields(input, [...RESOURCE, "revision"]);
    const ids = RESOURCE.map(key => textId(input[key], ID));
    return write(() => {
      const row = read(...ids);
      requireValue(row?.revision === opaqueId(input.revision), "policy_changed");
      const revision = randomUUID();
      db.run("UPDATE quotaGuardPolicies SET revision=?,acceptance=NULL WHERE organizationId=? AND groupId=?", [revision, ...ids]);
      return revision;
    });
  }

  function evaluate(ctx, submission, at, ledger, additional, diagnostic = false) {
    if (typeof readGuardInputs !== "function") return { reason: "guard_inputs_unavailable" };
    const [organizationId, groupId, unit, start] = ctx.scope;
    const row = read(organizationId, groupId);
    if (!row || row.basePolicyDigest !== ctx.policy.digest) return { reason: "guard_policy_unavailable" };
    if (hasStrictConnection(organizationId, at)) return { reason: "modality_conflict" };
    if (!row.acceptance && !diagnostic) return { reason: "risk_acceptance_required" };
    const scope = { organizationId, groupId, unit, policyRevision: row.revision };
    const window = { start, end: start + DAY };
    // This reader is installed only by an internal caller. It must use the
    // supplied adapter synchronously, within the writer transaction.
    const source = readGuardInputs(db, { scope, window, at, ledgerAttemptIds: ledger.identities, epochId: ctx.epochId, ownerId: coverageOwnerId });
    if (!source || source.windowStart !== start || source.localCoverage?.knownAt < start ||
        !Number.isSafeInteger(source.validUntil) || source.validUntil <= at) return { reason: "guard_inputs_unavailable" };
    if (coverageOwnerId && source.localCoverage?.status !== "complete") {
      return { reason: source.diagnostics?.local?.coverageReason ?? "guard_coverage_unavailable" };
    }
    const evidenceRevision = opaqueId(source.revision);
    const settings = JSON.parse(row.settings);
    const usage = readUsage(settings, organizationId, window, at, ledger, source.priorUsage);
    if (usage.reason) return usage;
    const used = usage.local;
    // The shared allowance has its own limit and margin. Null under a policy with one combined cap.
    const organizationRoom = usage.organization === null ? null : ctx.policy.limit - usage.organization;
    if (!diagnostic && settings.estimator && submission.model !== settings.estimator.model) {
      return { reason: "guard_estimate_unavailable" };
    }
    const { group, config } = ctx.policy;
    const result = (diagnostic ? diagnoseQuotaGuard : evaluateQuotaGuard)({
      config: { ...settings, mode: "quota_guard", riskAcceptance: JSON.parse(row.acceptance) },
      reconciliation: {
        policy: { scope, window, scale: 0, resolution: "1d", usageScope: JSON.stringify(["1d",
          ["api_key_id", "model", "project_id", "service_tier"], {}]),
        limit: String(group.limit), safetyMargin: decimal(config.safetyMargin), ...Object.fromEntries(TOLERANCE.map(key => [key, settings[key]])),
        knownAt: at, validFrom: start, validTo: null, models: group.models,
        excludedModels: config.groups.filter(other => other.id !== groupId).flatMap(other => other.models) },
        evaluatedAt: at,
        observations: source.observations,
        localCoverage: source.localCoverage,
        // The ledger owns commitments and measured replacements for these
        // attempt IDs. Do not include their advisory copies or their proofs.
        attempts: (source.attempts ?? []).filter(attempt => !ledger.identities.has(attempt.id)),
        evidence: (source.evidence ?? []).filter(proof => !ledger.identities.has(proof.attemptId)),
      },
      attemptEstimate: diagnostic ? undefined : { scope, window, model: submission.model, amount: submission.estimate.tokens },
    });
    if (diagnostic) {
      const available = result.projection?.availableConservative;
      const room = available == null ? null : BigInt(available) - used;
      const capacity = room !== null && organizationRoom !== null && organizationRoom < room ? organizationRoom : room;
      return { result, capacity: capacity === null ? null : String(capacity > 0n ? capacity : 0n) };
    }
    if (result.status === "paused") return { reason: result.blockers[0] ?? "guard_inputs_unavailable" };
    if (BigInt(result.projection.excessConservative) > 0n ||
        BigInt(result.projection.availableConservative) < used + additional) return { reason: "quota_exhausted" };
    if (organizationRoom !== null && organizationRoom < additional) return { reason: "shared_allowance_exhausted" };
    return { policyRevision: row.revision, evidenceRevision, validUntil: Math.min(source.validUntil, window.end, usage.validUntil ?? Infinity) };
  }

  function readUsage(settings, organizationId, window, at, ledger, prior, accepted = null) {
    const live = settings.sharedAllowance === true ? accepted ?? readSharedUsage(db, organizationId, window, at) : null;
    if (settings.sharedAllowance === true && !live) return { reason: "shared_usage_unavailable" };
    return { ...guardUsage({ ...settings, prior, live, observed: ledger.observed, pending: ledger.pending, retained: ledger.retained }),
      ...(live ? { validUntil: live.observedAt + PRIOR_USAGE_MAX_AGE } : {}) };
  }

  /** Room under each limit for a status. It never admits a submission. `accepted` is a checked report not yet published. */
  function capacity(ctx, ledger, prior, at, accepted) {
    const [organizationId, groupId, , start] = ctx.scope;
    const row = read(organizationId, groupId);
    if (!row?.acceptance || row.basePolicyDigest !== ctx.policy.digest) return { reason: "guard_policy_unavailable" };
    const settings = JSON.parse(row.settings);
    if (settings.source !== "local_only") return { reason: "guard_policy_unavailable" };
    const usage = readUsage(settings, organizationId, { start, end: start + DAY }, at, ledger, prior, accepted);
    if (usage.reason) return usage;
    const room = (limit, used) => ({ limit: String(limit), used: String(used), available: String(limit > used ? limit - used : 0n) });
    return { reason: null, local: room(guardCapAfterMargin(BigInt(settings.localCap), decimal(ctx.policy.config.safetyMargin)), usage.local),
      organization: usage.organization === null ? null : room(ctx.policy.limit, usage.organization) };
  }

  return { read, capacity, setGuardPolicy, acceptGuardRisk, revokeGuardRisk, evaluate, hasStrictConnection };
}

function decimal(number) {
  const [coefficient, exponent] = String(number).split("e-");
  if (!exponent) return coefficient;
  return "0." + "0".repeat(Number(exponent) - 1) + coefficient.replace(".", "");
}
