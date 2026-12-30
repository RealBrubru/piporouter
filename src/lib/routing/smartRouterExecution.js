import { randomUUID } from "node:crypto";
import { createGuardAdmissionController } from "../quota/guardAdmissionController.js";
import { planSmartRoute } from "./smartRouter.js";
import { createSmartRouterSnapshotAdapter } from "./smartRouterSnapshot.js";
import { readSmartRouterPreferences } from "./smartRouterPreferences.js";

// Refusals that explain what the operator can do. Others keep the planner's own state.
const CAPACITY_ISSUES = new Set(["quota_exhausted", "shared_allowance_exhausted", "shared_usage_unavailable"]);
const refuse = (status, code) => Response.json({ error: { code } }, { status });

export function readFallbackPredecessor(db, requestId, connectionId, epochId) {
  return db.get(`SELECT a.id FROM inferenceAttempts a
    JOIN quotaEnforcementDecisions d ON d.attemptId=a.id AND d.mode='quota_guard'
    JOIN inferenceAttemptEvents e ON e.attemptId=a.id AND e.kind='finish'
    JOIN inferenceCoverageEpochs c ON c.id=a.epochId AND c.barrierCertified=1 AND c.closedAt IS NULL AND c.gapAt IS NULL
    WHERE a.requestId=? AND a.connectionId=? AND a.epochId=? AND a.state='not_sent'
    AND d.state IN ('released','denied') AND json_extract(e.details,'$.noSendEvidence')='before_transport_invocation'
    AND NOT EXISTS (SELECT 1 FROM inferenceAttempts prior WHERE prior.requestId=a.requestId AND prior.dispatchAt IS NOT NULL)`,
  [requestId, connectionId, epochId])?.id;
}

/** Explicitly constructed by the isolated CLI. Only native Quota Guard can execute here. */
export function createSmartRouterExecution({ expectedKeyId, strategy, priorityOrder, isGatewayCurrent = () => true,
  resumeAfterIdle = false, ...guard }) {
  if (typeof expectedKeyId !== "string" || !expectedKeyId) throw new TypeError("Pilot key identity is required");
  const fleet = guard.connectionIds != null ? new Set(guard.connectionIds) : null;
  const fixedOrder = priorityOrder == null ? null : [...priorityOrder];
  if (resumeAfterIdle && fleet?.size !== 1) throw new TypeError("Resuming after idle requires one isolated connection");
  const controller = createGuardAdmissionController({ ...guard, singleSubmission: !fleet });
  const adapter = createSmartRouterSnapshotAdapter(guard.db, { now: guard.now, guardController: controller,
    textProfile: guard.profile });
  const now = guard.now ?? Date.now;

  /** Plans one submission without reserving or sending anything. */
  async function prepare(request, tried) {
    let preferences;
    try {
      preferences = readSmartRouterPreferences(guard.db);
    } catch {
      return { refusal: refuse(503, "router_information_unavailable") };
    }
    const routing = {
      strategy: strategy ?? (fleet ? preferences.strategy : "quota_first"),
      priorityOrder: fixedOrder ?? (fleet ? preferences.priorityOrder : []),
      allowedModes: !fleet || preferences.allowedModes.includes("quota_guard") ? ["quota_guard"] : [],
      allowMonetarySpend: !fleet || preferences.allowMonetarySpend,
      zeroAdditionalChargesRequired: Boolean(fleet) && preferences.zeroAdditionalChargesRequired,
      allowColdStart: preferences.allowColdStart,
      allowStaleResume: resumeAfterIdle === true,
    };
    const result = await adapter.read(request.clone(), routing, expectedKeyId);
    if (!result.snapshot) {
      const status = ["direct_local_key_required", "local_key_policy_unavailable"].includes(result.reason) ? 401
        : result.reason === "unsupported_direct_request" ? 400 : 503;
      return { refusal: refuse(status, result.reason) };
    }
    const candidates = result.snapshot.candidates.filter(candidate => !tried.has(candidate.connectionId) &&
      (!fleet || (fleet.has(candidate.connectionId) && result.guardSelections.has(candidate.connectionId))));
    const plan = planSmartRoute({ ...result.snapshot, candidates });
    if (plan.state !== "planned") {
      const issue = fleet?.size === 1 && result.diagnostics.find(item => fleet.has(item.connectionId))?.issue;
      return { unplanned: refuse(403, CAPACITY_ISSUES.has(issue) ? issue : plan.state) };
    }
    const connectionId = plan.order[0];
    const selection = result.guardSelections.get(connectionId);
    if ((!fleet && connectionId !== guard.connectionId) || !selection || result.snapshot.request.model !== "openai/" + guard.model) {
      return { refusal: refuse(403, "smart_router_execution_selection_unavailable") };
    }
    return { connectionId, selection, preferences };
  }

  /** Whether a submission would be planned now. Admission checks everything again. */
  async function inspect(request) {
    const { refusal, unplanned } = await prepare(request, new Set());
    return refusal ?? unplanned ?? new Response(null, { status: 204 });
  }

  async function handle(request, isApproved) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
      return refuse(404, "smart_router_execution_route_unavailable");
    }
    const context = fleet ? { requestId: randomUUID(), receivedAt: now() } : undefined;
    const tried = new Set();
    let previousResponse, firstEpoch;
    while (!request.signal.aborted) {
      const { refusal, unplanned, connectionId, selection, preferences } = await prepare(request, tried);
      if (refusal) return refusal;
      if (unplanned) return previousResponse ?? unplanned;
      if (firstEpoch && firstEpoch !== selection.epochId) return refuse(403, "smart_router_execution_selection_unavailable");

      firstEpoch = selection.epochId;
      const response = await controller.handle(request.clone(), {
        connectionId, epochId: selection.epochId, requestContext: context,
        isCurrent(body) {
          try {
            // The barrier calls this inside the transaction that marks dispatch possible.
            if (isApproved && !isApproved()) return "automatic_routing_not_approved";
            const current = readSmartRouterPreferences(guard.db);
            return isGatewayCurrent() && current.revision === preferences.revision && current.allowColdStart === preferences.allowColdStart &&
              selection.isCurrent(body);
          } catch {
            return false;
          }
        },
      });
      if (!fleet || response.ok || request.signal.aborted) return response;
      try {
        const predecessor = readFallbackPredecessor(guard.db, context.requestId, connectionId, firstEpoch);
        if (!predecessor) return response;
        context.previousAttemptId = predecessor;
      } catch {
        return response;
      }
      previousResponse = response;
      tried.add(connectionId);
    }
    return previousResponse ?? refuse(499, "smart_router_execution_cancelled");
  }

  return { stage: controller.stage, close: controller.close, handle, inspect };
}
