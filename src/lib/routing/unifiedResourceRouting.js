import { randomUUID } from "node:crypto";
import { assertQuotaEnforcementStorage } from "../db/repos/reservationTransaction.js";
import { createGuardAdmissionController } from "../quota/guardAdmissionController.js";
import { claimGuardPilotOwner } from "../quota/guardPilotFiles.js";
import { readGuardCoverageInventory } from "../quota/quotaGuardCoverage.js";
import { openBudgetExecutionEpoch } from "./budgetManagerExecution.js";
import { planSmartRoute } from "./smartRouter.js";
import { readFallbackPredecessor } from "./smartRouterExecution.js";
import { readSmartRouterPreferences, validId } from "./smartRouterPreferences.js";
import { createSmartRouterSnapshotAdapter } from "./smartRouterSnapshot.js";

const refuse = (status, code) => Response.json({ error: { code } }, { status });

/** Explicit isolated owner. Its spending-transition setting is fixed at startup. */
export function createUnifiedResourceRouting({ db, expectedKeyId, guardConnectionIds, budgetConnectionIds,
  model, profile, budgetProofKey, allowBudgetTransition = false, now = Date.now, timeoutMs, loopbackOrigin, isGatewayCurrent = () => true, resealBeforeWindow = false }) {
  const ids = [...guardConnectionIds, ...budgetConnectionIds];
  if (!expectedKeyId || !guardConnectionIds.length || !budgetConnectionIds.length || ids.length > 8 ||
      !ids.every(validId) || new Set(ids).size !== ids.length || typeof allowBudgetTransition !== "boolean") {
    throw new TypeError("Invalid isolated unified routing inventory");
  }
  const guards = [...guardConnectionIds];
  const budgets = new Set(budgetConnectionIds);
  const budget = { connectionIds: [...budgets], model };
  const inventory = at => {
    const organization = db.get(`SELECT organizationId FROM quotaConnectionBindings
      WHERE connectionId=? AND validFrom<=? AND (validTo IS NULL OR validTo>?)`, [guards[0], at, at]);
    return organization && readGuardCoverageInventory(db, organization.organizationId, at, guards, budget);
  };
  assertQuotaEnforcementStorage(db);
  const file = db.all("PRAGMA database_list").find(row => row.name === "main")?.file;
  const release = claimGuardPilotOwner(file);
  const ownerId = randomUUID();
  const pending = new Set();
  let closing, window, staging;
  let controller, engine, adapter;
  try {
    if (!inventory(now())) throw new Error("unified_inventory_unverified_or_shared");
    controller = createGuardAdmissionController({ db, model, profile, now, timeoutMs, loopbackOrigin, connectionIds: guards,
      budget, sharedOwnerId: ownerId, resealBeforeWindow });
    adapter = createSmartRouterSnapshotAdapter(db, { now, guardController: controller, budgetExecutionProofKey: budgetProofKey });
    engine = openBudgetExecutionEpoch({ db, connectionIds: budget.connectionIds, model, proofKey: budgetProofKey,
      instanceId: ownerId, now, timeoutMs, loopbackOrigin });
  } catch (error) {
    release();
    throw error;
  }

  async function stage(windowStart) {
    if (staging || closing) throw new Error("admission_transition_in_progress");
    window = undefined;
    staging = (async () => {
      await Promise.allSettled(pending);
      if (closing) throw new Error("admission_transition_in_progress");
      window = await controller.stage(windowStart);
      return window;
    })();
    try { return await staging; }
    finally { staging = undefined; }
  }

  async function route(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
      return refuse(404, "unified_execution_route_unavailable");
    }
    // A request may advance only on durable no-send evidence. Never issue a second request ID on fallback.
    const context = { requestId: randomUUID(), receivedAt: now() };
    const admission = window;
    const initialInventory = inventory(context.receivedAt);
    if (!admission || !initialInventory) return refuse(503, "unified_execution_unavailable");
    const preferences = readSmartRouterPreferences(db);
    const allowedModes = preferences.allowedModes.filter(mode => mode === "quota_guard" ||
      (mode === "budget_manager" && allowBudgetTransition));
    const routing = { ...preferences, allowedModes };
    const tried = new Set();
    let previous, firstEpoch, predecessorConnection;
    const hasNoSendPredecessor = () => !context.previousAttemptId ||
      readFallbackPredecessor(db, context.requestId, predecessorConnection, firstEpoch) === context.previousAttemptId;
    const isCurrent = () => {
      const at = now();
      return window === admission && !closing && isGatewayCurrent() && at >= admission.start && at < admission.end &&
        controller.hasCurrentEpoch() && engine.isCurrent() && inventory(at)?.revision === initialInventory.revision && hasNoSendPredecessor() &&
        readSmartRouterPreferences(db).revision === preferences.revision;
    };

    while (!request.signal.aborted) {
      if (!isCurrent()) return previous ?? refuse(503, "unified_execution_unavailable");
      const result = await adapter.read(request.clone(), routing, expectedKeyId);
      if (!result.snapshot || result.snapshot.request.model !== "openai/" + model) return refuse(403, result.reason ?? "model_not_authorized");
      const candidates = result.snapshot.candidates.filter(c => c.mode === "quota_guard" && guards.includes(c.connectionId) &&
        !tried.has(c.connectionId) && result.guardSelections.has(c.connectionId));
      let plan = planSmartRoute({ ...result.snapshot, candidates });
      // Lack of comparable cost is not evidence of exhausted or ineligible quota.
      if (plan.state === "no_eligible_candidate" && allowBudgetTransition) {
        plan = planSmartRoute({ ...result.snapshot, candidates: result.snapshot.candidates.filter(c =>
          c.mode === "budget_manager" && budgets.has(c.connectionId) && result.budgetSelections.has(c.connectionId)) });
      }
      if (plan.state !== "planned") return previous ?? refuse(403, plan.state);
      const id = plan.order[0];
      const selection = result.guardSelections.get(id) ?? result.budgetSelections.get(id);
      const revalidate = body => isCurrent() && selection.isCurrent(body);
      if (budgets.has(id)) return engine.handle(id, request.clone(), revalidate, context);
      if (firstEpoch && firstEpoch !== selection.epochId) return previous;
      firstEpoch = selection.epochId;
      const response = await controller.handle(request.clone(), {
        connectionId: id, epochId: firstEpoch, requestContext: context, isCurrent: revalidate,
      });
      if (response.ok || request.signal.aborted) return response;
      const predecessor = readFallbackPredecessor(db, context.requestId, id, firstEpoch);
      if (!predecessor) return response;
      predecessorConnection = id;
      context.previousAttemptId = predecessor;
      previous = response;
      tried.add(id);
    }
    return previous ?? refuse(499, "unified_execution_cancelled");
  }

  async function handle(request) {
    if (closing) return refuse(503, "unified_execution_closed");
    const operation = route(request);
    pending.add(operation);
    try { return await operation; }
    catch { return refuse(503, "unified_execution_unavailable"); }
    finally { pending.delete(operation); }
  }

  function close() {
    if (!closing) closing = (async () => {
      window = undefined;
      await Promise.allSettled([staging, ...pending]);
      await controller.close();
      engine.close();
      release();
    })();
    return closing;
  }

  return { stage, handle, close };
}
