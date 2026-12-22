import { randomUUID } from "node:crypto";
import { budgetCalendar } from "../budget/budget.js";
import { createAttemptRegistryRepository } from "../db/repos/attemptRegistryRepo.js";
import { createBudgetReservationRepository } from "../db/repos/budgetReservationRepo.js";
import { nanoUsd } from "../modelCatalog/openRouterCatalog.js";

const receiptEvent = (db, attemptId) => db.get(`SELECT eventId, occurredAt, details FROM inferenceAttemptEvents
  WHERE attemptId=? AND kind IN ('acknowledge','finish')
  AND json_extract(details, '$.providerReceipt.generationId') IS NOT NULL ORDER BY version DESC LIMIT 1`, [attemptId]);
const usageEvent = (db, attemptId) => db.get(`SELECT eventId, details FROM inferenceAttemptEvents WHERE attemptId=? AND kind='usage'
  ORDER BY version DESC LIMIT 1`, [attemptId]);
const readAttempt = (db, attemptId) => db.get(`SELECT a.connectionId, a.state, a.outcome, a.version, a.dispatchAt,
  b.model, b.day, b.state AS settlement, b.reserved, b.measured, b.estimateInput, b.barrierEventId,
  json_extract(p.configuration,'$.timeZone') AS timeZone
  FROM inferenceAttempts a JOIN budgetCommitments b ON b.attemptId=a.id
  JOIN budgetPolicies p ON p.scopeId=b.scopeId AND p.revision=b.policyRevision
  WHERE a.id=? AND b.provider='openrouter' AND a.dispatchAt IS NOT NULL`, [attemptId]);
const counts = ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens"];
const known = count => typeof count === "string" && /^(0|[1-9][0-9]{0,39})$/.test(count);

function reconcileEvidence(attempt, estimate, receipt, generation, usage, responseAt) {
  const scope = receipt.scope;
  // A legacy receipt or a header-only ID cannot prove the model and provider
  // behind the endpoint selected by the protected transport.
  if (!scope || !attempt.barrierEventId || scope.bindingRevision !== estimate.bindingRevision ||
      scope.endpoint !== estimate.priceEvidence?.endpoint || scope.model !== attempt.model) return "receipt_scope_unavailable";
  if (responseAt < attempt.dispatchAt || [attempt.dispatchAt, responseAt].some(at =>
    budgetCalendar(at, attempt.timeZone)?.day !== attempt.day)) return "generation_window_unverified";
  if (generation.model !== scope.model || generation.providerName !== scope.providerName || generation.byok !== false ||
      receipt.byok === true || generation.cancelled !== false ||
      !["stop", "length", "tool_calls"].includes(generation.finishReason)) return "generation_scope_unverified";
  const native = generation.nativeUsage;
  const reported = generation.reportedCostUsd;
  if (typeof reported !== "string" || reported.length > 80 || nanoUsd(reported) === null ||
      !known(native?.inputTokens) || !known(native?.outputTokens) ||
      counts.some(field => native[field] != null && !known(native[field])) ||
      (native.cachedInputTokens != null && BigInt(native.cachedInputTokens) > BigInt(native.inputTokens)) ||
      (native.reasoningTokens != null && BigInt(native.reasoningTokens) > BigInt(native.outputTokens))) return "generation_usage_or_cost_incomplete";
  if ((receipt.reportedCostUsd !== null && receipt.reportedCostUsd !== reported) ||
      counts.some(field => usage?.[field] != null && native[field] != null && usage[field] !== native[field])) {
    return "generation_evidence_conflict";
  }
  return null;
}

/** Read-only comparison by default. Apply only under the isolated writer lock. */
export async function reconcileOpenRouterGeneration(db, { attemptId, readGeneration, apply = false, now = Date.now }) {
  const attempt = readAttempt(db, attemptId);
  const result = { attemptId, settlement: attempt?.settlement ?? null };
  if (!attempt || !["closed", "uncertain"].includes(attempt.state)) return { ...result, state: "attempt_unavailable" };
  if (apply && attempt.settlement === "measured") return { ...result, state: "already_settled" };
  const event = receiptEvent(db, attemptId);
  if (!event) return { ...result, state: "generation_unknown" };
  const receipt = JSON.parse(event.details).providerReceipt;
  const estimate = JSON.parse(attempt.estimateInput);
  const localUsage = usageEvent(db, attemptId);
  const usage = localUsage ? JSON.parse(localUsage.details) : null;
  const generation = await readGeneration({ generationId: receipt.generationId, connectionId: attempt.connectionId,
    model: attempt.model, bindingRevision: estimate.bindingRevision, endpoint: estimate.priceEvidence?.endpoint });
  if (generation?.generationId !== receipt.generationId) return { ...result, state: "generation_mismatch" };
  const matches = (left, right) => left == null || right == null ? null : left === right;
  const compared = { ...result, state: "compared", generation, local: { requestedModel: attempt.model, usage,
    receipt, reservedNanoUsd: attempt.reserved, calculatedNanoUsd: attempt.measured, functionalOutcome: attempt.outcome },
    comparison: { reportedChargeMatches: matches(receipt.attributable ? receipt.reportedCostUsd : null, generation.reportedCostUsd),
      inputMatches: matches(usage?.inputTokens, generation.nativeUsage?.inputTokens),
      outputMatches: matches(usage?.outputTokens, generation.nativeUsage?.outputTokens) } };
  if (!apply || attempt.settlement !== "dispatch_possible") return compared;

  const reason = reconcileEvidence(attempt, estimate, receipt, generation, usage, event.occurredAt);
  if (reason) return { ...compared, state: "indeterminate", reason };
  const current = readAttempt(db, attemptId);
  if (current?.version !== attempt.version || current.settlement !== attempt.settlement) {
    return { ...compared, state: "attempt_changed" };
  }
  if (db.get(`SELECT 1 FROM inferenceAttemptEvents e JOIN inferenceAttempts a ON e.attemptId=a.id
    WHERE a.provider='openrouter' AND e.attemptId<>? AND e.kind IN ('acknowledge','finish','usage')
    AND json_extract(e.details,'$.providerReceipt.generationId')=? LIMIT 1`, [attemptId, receipt.generationId])) {
    return { ...compared, state: "indeterminate", reason: "generation_already_linked" };
  }

  // A failed settlement can be resumed after the usage event commits. Preserve
  // the same evidence ID and refuse conflicting administrative observations.
  let evidenceId = usage?.evidenceId;
  let recorded = localUsage;
  if (usage?.providerReceipt) {
    if (usage.providerReceipt.generationId !== receipt.generationId ||
        usage.providerReceipt.reportedCostUsd !== generation.reportedCostUsd ||
        counts.some(field => (usage[field] ?? null) !== (generation.nativeUsage[field] ?? null))) {
      return { ...compared, state: "indeterminate", reason: "generation_evidence_conflict" };
    }
  } else {
    const at = now();
    evidenceId = randomUUID();
    recorded = createAttemptRegistryRepository(db, { now }).recordUsage({
      attemptId, expectedVersion: current.version, eventId: randomUUID(), occurredAt: at, knownAt: at,
      usage: { quality: "measured", source: "provider", completeness: "complete", ...generation.nativeUsage, evidenceId },
      providerReceipt: { ...receipt, attributable: true, byok: false, measuredUsageComplete: true, reportedCostUsd: generation.reportedCostUsd },
    });
  }
  const settlement = createBudgetReservationRepository(db, { now }).settle({
    attemptId, attribution: { day: attempt.day, evidenceId, usageEventId: recorded.eventId },
  });
  return { ...compared, state: settlement.state === "measured" ? "reconciled" : "indeterminate",
    settlement: settlement.state, accounting: settlement };
}
