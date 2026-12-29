import { createOpenAiQuotaPilot } from "./openAiQuotaPilot.js";
import { estimateOpenAiGuardSubmission } from "./openAiGuardEstimate.js";
import { readOpenAiGuardBinding } from "./openAiGuardBinding.js";
import { prepareOpenAiSingleSend } from "./openAiSingleSend.js";

const DAY_MS = 86_400_000;

/** Internal candidate. No application route constructs it. */
export function createOpenAiGuardNativePilot({ db, connectionId, model, profile, instanceId, epochId,
  timeoutMs, loopbackOrigin, now = Date.now, requireIssuance = false }) {
  const estimateProfile = Object.freeze({ ...profile });
  return createOpenAiQuotaPilot({
    db, connectionId, model, now, instanceId, mode: "quota_guard", coverageEpochId: epochId,
    reviewedGuardResponses: requireIssuance, textProfile: estimateProfile,
    prepareTransport: () => prepareOpenAiSingleSend({ timeoutMs, loopbackOrigin }),
    attestSubmission: ({ body, submissionIdentity }) => {
      const at = now();
      const { status, binding, validUntil } = readOpenAiGuardBinding(db, { connectionId, model, at, requireIssuance });
      const result = estimateOpenAiGuardSubmission(body, estimateProfile, at);
      if (status !== "confirmed" || !result) return null;
      return { submissionIdentity, binding, estimate: result.estimate, validUntil };
    },
    attestUsage: ({ attemptId, usageEventId, expectedWindow }) => {
      const facts = db.get(`SELECT a.dispatchAt, e.occurredAt AS finishedAt
        FROM inferenceAttempts a JOIN inferenceAttemptEvents e ON e.attemptId=a.id AND e.kind='finish'
        WHERE a.id=? AND a.outcome='completed'`, [attemptId]);
      // Local attribution only. The complete response encloses the observed
      // inference in the same UTC day. No remote overlap evidence is emitted.
      if (!facts || facts.dispatchAt < expectedWindow || facts.finishedAt < facts.dispatchAt ||
          facts.finishedAt >= expectedWindow + DAY_MS) return null;
      return { windowStart: expectedWindow, evidenceId: usageEventId };
    },
  });
}
