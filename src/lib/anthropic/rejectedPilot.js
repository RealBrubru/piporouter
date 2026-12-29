import { ANTHROPIC_BUDGET_LIVE_EPOCH } from "../budget/budgetExecutionConstants.js";
import { writeReservation } from "../db/repos/reservationTransaction.js";
import { ANTHROPIC_COUNTED_MODEL, anthropicPilotWire, anthropicWireDigest } from "./countedPilot.js";

export const ANTHROPIC_PILOT_SCOPE = "anthropic-haiku-pilot";
const AUDIT = "anthropicPilotRejections";
const BILLING_POLICY = "https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage";
const POLICY_REVISION = "console-failed-requests-not-charged-v1";

function legacyWireDigest() {
  const { thinking, ...wire } = anthropicPilotWire();
  return anthropicWireDigest(JSON.stringify({ ...wire, inference_geo: "global", thinking }));
}

export function reconcileAnthropicPilotRejection(db, { attemptId, result, preflight, now = Date.now }) {
  return writeReservation(db, () => {
    const fail = () => ({ state: "unresolved", reason: "insufficient_provider_rejection_evidence" });
    const row = db.get(`SELECT c.*, a.dispatchAt, a.state AS attemptState, a.outcome, a.purpose, a.previousAttemptId,
      e.instrumentationVersion, e.barrierCertified, e.closedAt, e.gapAt, r.route
      FROM budgetCommitments c JOIN inferenceAttempts a ON a.id=c.attemptId
      JOIN inferenceCoverageEpochs e ON e.id=a.epochId JOIN inferenceRequests r ON r.id=a.requestId
      WHERE c.attemptId=? AND a.provider='anthropic'`, [attemptId]);
    if (db.get("SELECT 1 FROM inferenceCoverageEpochs WHERE closedAt IS NULL LIMIT 1")) return fail();
    if (!row || row.provider !== "anthropic" || row.model !== ANTHROPIC_COUNTED_MODEL || row.scopeId !== ANTHROPIC_PILOT_SCOPE ||
        !["dispatch_possible", "provider_rejected"].includes(row.state) || row.attemptState !== "closed" || row.outcome !== "provider_error" ||
        row.purpose !== "primary" || row.previousAttemptId != null || row.route !== "chat_completions" ||
        row.instrumentationVersion !== ANTHROPIC_BUDGET_LIVE_EPOCH || row.barrierCertified !== 1 ||
        row.gapAt !== null || row.closedAt === null || row.dispatchAt === null || !row.barrierEventId ||
        row.measured !== null || row.usageEventId !== null || row.attributionEvidenceId !== null) return fail();

    const events = db.all(`SELECT eventId, kind, occurredAt, details FROM inferenceAttemptEvents
      WHERE attemptId=? ORDER BY version`, [attemptId]);
    if (events.map(event => event.kind).join(",") !== "prepare,dispatch,acknowledge,finish") return fail();
    const [, barrier, acknowledge, finish] = events;
    const ack = JSON.parse(acknowledge.details);
    const receipt = ack.transportReceipt;
    const final = JSON.parse(finish.details);
    const price = JSON.parse(row.estimateInput).priceEvidence;
    const digest = result?.wireDigest;
    const correctedDigest = anthropicWireDigest(JSON.stringify(anthropicPilotWire()));
    const legacy = digest === legacyWireDigest();
    if (barrier.eventId !== row.barrierEventId || barrier.occurredAt !== row.dispatchAt ||
        JSON.parse(barrier.details).sentModel !== row.model || final.state !== "closed" || final.outcome !== "provider_error" ||
        acknowledge.occurredAt < row.dispatchAt || finish.occurredAt < acknowledge.occurredAt || row.closedAt < finish.occurredAt ||
        ack.source !== "transport" || ack.providerAccepted !== "unknown" || ack.httpStatus !== 400 ||
        ack.providerReceipt != null || ack.returnedModel !== null || receipt?.messageId !== null ||
        !/^req_[A-Za-z0-9_-]{1,140}$/.test(receipt?.requestId ?? "") || receipt.requestId !== result?.requestId ||
        (!legacy && (digest !== correctedDigest || receipt.upstreamError?.type !== "invalid_request_error" ||
          receipt.upstreamError.reason === "spend_limit")) ||
        (legacy && receipt.upstreamError != null) ||
        result.status !== 400 || result.errorCode !== "anthropic_upstream_error" || result.responseWasOK !== false ||
        result.measuredUsage !== null || result.creditsConsumed !== null || result.providerBilledNanoUsd !== null ||
        result.returnedModel !== null || result.possibleSubmissions !== 1 || result.commitment?.state !== "dispatch_possible" ||
        result.commitment.measured !== null || result.commitment.reserved !== row.reserved ||
        result.selectedModel !== row.model || result.tariffRevision !== row.tariffRevision ||
        preflight?.wireDigest !== digest || preflight.model !== row.model || preflight.tariffRevision !== row.tariffRevision ||
        preflight.expectedReservationNanoUsd !== row.reserved || !receipt.organizationId || !receipt.workspaceId ||
        preflight.organizationId !== receipt.organizationId || preflight.workspaceId !== receipt.workspaceId ||
        price?.endpoint !== "anthropic/messages" || preflight.observedAt !== price.observedAt ||
        preflight.validUntil !== price.validUntil || preflight.observedAt > row.dispatchAt || row.dispatchAt >= preflight.validUntil) return fail();

    if (db.get(`SELECT 1 FROM inferenceAttemptEvents WHERE attemptId<>? AND kind='acknowledge'
      AND json_extract(details, '$.transportReceipt.organizationId')=?
      AND json_extract(details, '$.transportReceipt.requestId')=? LIMIT 1`, [attemptId, receipt.organizationId, receipt.requestId])) return fail();

    const audit = {
      policyRevision: POLICY_REVISION, policySource: BILLING_POLICY, basis: legacy ? "documented_invalid_haiku_wire" : "provider_invalid_request",
      attemptId, barrierEventId: barrier.eventId, acknowledgmentEventId: acknowledge.eventId, finishEventId: finish.eventId,
      requestId: receipt.requestId, wireDigest: digest, httpStatus: 400, releasedNanoUsd: row.reserved,
      day: row.day, organizationId: receipt.organizationId, workspaceId: receipt.workspaceId,
      measuredUsage: null, providerReportedCharge: null,
    };
    const existing = db.get("SELECT value FROM kv WHERE scope=? AND key=?", [AUDIT, attemptId]);
    if (existing) {
      const { recordedAt, ...saved } = JSON.parse(existing.value);
      return row.state === "provider_rejected" && JSON.stringify(audit) === JSON.stringify(saved)
        ? { state: "released", replay: true, audit: { ...audit, recordedAt } } : fail();
    }
    if (row.state !== "dispatch_possible") return fail();
    const recordedAt = now();
    if (!Number.isSafeInteger(recordedAt) || recordedAt < Math.max(row.updatedAt, row.closedAt)) return fail();
    audit.recordedAt = recordedAt;
    db.run("INSERT INTO kv(scope,key,value) VALUES (?,?,?)", [AUDIT, attemptId, JSON.stringify(audit)]);
    db.run("UPDATE budgetCommitments SET state='provider_rejected', updatedAt=? WHERE attemptId=?", [recordedAt, attemptId]);
    return { state: "released", replay: false, audit };
  });
}

export function eligibleAnthropicPilotFollowup(db, attemptId, at) {
  const row = db.get(`SELECT c.day, c.barrierEventId, k.value FROM budgetCommitments c
    JOIN inferenceAttempts a ON a.id=c.attemptId JOIN kv k ON k.key=c.attemptId AND k.scope=?
    WHERE c.attemptId=? AND c.scopeId=? AND c.provider='anthropic' AND c.model=? AND c.state='provider_rejected'
      AND a.dispatchAt IS NOT NULL AND a.state='closed' AND a.outcome='provider_error'
      AND NOT EXISTS (SELECT 1 FROM inferenceAttemptEvents v WHERE v.attemptId=a.id AND v.kind='usage')`,
  [AUDIT, attemptId, ANTHROPIC_PILOT_SCOPE, ANTHROPIC_COUNTED_MODEL]);
  if (!row || row.day >= new Date(at).toISOString().slice(0, 10)) return false;
  const audit = JSON.parse(row.value);
  return audit.attemptId === attemptId && audit.policyRevision === POLICY_REVISION && audit.barrierEventId === row.barrierEventId &&
    !db.get("SELECT 1 FROM inferenceAttempts WHERE provider='anthropic' AND dispatchAt IS NOT NULL AND id<>? LIMIT 1", [attemptId]);
}
