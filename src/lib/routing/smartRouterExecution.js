import { createGuardAdmissionController } from "../quota/guardAdmissionController.js";
import { planSmartRoute } from "./smartRouter.js";
import { createSmartRouterSnapshotAdapter } from "./smartRouterSnapshot.js";
import { readSmartRouterPreferences } from "./smartRouterPreferences.js";

const refuse = (status, code) => Response.json({ error: { code } }, { status });

/** Explicitly constructed by the isolated CLI. Only native Quota Guard can execute here. */
export function createSmartRouterExecution({ expectedKeyId, strategy = "quota_first", priorityOrder = [], ...guard }) {
  if (typeof expectedKeyId !== "string" || !expectedKeyId) throw new TypeError("Pilot key identity is required");
  const routing = { strategy, priorityOrder: [...priorityOrder], allowedModes: ["quota_guard"],
    allowMonetarySpend: true, zeroAdditionalChargesRequired: false };
  // The CLI enables this estimated-quota path explicitly. The controller must
  // independently verify both Guard risk acceptances before issuing admission.
  const controller = createGuardAdmissionController({ ...guard, singleSubmission: true });
  const adapter = createSmartRouterSnapshotAdapter(guard.db, { now: guard.now, guardController: controller });

  async function handle(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
      return refuse(404, "smart_router_execution_route_unavailable");
    }
    if (request.signal.aborted) return refuse(499, "smart_router_execution_cancelled");
    let preferences;
    try {
      preferences = readSmartRouterPreferences(guard.db);
    } catch {
      return refuse(503, "router_information_unavailable");
    }
    const result = await adapter.read(request.clone(), { ...routing, allowColdStart: preferences.allowColdStart }, expectedKeyId);
    if (!result.snapshot) {
      const status = ["direct_local_key_required", "local_key_policy_unavailable"].includes(result.reason) ? 401
        : result.reason === "unsupported_direct_request" ? 400 : 503;
      return refuse(status, result.reason);
    }
    const plan = planSmartRoute(result.snapshot);
    if (plan.state !== "planned") return refuse(403, plan.state);
    const connectionId = plan.order[0];
    const selection = result.guardSelections.get(connectionId);
    if (connectionId !== guard.connectionId || !selection || result.snapshot.request.model !== "openai/" + guard.model) {
      return refuse(403, "smart_router_execution_selection_unavailable");
    }
    return controller.handle(request, {
      epochId: selection.epochId,
      isCurrent(body) {
        try {
          // The barrier calls this inside the same transaction that marks
          // dispatch possible. A changed or unreadable policy revokes the plan.
          const current = readSmartRouterPreferences(guard.db);
          return current.revision === preferences.revision && current.allowColdStart === preferences.allowColdStart &&
            selection.isCurrent(body);
        } catch {
          return false;
        }
      },
    });
  }

  return { stage: controller.stage, close: controller.close, handle };
}
