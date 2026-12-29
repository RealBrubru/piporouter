import { randomUUID } from "node:crypto";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { getModelLockKey, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { createBudgetExecutionBindings, createBudgetSimulationBindings, BUDGET_BINDINGS_SCOPE } from "../budget/budgetSimulationBindings.js";
import { BUDGET_EXECUTION_BINDINGS_SCOPE, BUDGET_NATIVE_LIVE_EPOCH } from "../budget/budgetExecutionConstants.js";
import { estimateOpenAiBudgetUsage } from "../budget/openAiBudgetEstimate.js";
import { readOpenAiResourceEconomics } from "../cost/resourceEconomics.js";
import { parseJson } from "../db/helpers/jsonCol.js";
import { readApiKeyByKey } from "../db/repos/apiKeysRepo.js";
import { createBudgetReservationRepository } from "../db/repos/budgetReservationRepo.js";
import { createQuotaEnforcementRepository } from "../db/repos/quotaEnforcementRepo.js";
import { assertQuotaCredentialAvailable } from "../db/repos/quotaCredentialIdentity.js";
import { readOpenAiGuardBinding } from "../quota/openAiGuardBinding.js";
import { estimateOpenAiGuardSubmission } from "../quota/openAiGuardEstimate.js";
import { allowsDirectOpenAiModel, hasProtectedOpenAiAuth, isDirectOpenAiConnection, isOpenAiModelShadowed, prepareOpenAiDirectBody, textRequestOptions, validTextRequest } from "../quota/openAiProtectedRequest.js";
import { readGuardPlanningOwner } from "../quota/guardAdmissionController.js";
import { GUARD_NATIVE_LIVE_EPOCH } from "../quota/quotaGuardCoverage.js";
import { isProtectedChatRoute } from "@/sse/services/connectionEligibility.js";
import { extractClientApiKey } from "@/shared/utils/clientApiKey.js";
import { assessSmartRouterAvailability } from "./smartRouter.js";

const MODEL = /^openai\/(?!sk-|gh[pousr]_|github_pat_)[a-z0-9][a-z0-9_.:-]{0,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AVAILABILITY_MAX_AGE = 5 * 60 * 1000;
const DAY = 86_400_000;
const MAX_BODY_BYTES = 65_536;
const STRATEGIES = ["priority_order", "quota_first", "lowest_estimated_cost"];
const MODES = ["observation", "quota_only", "quota_guard", "budget_manager"];
const executor = new DefaultExecutor("openai");

const unavailable = reason => ({ status: "unavailable", reason, snapshot: null, diagnostics: [] });
const readOnly = db => (db.readTransaction ?? db.transaction).bind(db);

async function readBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return parseJson(Buffer.concat(chunks).toString("utf8"));
    size += chunk.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(chunk.value);
  }
}

const unknownAvailability = reason => ({ status: "unknown", source: "unknown", reason });

function connectionAvailability(db, row, data, model, at, includeGuard = false, budgetRevision = null) {
  const markedUnavailable = ["error", "unavailable", "expired"].includes(data.testStatus);
  const negativeStatus = { status: "unavailable", source: "connection_status" };
  const updated = Date.parse(row.updatedAt);
  if (!Number.isSafeInteger(updated) || updated > at) {
    return markedUnavailable ? negativeStatus : unknownAvailability("incompatible");
  }
  // Native HTTPS evidence belongs to the verified credential version. Loopback
  // and editable connection metadata cannot establish availability.
  try {
    const credentialVersion = includeGuard
      ? readOpenAiGuardBinding(db, { connectionId: row.id, model, at, requireIssuance: true }).binding?.credentialVersionId
      : null;
    const readLatest = earliestDispatch => db.all(`SELECT response.occurredAt AS observedAt, MAX(a.dispatchAt) AS dispatchAt,
        CASE WHEN json_type(response.details,'$.httpStatus')='integer'
          AND json_extract(response.details,'$.httpStatus') BETWEEN 100 AND 599
        THEN json_extract(response.details,'$.httpStatus') BETWEEN 200 AND 299 END AS succeeded
      FROM inferenceAttempts a JOIN inferenceCoverageEpochs e ON e.id=a.epochId
      JOIN inferenceAttemptEvents dispatch ON dispatch.attemptId=a.id AND dispatch.kind='dispatch'
      JOIN inferenceAttemptEvents response ON response.attemptId=a.id AND response.kind='acknowledge'
      WHERE a.connectionId=? AND a.provider='openai' AND a.dispatchAt>=? AND a.dispatchAt<=?
        AND (e.instrumentationVersion='openai-direct-v3' OR
          (e.instrumentationVersion=? AND e.barrierCertified=1 AND json_extract(dispatch.details,'$.binding.credentialVersionId')=?) OR
          (e.instrumentationVersion=? AND e.barrierCertified=1 AND EXISTS (
            SELECT 1 FROM budgetCommitments b WHERE b.attemptId=a.id AND b.barrierEventId=dispatch.eventId
              AND json_extract(b.estimateInput,'$.bindingRevision')=?)))
        AND e.route='chat_completions' AND e.operation='chat' AND e.transport='http'
        AND json_extract(dispatch.details,'$.sentModel')=? AND dispatch.recordedAt<=?
        AND response.occurredAt<=? AND response.recordedAt<=?
      GROUP BY response.occurredAt, succeeded
      ORDER BY response.occurredAt DESC, succeeded LIMIT 2`,
    [row.id, earliestDispatch, at, GUARD_NATIVE_LIVE_EPOCH, credentialVersion ?? null, BUDGET_NATIVE_LIVE_EPOCH, budgetRevision, model, at, at, at]);
    const observations = readLatest(updated);
    const observation = observations[0];
    if (!observation) {
      if (markedUnavailable) return negativeStatus;
      // History outside the trusted query is different from an empty history.
      const prior = db.get(`SELECT 1 FROM inferenceAttempts a WHERE a.connectionId=? AND
        (a.dispatchAt IS NOT NULL OR EXISTS (SELECT 1 FROM inferenceAttemptEvents e
          WHERE e.attemptId=a.id AND e.kind IN ('dispatch','acknowledge'))) LIMIT 1`, [row.id]) ||
        db.get("SELECT 1 FROM usageHistory WHERE connectionId=? LIMIT 1", [row.id]) ||
        data.lastUsedAt || data.lastError || data.lastErrorAt || (data.testStatus && data.testStatus !== "unknown");
      return unknownAvailability(prior ? "incompatible" : "no_observation");
    }
    const { observedAt } = observation;
    if (markedUnavailable) return { ...negativeStatus, observedAt };

    // A slow response from an older submission can arrive after a recent one.
    const cutoff = at - AVAILABILITY_MAX_AGE;
    const current = observation.dispatchAt < cutoff && observedAt > cutoff
      ? readLatest(Math.max(updated, cutoff)) : observations;
    const [fresh, peer] = current;
    const valid = fact => (fact.succeeded === 0 || fact.succeeded === 1) &&
      Number.isSafeInteger(fact.dispatchAt) && Number.isSafeInteger(fact.observedAt) && fact.dispatchAt <= fact.observedAt;
    if ((fresh && !valid(fresh)) || !valid(observation)) return unknownAvailability("incompatible");
    if (fresh && peer?.observedAt === fresh.observedAt) {
      if (!valid(peer)) return unknownAvailability("incompatible");
      if (peer.succeeded !== fresh.succeeded) return { ...unknownAvailability("conflicting"), observedAt: fresh.observedAt };
    }
    if (!fresh || fresh.dispatchAt < cutoff || fresh.observedAt <= cutoff) {
      const [latest, sameTime] = fresh ? current : observations;
      return { status: "stale", source: "direct_response", observedAt,
        lastSucceeded: latest.succeeded === 1 && !(sameTime?.observedAt === latest.observedAt && sameTime.succeeded !== 1) };
    }
    return { status: fresh.succeeded ? "available" : "unavailable", source: "direct_response",
      observedAt: fresh.observedAt, validUntil: fresh.observedAt + AVAILABILITY_MAX_AGE };
  } catch {
    return markedUnavailable ? negativeStatus : unknownAvailability("read_failed");
  }
}

function cooldown(data, model) {
  const expiries = [data[getModelLockKey(model)], data[MODEL_LOCK_ALL], data.rateLimitedUntil].filter(value => value != null && value !== "");
  if (!expiries.length) return null;
  const times = expiries.map(value => typeof value === "string" ? Date.parse(value) : NaN);
  return times.every(value => Number.isSafeInteger(value) && value >= 0) ? Math.max(...times) : undefined;
}

function protectedSelectionCurrent(db, { key, keyId, connectionId, model, at, allowColdStart, budgetBindings, budgetRevision, allowStaleResume }) {
  const record = readApiKeyByKey(db, key);
  if (!record?.isActive || record.id !== keyId || !record.access?.restricted || record.access.allow.length !== 1 ||
      !allowsDirectOpenAiModel(record, "openai/" + model) ||
      record.connectionPolicy.mode !== "restricted" || !record.connectionPolicy.connectionIds.includes(connectionId) ||
      isOpenAiModelShadowed(db, model)) return false;
  const row = db.get(`SELECT c.id,c.data,c.updatedAt,p.mode FROM providerConnections c
    LEFT JOIN quotaEnforcementConnections p ON p.connectionId=c.id
    WHERE c.id=? AND c.provider='openai' AND c.authType='apikey' AND c.isActive=1`, [connectionId]);
  const data = parseJson(row?.data);
  if (!row || !isDirectOpenAiConnection(data)) return false;
  if (budgetBindings) {
    if (row.mode || budgetBindings.resolve(connectionId, model, at).revision !== budgetRevision) return false;
  } else if (row.mode !== "quota_guard" || db.get("SELECT 1 FROM kv WHERE scope IN (?,?) AND key=?",
    [BUDGET_BINDINGS_SCOPE, BUDGET_EXECUTION_BINDINGS_SCOPE, connectionId + "/" + model])) return false;
  const lockedUntil = cooldown(data, model);
  const observation = connectionAvailability(db, row, data, model, at, !budgetBindings, budgetRevision ?? null);
  const resume = allowStaleResume === true && !budgetBindings && observation.status === "stale";
  return (lockedUntil === null || lockedUntil <= at) && !(resume && unresolvedSubmission(db, connectionId)) &&
    assessSmartRouterAvailability(observation, allowColdStart, at, resume).reason === null;
}

// An unresolved submission of the same financial scope forbids resuming.
function unresolvedSubmission(db, connectionId) {
  return Boolean(db.get(`SELECT 1 FROM quotaEnforcementDecisions d
    JOIN quotaConnectionBindings b ON b.organizationId=d.organizationId
    WHERE b.connectionId=? AND d.state NOT IN ('released','denied','measured','reserved') LIMIT 1`, [connectionId]));
}

function readGuard(db, controller, row, model, body, at) {
  const identity = readOpenAiGuardBinding(db, { connectionId: row.id, model, at, requireIssuance: true });
  if (identity.status !== "confirmed") return { issue: "guard_binding_unverified" };
  const { binding, groupId } = identity;
  const scope = { organizationId: binding.organizationId, groupId, unit: "tokens" };
  const window = Math.floor(at / DAY) * DAY;
  const settings = parseJson(db.get("SELECT settings FROM quotaGuardPolicies WHERE organizationId=? AND groupId=?",
    [scope.organizationId, groupId])?.settings);
  const source = settings?.source === "local_only" ? "local_cap" : settings?.source === "reconciled" ? "reconciled_quota" : null;
  if (!source) return { issue: "guard_policy_unavailable" };
  const evidence = { quality: "estimated", source, externalUnreported: "unknown" };
  const estimate = estimateOpenAiGuardSubmission(body, settings.estimator, at);
  if (!estimate) return { evidence, issue: "guard_estimate_unavailable" };
  const owner = readGuardPlanningOwner(controller, { db, connectionId: row.id, model, at });
  if (!owner) return { evidence, issue: "guard_coverage_unavailable" };
  const repository = createQuotaEnforcementRepository(db, { now: () => at, mode: "quota_guard", coverageOwnerId: owner.ownerId });
  const view = repository.inspectGuardSubmission({ connectionId: row.id, model, binding, estimate: estimate.estimate, epochId: owner.epochId });
  const issue = view.reason;
  return { evidence: { ...evidence, status: issue === "quota_exhausted" ? "exhausted" : issue ? "unknown" : "fits",
    riskAcceptance: !issue || issue === "quota_exhausted" ? "valid" : "unknown",
    validUntil: issue ? window + DAY : Math.min(view.validUntil, identity.validUntil ?? Infinity) },
    issue, epochId: owner.epochId };
}

function readBudget(db, bindings, row, model, body, at, live = false) {
  const evidence = { quality: "estimated", source: "local_budget", externalUnreported: "unknown" };
  if (!bindings) return { evidence, issue: "budget_verification_unavailable" };
  const assignment = bindings.resolve(row.id, model, at);
  if (assignment.reason) return { evidence, issue: assignment.reason };
  evidence.riskAcceptance = "valid";
  const estimate = estimateOpenAiBudgetUsage(body, assignment.profile, assignment.tariff, at);
  if (!estimate.usage) return { evidence, issue: estimate.reason };
  const repository = createBudgetReservationRepository(db, { now: () => at });
  const view = repository.inspectSubmission({ scopeId: assignment.scopeId, model, tariffRevision: assignment.tariff.revision, usage: estimate.usage, previewOpening: live });
  return { evidence: { ...evidence, status: view.fits === true && view.state === "available" ? "fits" : view.state === "limited" ? "exhausted" : "unknown" },
    issue: view.reasons[0] ?? null, amount: view.estimatedAmount, padding: assignment.profile.inputPaddingPercent, bindingRevision: assignment.revision };
}

export function createSmartRouterSnapshotAdapter(db, { now = Date.now, budgetProofKey, budgetExecutionProofKey,
  guardController, includeEconomics = false, textProfile } = {}) {
  const bindings = budgetProofKey == null ? null : createBudgetSimulationBindings(db, { proofKey: budgetProofKey, now });

  const liveBindings = budgetExecutionProofKey == null ? null : createBudgetExecutionBindings(db, { proofKey: budgetExecutionProofKey, now });

  // Routing is a server-owned policy, never inference JSON.
  async function read(request, { strategy, priorityOrder = [], allowedModes, allowMonetarySpend, zeroAdditionalChargesRequired, allowColdStart = false, allowStaleResume = false } = {}, expectedKeyId) {
    if (!STRATEGIES.includes(strategy) || typeof allowMonetarySpend !== "boolean" ||
        typeof zeroAdditionalChargesRequired !== "boolean" || typeof allowColdStart !== "boolean" || !Array.isArray(allowedModes) ||
        ![...allowedModes].every(mode => MODES.includes(mode)) || !Array.isArray(priorityOrder) ||
        ![...priorityOrder].every(id => typeof id === "string" && UUID.test(id)) ||
        new Set(priorityOrder).size !== priorityOrder.length) return unavailable("invalid_routing_policy");
    if (!request || !isProtectedChatRoute(request) || !hasProtectedOpenAiAuth(request)) return unavailable("direct_local_key_required");
    if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? "")) return unavailable("unsupported_direct_request");
    const body = await readBody(request).catch(() => null);
    if (typeof body?.model !== "string" || !MODEL.test(body.model) || !validTextRequest(body, body.model, textRequestOptions(textProfile))) {
      return unavailable("unsupported_direct_request");
    }
    const canonical = body.model;
    const model = canonical.slice("openai/".length);
    const final = prepareOpenAiDirectBody(executor, model, body, {}, textProfile);
    if (!validTextRequest(final, model, textRequestOptions(textProfile))) return unavailable("unsupported_direct_request");
    const serialized = JSON.stringify(final);
    // This key identifies one evaluation of the exact final body. It contains no
    // content or digest of the request and is never returned by the planner.
    const comparisonKey = randomUUID();

    try {
      return readOnly(db)(() => {
        const key = extractClientApiKey(request);
        const record = readApiKeyByKey(db, key);
        if (!record?.isActive || (expectedKeyId && record.id !== expectedKeyId) || record.connectionPolicy.mode === "invalid") return unavailable("local_key_policy_unavailable");
        if (isOpenAiModelShadowed(db, model)) return unavailable("unsupported_direct_model");
        const at = now();
        if (!Number.isSafeInteger(at) || at < 0 || at >= Number.MAX_SAFE_INTEGER - DAY) return unavailable("invalid_snapshot_time");
        const modelAllowed = allowsDirectOpenAiModel(record, canonical);
        const restricted = record.connectionPolicy.mode === "restricted";
        const connectionFilter = restricted ? JSON.stringify(record.connectionPolicy.connectionIds) : null;
        const rows = !modelAllowed ? [] : db.all(`SELECT c.id,c.isActive,c.data,c.updatedAt,p.mode,b.key AS budgetAssignment,l.key AS liveBudgetAssignment
          FROM providerConnections c LEFT JOIN quotaEnforcementConnections p ON p.connectionId=c.id
          LEFT JOIN kv b ON b.scope=? AND b.key=c.id||'/'||?
          LEFT JOIN kv l ON l.scope=? AND l.key=c.id||'/'||?
          WHERE c.provider='openai' AND c.authType='apikey'
            AND (? IS NULL OR c.id IN (SELECT value FROM json_each(?))) ORDER BY c.id`,
        [BUDGET_BINDINGS_SCOPE, model, BUDGET_EXECUTION_BINDINGS_SCOPE, model, connectionFilter, connectionFilter]).filter(row => UUID.test(row.id));
        const access = { models: modelAllowed ? [canonical] : [], connectionIds: rows.map(row => row.id) };
        const candidates = [];
        const diagnostics = [];
        const quotes = new Map();
        const guardSelections = new Map();
        const budgetSelections = new Map();

        for (const row of rows) {
          const data = parseJson(row.data) ?? {};
          const direct = isDirectOpenAiConnection(data);
          const mode = row.mode ?? (row.budgetAssignment || row.liveBudgetAssignment ? "budget_manager" : "observation");
          const item = { connectionId: row.id, model: canonical, provider: "openai", path: direct ? "direct" : "unsupported",
            active: row.isActive === 1, mode, cooldownUntil: cooldown(data, model), availability: { status: "unknown" },
            operationalPath: mode === "budget_manager" && !row.liveBudgetAssignment ? "simulated_only" : "unsupported" };
          let facts = {};
          if (direct && !item.active) item.availability = connectionAvailability(db, row, data, model, at);
          if (direct && item.active) {
            try {
              assertQuotaCredentialAvailable(db, row.id, at);
              item.availability = connectionAvailability(db, row, data, model, at, Boolean(guardController) && mode === "quota_guard");
              if (mode === "observation") item.operationalPath = "ready_for_revalidation";
              else if (row.mode && (row.budgetAssignment || row.liveBudgetAssignment)) {
                item.path = "unsupported";
                facts.issue = "protection_mode_conflict";
              } else if (!restricted) facts.issue = "restricted_local_key_required";
              else if (mode === "quota_only") facts.issue = "strict_submission_bound_unavailable";
              else if (mode === "quota_guard") facts = readGuard(db, guardController, row, model, serialized, at);
              else if (mode === "budget_manager") {
                if (row.liveBudgetAssignment && liveBindings) {
                  facts = readBudget(db, liveBindings, row, model, serialized, at, true);
                  if (facts.bindingRevision) {
                    item.availability = connectionAvailability(db, row, data, model, at, false, facts.bindingRevision);
                    item.operationalPath = "ready_for_revalidation";
                  }
                } else if (!liveBindings && !row.liveBudgetAssignment) facts = readBudget(db, bindings, row, model, serialized, at);
                else facts.issue = "budget_execution_acceptance_required";
              }
            } catch (error) {
              if (error?.code !== "QUOTA_CREDENTIAL_CONFLICT") throw error;
              item.path = "unsupported";
              item.operationalPath = "unsupported";
              facts.issue = "quota_credential_conflict";
            }
          }
          if (allowStaleResume && item.availability.status === "stale" && unresolvedSubmission(db, row.id)) {
            item.availability = { ...item.availability, lastSucceeded: false };
          }
          if (facts.evidence) {
            item.financial = { connectionId: row.id, model: canonical, mode, comparisonKey, status: "unknown",
              observedAt: at, validUntil: at + 1, ...facts.evidence };
          }
          if (facts.amount != null) quotes.set(row.id, { amount: facts.amount, padding: facts.padding });
          if ((facts.epochId || (liveBindings && facts.bindingRevision)) && !facts.issue) {
            const isCurrent = body => body === serialized && protectedSelectionCurrent(db, {
              key, keyId: record.id, connectionId: row.id, model, at: now(),
              allowColdStart: assessSmartRouterAvailability(item.availability, allowColdStart, at).coldStart === "allowed",
              budgetBindings: facts.epochId ? null : liveBindings, budgetRevision: facts.bindingRevision,
              allowStaleResume: Boolean(facts.epochId) && allowStaleResume,
            });
            if (facts.epochId) guardSelections.set(row.id, { epochId: facts.epochId, isCurrent });
            else budgetSelections.set(row.id, { isCurrent });
          }
          diagnostics.push({ connectionId: row.id, issue: facts.issue ?? null,
            externalUnreported: facts.evidence?.externalUnreported ?? "unknown" });
          candidates.push(item);
        }

        for (const item of candidates) {
          const quote = quotes.get(item.connectionId);
          if (quote) item.cost = { connectionId: item.connectionId, model: canonical, basis: "estimated", currency: "USD",
            comparisonKey, estimateGroup: quote.padding, amount: quote.amount, observedAt: at, validUntil: at + 1 };
        }

        const policy = { allowedModes: [...allowedModes], allowMonetarySpend, zeroAdditionalChargesRequired, allowColdStart,
          ...(allowStaleResume ? { allowStaleResume: true } : {}) };
        const snapshot = { strategy, evaluatedAt: at, priorityOrder: priorityOrder.filter(id => access.connectionIds.includes(id)),
          request: { model: canonical, access, comparisonKey, policy }, candidates };
        const result = { status: "available", reason: modelAllowed ? null : "model_not_authorized", diagnostics, snapshot };
        if (guardController) result.guardSelections = guardSelections;
        if (liveBindings) result.budgetSelections = budgetSelections;
        if (includeEconomics && modelAllowed) {
          const economics = new Map();
          for (const { connectionId, model, path } of candidates) {
            try {
              economics.set(connectionId, readOpenAiResourceEconomics(db, { connectionId, model, path, at,
                estimatedAmountNanoUsd: quotes.get(connectionId)?.amount }));
            } catch {
              economics.set(connectionId, { status: "unknown", reason: "economic_evidence_unavailable" });
            }
          }
          result.economics = economics;
        }
        return result;
      });
    } catch {
      return unavailable("snapshot_evidence_unavailable");
    }
  }

  return { read };
}
