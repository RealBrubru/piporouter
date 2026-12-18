import { randomUUID } from "node:crypto";
import { BUDGET_EXECUTION_BINDINGS_SCOPE, BUDGET_NATIVE_LIVE_EPOCH,
  BUDGET_NATIVE_LOOPBACK_EPOCH } from "../budget/budgetExecutionConstants.js";
import { createOpenAiNativeBudgetPilot } from "../budget/openAiBudgetPilot.js";
import { createAttemptRegistryRepository } from "../db/repos/attemptRegistryRepo.js";
import { assertQuotaEnforcementStorage } from "../db/repos/reservationTransaction.js";
import { claimGuardPilotOwner } from "../quota/guardPilotFiles.js";
import { planSmartRoute } from "./smartRouter.js";
import { readSmartRouterPreferences, validId } from "./smartRouterPreferences.js";
import { createSmartRouterSnapshotAdapter } from "./smartRouterSnapshot.js";

const refuse = (status, code) => Response.json({ error: { code } }, { status });

/** Isolated USD Budget Manager. Both quota routing and alternate sends are outside this listener. */
export function createBudgetManagerExecution({ db, proofKey, expectedKeyId, connectionIds, model, now = Date.now,
  timeoutMs, loopbackOrigin }) {
  const ids = new Set(connectionIds);
  if (!expectedKeyId || !ids.size || ids.size > 8 || ids.size !== connectionIds.length ||
      connectionIds.some(id => !validId(id))) throw new TypeError("Invalid Budget Manager execution inventory");
  assertQuotaEnforcementStorage(db);
  const inventory = () => {
    const rows = db.all(`SELECT c.id FROM providerConnections c WHERE c.isActive=1 AND
      (c.provider='openai' OR c.provider GLOB 'openai-compatible-*')`);
    return rows.length === ids.size && rows.every(({ id }) => ids.has(id) &&
      db.get("SELECT 1 FROM kv WHERE scope=? AND key=?", [BUDGET_EXECUTION_BINDINGS_SCOPE, id + "/" + model]));
  };
  if (!inventory()) throw new Error("Budget Manager execution inventory unavailable");
  const file = db.all("PRAGMA database_list").find(row => row.name === "main")?.file;
  const release = claimGuardPilotOwner(file);
  const registry = createAttemptRegistryRepository(db, { now });
  const instanceId = randomUUID(), epochId = randomUUID();
  const pending = new Set();
  let closing;
  let handlers, adapter;
  try {
    const live = loopbackOrigin === undefined;
    if (db.get("SELECT 1 FROM inferenceCoverageEpochs WHERE instrumentationVersion=? LIMIT 1",
      [live ? BUDGET_NATIVE_LOOPBACK_EPOCH : BUDGET_NATIVE_LIVE_EPOCH])) {
      throw new Error("Dedicated budget database cannot mix live and loopback owners");
    }
    adapter = createSmartRouterSnapshotAdapter(db, { now, budgetExecutionProofKey: proofKey });
    handlers = new Map(connectionIds.map(connectionId => [connectionId,
      createOpenAiNativeBudgetPilot({ db, connectionId, model, proofKey, instanceId, epochId, timeoutMs, loopbackOrigin, now })]));
    registry.openEpoch({ id: epochId, instanceId,
      instrumentationVersion: live ? BUDGET_NATIVE_LIVE_EPOCH : BUDGET_NATIVE_LOOPBACK_EPOCH,
      openedAt: now(), route: "chat_completions", transport: "http", operation: "chat", barrierCertified: true });
  } catch (error) {
    release();
    throw error;
  }

  async function route(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
      return refuse(404, "budget_execution_route_unavailable");
    }
    if (request.signal.aborted) return refuse(499, "budget_execution_cancelled");
    const preferences = readSmartRouterPreferences(db);
    const { strategy, priorityOrder, allowMonetarySpend, zeroAdditionalChargesRequired, allowColdStart } = preferences;
    const result = await adapter.read(request.clone(), { strategy, priorityOrder, allowMonetarySpend,
      zeroAdditionalChargesRequired, allowColdStart,
      allowedModes: preferences.allowedModes.includes("budget_manager") ? ["budget_manager"] : [] }, expectedKeyId);
    if (!result.snapshot) return refuse(403, result.reason);
    const candidates = result.snapshot.candidates.filter(candidate => ids.has(candidate.connectionId) && candidate.mode === "budget_manager");
    const plan = planSmartRoute({ ...result.snapshot, candidates });
    if (plan.state !== "planned") return refuse(403, plan.state);
    const id = plan.order[0];
    const selection = result.budgetSelections.get(id);
    if (!selection || result.snapshot.request.model !== "openai/" + model) return refuse(403, "budget_manager_selection_required");
    return handlers.get(id)(request, body => {
      try {
        const current = readSmartRouterPreferences(db);
        const epoch = registry.readCoverage(epochId);
        return !closing && epoch?.closedAt === null && epoch.gapAt === null && inventory() &&
          current.revision === preferences.revision && selection.isCurrent(body);
      } catch {
        return false;
      }
    });
  }

  async function handle(request) {
    if (closing) return refuse(503, "budget_execution_closed");
    const operation = route(request);
    pending.add(operation);
    try { return await operation; }
    catch { return refuse(503, "budget_execution_unavailable"); }
    finally { pending.delete(operation); }
  }

  function close() {
    if (!closing) closing = (async () => {
      await Promise.allSettled(pending);
      if (registry.readCoverage(epochId)?.closedAt === null) registry.closeEpoch({ id: epochId, occurredAt: now() });
      release();
    })();
    return closing;
  }

  return { handle, close };
}
