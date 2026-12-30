import { readOperationalQuotaGuardInputs } from "../../quota/reconciliationReadService.js";
import { assertQuotaCredentialAvailable, QuotaCredentialConflict } from "./quotaCredentialIdentity.js";
import { createHash } from "node:crypto";
import { createQuotaRepository } from "./quotaRepo.js";
import { createQuotaGuardPolicyStore } from "./quotaGuardPolicyRepo.js";
import { createAttemptRegistryRepository } from "./attemptRegistryRepo.js";
import { fields, opaqueId, requireValue, textId, timestamp } from "./attemptRegistryState.js";

import { writeReservation } from "./reservationTransaction.js";
import { carriesInto, retainedSql } from "../../quota/retainedExposure.js";

export { assertQuotaEnforcementStorage } from "./reservationTransaction.js";

const DAY = 86_400_000;
const LABEL = /^[a-z0-9_-]{1,160}$/i;
const MODEL = /^[a-z0-9][a-z0-9_.:-]{0,199}$/i;
const SCOPE = ["organizationId", "groupId", "windowStart"];
const QUANTITY = /^(?:0|[1-9][0-9]{0,39})$/;
const getDay = at => Math.floor(at / DAY) * DAY;

function quantity(value) {
  requireValue(typeof value === "string" && QUANTITY.test(value));
  return value;
}

function marginFor(limit, margin) {
  const [coefficient, exponent = "0"] = String(margin).split("e");
  const [whole, fraction = ""] = coefficient.split(".");
  const scale = fraction.length - Number(exponent);
  const numerator = BigInt(whole + fraction) * limit;
  const denominator = 10n ** BigInt(scale);
  return (numerator + denominator - 1n) / denominator;
}

function measuredTokens(usage) {
  return BigInt(usage.inputTokens ?? "0") + BigInt(usage.outputTokens ?? "0");
}

function windowStart(value) {
  const start = timestamp(value);
  requireValue(start % DAY === 0 && Number.isSafeInteger(start + DAY));
  return start;
}

function readScope(input) {
  return [textId(input.organizationId, LABEL), textId(input.groupId, LABEL), "tokens", windowStart(input.windowStart)];
}

function normalizeSubmission(input, mode) {
  const field = mode === "quota_guard" ? "estimate" : "bound";
  fields(input, ["attemptId", "model", "eligibility", "binding", field]);
  const model = textId(input.model, MODEL);
  requireValue(["allowed", "denied", "unknown"].includes(input.eligibility));
  let binding = null;
  let exposure = null;
  if (input.binding != null) {
    fields(input.binding, ["organizationId", "apiKeyId", "validFrom", "credentialVersionId", "evidenceId"]);
    binding = {
      organizationId: textId(input.binding.organizationId, LABEL),
      apiKeyId: textId(input.binding.apiKeyId, LABEL),
      validFrom: timestamp(input.binding.validFrom),
      credentialVersionId: opaqueId(input.binding.credentialVersionId),
      evidenceId: opaqueId(input.binding.evidenceId),
    };
  }
  const provided = input[field];
  if (provided != null) {
    const base = ["tokens", "windowStart", "evidenceId"];
    const estimateFields = ["method", "inputTokens", "outputTokens", "inputPaddingPercent"];
    fields(provided, mode === "quota_guard" ? [...base, ...estimateFields] : base);
    exposure = {
      tokens: quantity(provided.tokens),
      windowStart: windowStart(provided.windowStart),
      evidenceId: opaqueId(provided.evidenceId),
    };
    requireValue(BigInt(exposure.tokens) > 0n);
    if (mode === "quota_guard" && estimateFields.some(key => Object.hasOwn(provided, key))) {
      const { method, inputPaddingPercent } = provided;
      const inputTokens = quantity(provided.inputTokens);
      const outputTokens = quantity(provided.outputTokens);
      requireValue(method === "openai-json-utf8-v1" && Number.isSafeInteger(inputPaddingPercent) &&
        inputPaddingPercent >= 100 && inputPaddingPercent <= 1000 &&
        BigInt(inputTokens) + BigInt(outputTokens) === BigInt(exposure.tokens));
      Object.assign(exposure, { method, inputTokens, outputTokens, inputPaddingPercent });
    }
  }
  return { model, eligibility: input.eligibility, binding, [field]: exposure };
}

const commitment = row => JSON.parse(row.submission)[row.mode === "quota_guard" ? "estimate" : "bound"].tokens;

/** Internal only. The caller supplies trusted attestations, never request or dashboard data. */
export function createQuotaEnforcementRepository(db, { now = Date.now, isSubmissionCurrent = () => true,
  mode = "quota_only", readGuardInputs = readOperationalQuotaGuardInputs, coverageOwnerId } = {}) {
  requireValue(["quota_only", "quota_guard"].includes(mode), "invalid_mode");
  const quantityField = mode === "quota_guard" ? "estimate" : "bound";
  const quota = createQuotaRepository(db);
  const registry = createAttemptRegistryRepository(db, { now });
  const guard = createQuotaGuardPolicyStore(db, { write, now, getPolicy, readGuardInputs, coverageOwnerId, configureQuota });
  const findAttempt = id => db.get(`SELECT a.*, e.barrierCertified, e.closedAt, e.route, e.operation, e.transport
    FROM inferenceAttempts a JOIN inferenceCoverageEpochs e ON e.id = a.epochId WHERE a.id = ?`, [id]);
  const findDecision = id => db.get("SELECT * FROM quotaEnforcementDecisions WHERE attemptId = ?", [id]);
  const findMode = id => db.get("SELECT mode FROM quotaEnforcementConnections WHERE connectionId = ?", [id])?.mode;
  const findEvidence = scope => db.get(`SELECT * FROM quotaEnforcementEvidence
    WHERE organizationId = ? AND groupId = ? AND unit = ? AND windowStart = ? ORDER BY revision DESC LIMIT 1`, scope);
  const latestUsage = id => db.get(`SELECT eventId, details FROM inferenceAttemptEvents
    WHERE attemptId = ? AND kind = 'usage' ORDER BY version DESC LIMIT 1`, [id]);

  function write(callback) { return writeReservation(db, callback); }

  function protectConnection(connectionId, organizationId, groupId) {
    const id = textId(connectionId, LABEL);
    return write(() => {
      const row = db.get("SELECT provider, authType FROM providerConnections WHERE id = ?", [id]);
      requireValue(row?.provider === "openai" && row.authType === "apikey", "unsupported_connection");
      const existing = findMode(id);
      requireValue(!existing || existing === mode, "modality_conflict");
      const at = timestamp(now());
      if (organizationId !== undefined) requireValue(quota.getConnectionBinding(organizationId, id, at), "unverified_binding");
      if (mode === "quota_guard" && organizationId !== undefined) {
        const row = guard.read(organizationId, groupId);
        requireValue(row?.basePolicyDigest === getPolicy(organizationId, groupId)?.digest && row, "guard_policy_unavailable");
      }
      if (mode === "quota_only") {
        requireValue(!db.get(`SELECT 1 FROM quotaConnectionBindings b WHERE b.connectionId=? AND (b.validTo IS NULL OR b.validTo>?) AND (
            EXISTS (SELECT 1 FROM quotaGuardPolicies g WHERE g.organizationId=b.organizationId) OR
            EXISTS (SELECT 1 FROM quotaConnectionBindings other
              JOIN quotaEnforcementConnections p ON p.connectionId=other.connectionId AND p.mode='quota_guard'
              WHERE other.organizationId=b.organizationId AND (other.validTo IS NULL OR other.validTo>?))
          ) LIMIT 1`,
        [id, at, at]), "modality_conflict");
      } else {
        const bindings = db.all(`SELECT DISTINCT organizationId FROM quotaConnectionBindings WHERE connectionId=?
          AND (validTo IS NULL OR validTo>?)`, [id, at]);
        requireValue(!bindings.some(binding => guard.hasStrictConnection(binding.organizationId, at)), "modality_conflict");
      }
      db.run("INSERT INTO quotaEnforcementConnections(connectionId,mode) VALUES (?,?) ON CONFLICT DO NOTHING", [id, mode]);
      assertQuotaCredentialAvailable(db, id, at);
    });
  }

  function configureQuota(organizationId, groupId, limit, safetyMargin) {
    const org = quota.getOrganization(organizationId);
    requireValue(org?.config.groups.some(group => group.id === groupId), "unclassified_scope");
    const groups = org.config.groups.map(group => group.id === groupId ? { ...group, limit } : group);
    if (org.config.safetyMargin !== safetyMargin || groups.some((group, i) => group.limit !== org.config.groups[i].limit)) {
      quota.putOrganization({ ...org, config: { ...org.config, groups, safetyMargin } });
    }
  }

  function getPolicy(organizationId, groupId) {
    const org = quota.getOrganization(organizationId);
    const config = org?.config;
    if (org?.provider !== "openai" || config.timeZone !== "UTC" || config.renewalTime !== "00:00") return null;
    const group = config.groups.find(item => item.id === groupId && item.unit === "tokens");
    if (!group) return null;
    const digest = createHash("sha256").update(JSON.stringify([config.renewalTime, config.timeZone,
      config.safetyMargin, config.groups])).digest("hex");
    const limit = BigInt(group.limit);
    return { digest, limit: limit - marginFor(limit, config.safetyMargin), config, group };
  }

  function getPolicyRevision({ organizationId, groupId }) {
    return getPolicy(textId(organizationId, LABEL), textId(groupId, LABEL))?.digest ?? null;
  }

  function publishEvidence(input) {
    requireValue(mode === "quota_only", "invalid_mode");
    fields(input, [...SCOPE, "revision", "evidenceId", "policyRevision", "validUntil", "status", "baseline", "untrackedUpperBound"]);
    const scope = readScope(input);
    const revision = timestamp(input.revision);
    const evidenceId = opaqueId(input.evidenceId);
    const validUntil = timestamp(input.validUntil);
    const status = input.status;
    requireValue(revision > 0 && validUntil > scope[3] && validUntil <= scope[3] + DAY);
    requireValue(status === "verified_bound" || status === "unknown");
    const baseline = status === "verified_bound" ? quantity(input.baseline) : null;
    const untracked = status === "verified_bound" ? quantity(input.untrackedUpperBound) : null;
    requireValue(status !== "unknown" || (input.baseline == null && input.untrackedUpperBound == null));
    return write(() => {
      const policy = getPolicy(scope[0], scope[1]);
      requireValue(policy && input.policyRevision === policy.digest, "policy_changed");
      const previous = findEvidence(scope);
      const next = { revision, evidenceId, validUntil, policyDigest: policy.digest, status, baseline, untrackedUpperBound: untracked };
      if (previous?.revision === revision) {
        requireValue(Object.entries(next).every(([field, value]) => previous[field] === value), "identity_conflict");
        return;
      }
      requireValue(!previous || previous.revision < revision, "stale_revision");
      db.run(`INSERT INTO quotaEnforcementEvidence
        (organizationId, groupId, unit, windowStart, revision, evidenceId, validUntil, policyDigest, status, baseline, untrackedUpperBound, publishedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [...scope, ...Object.values(next), timestamp(now())]);
    });
  }

  function context(attempt, submission, at) {
    if (attempt?.provider !== "openai" || attempt.route !== "chat_completions" ||
        attempt.operation !== "chat" || attempt.transport !== "http" || attempt.barrierCertified !== 1 ||
        !["primary", "retry", "fallback"].includes(attempt.purpose) ||
        attempt.closedAt !== null || attempt.state !== "prepared") return { reason: "unsupported_attempt" };
    if (submission.eligibility !== "allowed") return { reason: "ineligible_connection" };
    return submissionContext(attempt.connectionId, submission, at, attempt.epochId);
  }

  function submissionContext(connectionId, submission, at, epochId) {
    try {
      assertQuotaCredentialAvailable(db, connectionId, at);
    } catch (error) {
      if (!(error instanceof QuotaCredentialConflict)) throw error;
      return { reason: "quota_credential_conflict" };
    }
    const { binding, model } = submission;
    if (!binding) return { reason: "unverified_binding" };
    const connection = db.get("SELECT provider, authType, isActive FROM providerConnections WHERE id = ?", [connectionId]);
    const current = quota.getConnectionBinding(binding.organizationId, connectionId, at);
    if (connection?.provider !== "openai" || connection.authType !== "apikey" || connection.isActive !== 1 ||
        current?.validFrom !== binding.validFrom || current.apiKeyId !== binding.apiKeyId) return { reason: "unverified_binding" };
    const { groupId } = quota.classifyModel(binding.organizationId, model);
    const policy = getPolicy(binding.organizationId, groupId);
    if (!policy) return { reason: "unclassified_scope" };
    const start = getDay(at);
    if (submission[quantityField]?.windowStart !== start) {
      return { reason: mode === "quota_guard" ? "guard_estimate_unavailable" : "unbounded_submission" };
    }
    const scope = [binding.organizationId, groupId, "tokens", start];
    if (mode === "quota_guard") return { scope, policy, epochId, dispatchBefore: current.validTo ?? Infinity };
    if (guard.read(binding.organizationId, groupId)) return { reason: "modality_conflict" };
    const evidence = findEvidence(scope);
    if (evidence?.status !== "verified_bound" || evidence.publishedAt > at || evidence.validUntil <= at ||
        evidence.policyDigest !== policy.digest) {
      return { reason: "insufficient_evidence" };
    }
    const dispatchBefore = Math.min(evidence.validUntil, current.validTo ?? Infinity);
    return { scope, policy, evidence, dispatchBefore };
  }

  function readLedger(ctx) {
    const [organizationId, groupId, unit, start] = ctx.scope;
    if (db.get(`SELECT 1 FROM quotaEnforcementDecisions
      WHERE organizationId = ? AND unit = ? AND windowStart > ? AND state NOT IN ('released', 'denied') LIMIT 1`,
    [organizationId, unit, start])) return { reason: "clock_regressed" };
    const rows = db.all(`SELECT d.*, ${retainedSql("d.attemptId")} AS retained FROM quotaEnforcementDecisions d
      WHERE organizationId = ? AND unit = ? AND windowStart <= ? AND state NOT IN ('released', 'denied')
        AND (windowStart = ? OR state <> 'measured' OR usageEventId IS NOT (
          SELECT e.eventId FROM inferenceAttemptEvents e WHERE e.attemptId = d.attemptId AND e.kind = 'usage'
          ORDER BY e.version DESC LIMIT 1
        ))`, [organizationId, unit, start, start]);
    let used = 0n, observed = null, estimated = null, pending = 0n, retained = 0n;
    const identities = new Set();
    for (const row of rows) {
      if (row.windowStart !== start) {
        // An approved exposure keeps its own window and can also belong to the next one.
        if (row.state === "dispatch_possible" && row.retained) {
          identities.add(row.attemptId);
          if (row.groupId === groupId && carriesInto(row.windowStart, start)) {
            const amount = BigInt(commitment(row));
            estimated = (estimated ?? 0n) + amount;
            pending += amount;
            used += amount;
            retained += amount;
          }
          continue;
        }
        return { reason: "prior_window_unresolved" };
      }
      if (row.policyDigest !== ctx.policy.digest) return { reason: "policy_changed" };
      if (row.groupId !== groupId) continue;
      if (row.mode !== mode) return { reason: "modality_conflict" };
      identities.add(row.attemptId);
      const reserved = BigInt(commitment(row));
      const event = latestUsage(row.attemptId);
      const usage = event && JSON.parse(event.details);
      const lower = usage?.quality === "measured" ? measuredTokens(usage) : 0n;
      if (mode === "quota_only" && lower > reserved) return { reason: "bound_exceeded" };
      if (row.state === "measured") {
        if (event?.eventId !== row.usageEventId) return { reason: "usage_revision_pending" };
        const measured = BigInt(row.measured);
        observed = (observed ?? 0n) + measured;
        used += measured;
      } else {
        const commitmentAmount = lower > reserved ? lower : reserved;
        estimated = (estimated ?? 0n) + reserved;
        pending += commitmentAmount;
        if (row.state === "dispatch_possible" && row.retained) retained += commitmentAmount;
        used += commitmentAmount;
      }
    }
    if (mode === "quota_guard") {
      for (const row of db.all("SELECT attemptId FROM quotaEnforcementDecisions WHERE organizationId=? AND groupId=? AND unit=? AND windowStart=? AND state='released'", ctx.scope)) {
        identities.add(row.attemptId);
      }
    }
    return { used, identities, observed, estimated, pending, retained };
  }

  function inspectGuard({ organizationId, groupId }, at = now()) {
    requireValue(mode === "quota_guard", "invalid_mode");
    const start = getDay(at);
    const window = { start, end: start + DAY };
    const policy = getPolicy(organizationId, groupId);
    if (!policy) return { window, capacity: null, ledger: null, blockers: ["unclassified_scope"], coverage: "unknown" };
    const ctx = { scope: [organizationId, groupId, "tokens", start], policy };
    const ledger = readLedger(ctx);
    const diagnostics = guard.evaluate(ctx, null, at, { used: 0n, pending: 0n, identities: new Set(), ...ledger }, 0n, true);
    return {
      window, capacity: ledger.reason ? null : diagnostics.capacity ?? null,
      ledger: ledger.reason ? null : {
        observed: ledger.observed?.toString() ?? null,
        estimated: ledger.estimated?.toString() ?? null,
        pending: ledger.pending.toString(),
      },
      blockers: [...new Set([ledger.reason, diagnostics.reason, ...(diagnostics.result?.blockers ?? [])].filter(Boolean))],
      coverage: diagnostics.result?.quality?.local?.status ?? "unknown",
    };
  }

  /** Read-only room for a status, from the same ledger and usage rules as admission. */
  function inspectGuardCapacity({ organizationId, groupId, priorUsage = null, acceptedUsage = null }, at = now()) {
    requireValue(mode === "quota_guard", "invalid_mode");
    const policy = getPolicy(organizationId, groupId);
    if (!policy) return { reason: "unclassified_scope" };
    const ctx = { scope: [organizationId, groupId, "tokens", getDay(at)], policy };
    const ledger = readLedger(ctx);
    return ledger.reason ? { reason: ledger.reason } : guard.capacity(ctx, ledger, priorUsage, at, acceptedUsage);
  }

  // A policy may require every earlier submission of the organization to be
  // settled, or approved as retained exposure. The caller's own reservation is still 'reserved' here, and both
  // callers hold the writer lock, so at most one submission can pass.
  function hasUnsettledSubmission([organizationId, groupId]) {
    return Boolean(db.get(`SELECT 1 FROM quotaGuardPolicies p WHERE p.organizationId=? AND p.groupId=?
      AND json_extract(p.settings,'$.unresolvedBlocksDispatch')=1 AND EXISTS (SELECT 1 FROM quotaEnforcementDecisions d
        WHERE d.organizationId=p.organizationId AND d.state NOT IN ('released','denied','measured','reserved')
          AND NOT ${retainedSql("d.attemptId")})`,
    [organizationId, groupId]));
  }

  function evaluate(ctx, submission, at, additional) {
    if (ctx.reason) return { reason: ctx.reason };
    if (mode === "quota_guard" && hasUnsettledSubmission(ctx.scope)) return { reason: "unresolved_submission" };
    const ledger = readLedger(ctx);
    if (ledger.reason) return ledger;
    if (mode === "quota_guard") return guard.evaluate(ctx, submission, at, ledger, additional);
    const used = ledger.used + BigInt(ctx.evidence.baseline) + BigInt(ctx.evidence.untrackedUpperBound);
    return used + additional > ctx.policy.limit ? { reason: "quota_exhausted" } : {};
  }

  function inspectGuardSubmission({ connectionId, model, binding, estimate, epochId }) {
    requireValue(mode === "quota_guard" && coverageOwnerId, "invalid_mode");
    const submission = normalizeSubmission({ model, binding, estimate, eligibility: "allowed" }, mode);
    return (db.readTransaction ?? db.transaction).call(db, () => {
      const at = timestamp(now());
      if (findMode(connectionId) !== mode) return { reason: "modality_conflict" };
      const ctx = submissionContext(connectionId, submission, at, epochId);
      const decision = evaluate(ctx, submission, at, BigInt(submission.estimate?.tokens ?? "0"));
      return { reason: decision.reason ?? null, validUntil: Math.min(ctx.dispatchBefore ?? at, decision.validUntil ?? at) };
    });
  }

  function reserve(input) {
    const attemptId = opaqueId(input?.attemptId);
    const normalized = normalizeSubmission(input, mode);
    const serialized = JSON.stringify(normalized);
    return write(() => {
      const at = timestamp(now());
      const attempt = findAttempt(attemptId);
      requireValue(attempt?.connectionId, "attempt_unavailable");
      // Observation describes an unprotected connection. It grants no permit.
      const selectedMode = findMode(attempt.connectionId);
      if (!selectedMode && mode === "quota_only") return { state: "observation" };
      if (selectedMode !== mode) return { state: "denied", reason: "modality_conflict", replay: false };
      const previous = findDecision(attemptId);
      if (previous) {
        requireValue(previous.mode === mode && previous.submission === serialized, "identity_conflict");
        return { state: previous.state, reason: previous.reason, replay: true };
      }
      const ctx = context(attempt, normalized, at);
      const evaluated = evaluate(ctx, normalized, at, BigInt(normalized[quantityField]?.tokens ?? "0"));
      const reason = evaluated.reason ?? null;
      const [organizationId, groupId, unit, start] = ctx.scope ?? [null, null, null, null];
      const state = reason ? "denied" : "reserved";
      db.run(`INSERT INTO quotaEnforcementDecisions
        (attemptId, organizationId, groupId, unit, windowStart, policyDigest, evidenceId, submission, decidedAt, state, reason,
         mode, guardPolicyRevision, guardEvidenceRevision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [attemptId, organizationId, groupId, unit, start,
        ctx.policy?.digest ?? null, ctx.evidence?.evidenceId ?? null, serialized, at, state, reason,
        mode, evaluated.policyRevision ?? null, evaluated.evidenceRevision ?? null]);
      return { state, reason, replay: false };
    });
  }

  function arm(input) {
    fields(input, ["attemptId", "eventId", "credentialVersionId"]);
    const { attemptId, eventId, credentialVersionId } = input;
    opaqueId(attemptId);
    opaqueId(eventId);
    opaqueId(credentialVersionId);
    return write(() => {
      const row = findDecision(attemptId);
      if (row?.state !== "reserved" || row.mode !== mode) return { dispatch: false, reason: "reservation_unavailable" };
      const at = timestamp(now());
      if (row.decidedAt > at) return { dispatch: false, reason: "invalid_time_order" };
      const submission = JSON.parse(row.submission);
      if (submission.binding.credentialVersionId !== credentialVersionId) return { dispatch: false, reason: "credential_changed" };
      const attempt = findAttempt(attemptId);
      if (findMode(attempt.connectionId) !== mode) return { dispatch: false, reason: "modality_conflict" };
      if (isSubmissionCurrent(attempt.connectionId) !== true) return { dispatch: false, reason: "submission_changed" };
      const ctx = context(attempt, submission, at);
      if (ctx.reason) return { dispatch: false, reason: ctx.reason };
      if (mode === "quota_only" && ctx.evidence.evidenceId !== row.evidenceId) {
        return { dispatch: false, reason: "evidence_changed" };
      }
      const evaluated = evaluate(ctx, submission, at, 0n);
      if (evaluated.reason) return { dispatch: false, reason: evaluated.reason };
      const changed = mode === "quota_guard" &&
        (evaluated.policyRevision !== row.guardPolicyRevision || evaluated.evidenceRevision !== row.guardEvidenceRevision);
      const reason = changed ? "evidence_changed" : null;
      if (reason) return { dispatch: false, reason };
      const { organizationId, validFrom, evidenceId } = submission.binding;
      registry.markDispatchPossible({ attemptId, eventId, expectedVersion: attempt.version, sentModel: submission.model,
        binding: { status: "confirmed", organizationId, credentialVersionId, validFrom, evidenceId }, occurredAt: at, knownAt: at });
      db.run("UPDATE quotaEnforcementDecisions SET state = 'dispatch_possible' WHERE attemptId = ?", [attemptId]);
      return { dispatch: true, dispatchBefore: Math.min(ctx.dispatchBefore, evaluated.validUntil ?? Infinity) };
    });
  }

  function settle(input) {
    fields(input, ["attemptId", "attribution"]);
    const attemptId = opaqueId(input.attemptId);
    const attribution = input.attribution;
    if (attribution != null) {
      fields(attribution, ["windowStart", "usageEventId", "evidenceId"]);
      windowStart(attribution.windowStart);
      opaqueId(attribution.usageEventId);
      opaqueId(attribution.evidenceId);
    }
    return write(() => {
      const row = findDecision(attemptId);
      requireValue(row?.mode === mode && row.state !== "denied", "reservation_unavailable");
      const attempt = findAttempt(attemptId);
      if (row.state === "released") return { state: "released" };
      if (row.state === "reserved" && attempt.state === "not_sent" && attempt.dispatchAt === null && attempt.barrierCertified === 1) {
        db.run("UPDATE quotaEnforcementDecisions SET state = 'released' WHERE attemptId = ?", [attemptId]);
        return { state: "released" };
      }
      if (!["dispatch_possible", "measured"].includes(row.state) || !["closed", "uncertain"].includes(attempt.state)) {
        return { state: row.state, reason: "attempt_unresolved" };
      }
      const event = latestUsage(attemptId);
      const usage = event && JSON.parse(event.details);
      if (usage?.quality !== "measured" || usage.completeness !== "complete" || !attribution ||
          attribution.windowStart !== row.windowStart || event.eventId !== attribution.usageEventId) {
        return { state: row.state, reason: "usage_or_attribution_unknown" };
      }
      if (row.usageEventId === event.eventId) requireValue(row.attributionEvidenceId === attribution.evidenceId, "identity_conflict");
      const measured = measuredTokens(usage);
      db.run(`UPDATE quotaEnforcementDecisions SET state = 'measured', measured = ?, usageEventId = ?,
        attributionEvidenceId = ? WHERE attemptId = ?`, [String(measured), event.eventId, attribution.evidenceId, attemptId]);
      return { state: "measured", measured: String(measured), exceeded: measured > BigInt(commitment(row)) };
    });
  }

  function recordUsage(input) {
    const attemptId = opaqueId(input?.attemptId);
    const { event, row } = write(() => {
      const row = findDecision(attemptId);
      requireValue(row?.mode === mode && ["dispatch_possible", "measured"].includes(row.state), "reservation_unavailable");
      return { row, event: registry.recordUsage(input) };
    });
    const { details, eventId } = event;
    const reserved = commitment(row);
    if (details.quality === "measured" && measuredTokens(details) > BigInt(reserved)) {
      const { organizationId, groupId, unit, windowStart } = row;
      // Keep the measured event authoritative even if this audit write fails.
      const auditScope = mode === "quota_guard" ? "quotaGuardEstimateDeviations" : "quotaEnforcementViolations";
      write(() => db.run(`INSERT INTO kv(scope, key, value) VALUES (?, ?, ?)
        ON CONFLICT DO NOTHING`, [auditScope, `${attemptId}:${eventId}`, JSON.stringify({
        attemptId, eventId, organizationId, groupId, unit, windowStart, reserved, measured: String(measuredTokens(details)),
      })]));
    }
    return event;
  }

  return { protectConnection, inspectGuard, inspectGuardCapacity, inspectGuardSubmission, getPolicyRevision, publishEvidence, reserve, arm, recordUsage, settle,
    setGuardPolicy: guard.setGuardPolicy, acceptGuardRisk: guard.acceptGuardRisk, revokeGuardRisk: guard.revokeGuardRisk };
}
