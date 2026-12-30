import { randomUUID } from "node:crypto";
import { BUDGET_EXECUTION_BINDINGS_SCOPE, BUDGET_NATIVE_LIVE_EPOCH,
  BUDGET_NATIVE_LOOPBACK_EPOCH, OPENROUTER_BUDGET_LIVE_EPOCH, OPENROUTER_BUDGET_LOOPBACK_EPOCH,
  ANTHROPIC_BUDGET_LIVE_EPOCH, ANTHROPIC_BUDGET_LOOPBACK_EPOCH, GEMINI_BUDGET_LIVE_EPOCH, GEMINI_BUDGET_LOOPBACK_EPOCH, BUDGET_LIVE_EPOCHS, BUDGET_LOOPBACK_EPOCHS } from "../budget/budgetExecutionConstants.js";
import { recordProtectedPlanningRefusal } from "../budget/protectedOperations.js";
import { createOpenAiNativeBudgetPilot } from "../budget/openAiBudgetPilot.js";
import { createAttemptRegistryRepository } from "../db/repos/attemptRegistryRepo.js";
import { assertQuotaEnforcementStorage } from "../db/repos/reservationTransaction.js";
import { claimGuardPilotOwner } from "../quota/guardPilotFiles.js";
import { planSmartRoute } from "./smartRouter.js";
import { readSmartRouterPreferences, validId } from "./smartRouterPreferences.js";
import { createSmartRouterSnapshotAdapter } from "./smartRouterSnapshot.js";

const CAPACITY_REASONS = new Set(["daily_limit_reached", "monthly_limit_reached", "exceeds_daily_capacity", "exceeds_monthly_capacity"]);
const refuse = (status, code) => Response.json({ error: { code } }, { status });

/** Native Budget engine inside an already claimed isolated owner. */
export function openBudgetExecutionEpoch({ db, connectionIds, model, proofKey, instanceId, now, timeoutMs, loopbackOrigin, providerAdapter, streamOwner, textProfile }) {
  const registry = createAttemptRegistryRepository(db, { now });
  const epochId = randomUUID();
  const live = loopbackOrigin === undefined;
  if (providerAdapter?.id === "anthropic" && live && !providerAdapter.nativePilot) throw new Error("Anthropic protected execution requires loopback");
  const [liveVersion, loopbackVersion] = providerAdapter?.id === "anthropic"
    ? [ANTHROPIC_BUDGET_LIVE_EPOCH, ANTHROPIC_BUDGET_LOOPBACK_EPOCH] : providerAdapter?.id === "gemini"
    ? [GEMINI_BUDGET_LIVE_EPOCH, GEMINI_BUDGET_LOOPBACK_EPOCH] : providerAdapter
    ? [OPENROUTER_BUDGET_LIVE_EPOCH, OPENROUTER_BUDGET_LOOPBACK_EPOCH] : [BUDGET_NATIVE_LIVE_EPOCH, BUDGET_NATIVE_LOOPBACK_EPOCH];
  const incompatible = live ? BUDGET_LOOPBACK_EPOCHS : BUDGET_LIVE_EPOCHS;
  if (db.get(`SELECT 1 FROM inferenceCoverageEpochs WHERE instrumentationVersion IN (${incompatible.map(() => "?").join(",")}) LIMIT 1`, incompatible)) {
    throw new Error("Dedicated budget database cannot mix live and loopback owners");
  }
  const handlers = new Map(connectionIds.map(connectionId => [connectionId,
    createOpenAiNativeBudgetPilot({ db, connectionId, model, proofKey, instanceId, epochId, timeoutMs, loopbackOrigin, now, providerAdapter, streamOwner, textProfile })]));
  registry.openEpoch({ id: epochId, instanceId,
    instrumentationVersion: live ? liveVersion : loopbackVersion,
    openedAt: now(), route: "chat_completions", transport: "http", operation: "chat", barrierCertified: true });
  return {
    epochId,
    handle: (connectionId, ...args) => handlers.get(connectionId)(...args),
    isCurrent() {
      const epoch = registry.readCoverage(epochId);
      return epoch?.closedAt === null && epoch.gapAt === null;
    },
    close() {
      if (registry.readCoverage(epochId)?.closedAt === null) registry.closeEpoch({ id: epochId, occurredAt: now() });
    },
  };
}

/** Isolated USD Budget Manager. Both quota routing and alternate sends are outside this listener. */
export function createBudgetManagerExecution({ db, proofKey, expectedKeyId, connectionIds, model, now = Date.now,
  timeoutMs, loopbackOrigin, isGatewayCurrent = () => true, submissionRefusal, providerAdapter, textProfile, resumeAfterIdle = false }) {
  const ids = new Set(connectionIds);
  if (resumeAfterIdle && (ids.size !== 1 || providerAdapter)) throw new TypeError("Resuming after idle requires one isolated connection");
  if (!expectedKeyId || !ids.size || ids.size > 8 || ids.size !== connectionIds.length ||
      connectionIds.some(id => !validId(id))) throw new TypeError("Invalid Budget Manager execution inventory");
  assertQuotaEnforcementStorage(db);
  const inventory = () => {
    const rows = db.all(`SELECT c.id FROM providerConnections c WHERE c.isActive=1 AND
      (c.provider=? OR c.provider GLOB ?)`, providerAdapter ? [providerAdapter.id, providerAdapter.id + '-compatible-*'] : ['openai', 'openai-compatible-*']);
    return rows.length === ids.size && rows.every(({ id }) => ids.has(id) &&
      db.get("SELECT 1 FROM kv WHERE scope=? AND key=?", [BUDGET_EXECUTION_BINDINGS_SCOPE, id + "/" + model]));
  };
  if (!inventory()) throw new Error("Budget Manager execution inventory unavailable");
  const file = db.all("PRAGMA database_list").find(row => row.name === "main")?.file;
  const release = claimGuardPilotOwner(file);
  const pending = new Set();
  const streaming = new Set();
  const shutdownStreams = new AbortController();
  const streamOwner = {
    signal: shutdownStreams.signal,
    track(completion) {
      streaming.add(completion);
      void completion.then(() => streaming.delete(completion), () => streaming.delete(completion));
    },
  };
  let closing;
  let engine, adapter;
  try {
    adapter = providerAdapter ?? createSmartRouterSnapshotAdapter(db, { now, budgetExecutionProofKey: proofKey, textProfile });
    engine = openBudgetExecutionEpoch({ db, connectionIds, model, proofKey, instanceId: randomUUID(), now, timeoutMs, loopbackOrigin, providerAdapter, streamOwner, textProfile });
  } catch (error) {
    release();
    throw error;
  }

  function refusePlanning(status, code) {
    if (providerAdapter?.id === "openrouter") {
      try { recordProtectedPlanningRefusal(db, model, { at: now(), status, code }); }
      catch { /* Advisory history cannot change a financial decision. */ }
    }
    return refuse(status, code);
  }

  /** Plans one submission without reserving or sending anything. */
  async function prepare(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
      return { refusal: refuse(404, "budget_execution_route_unavailable") };
    }
    if (request.signal.aborted) return { refusal: refuse(499, "budget_execution_cancelled") };
    const decline = (status, code) => ({ planning: [status, code] });
    const preferences = readSmartRouterPreferences(db);
    const { strategy, priorityOrder, allowMonetarySpend, zeroAdditionalChargesRequired, allowColdStart } = preferences;
    const result = await adapter.read(request.clone(), { strategy, priorityOrder, allowMonetarySpend,
      zeroAdditionalChargesRequired, allowColdStart, ...(resumeAfterIdle ? { allowStaleResume: true } : {}),
      allowedModes: preferences.allowedModes.includes("budget_manager") ? ["budget_manager"] : [] }, expectedKeyId);
    if (!result.snapshot) return decline(["daily_submission_limit_reached", "gemini_verification_rate_limited",
      "gemini_quota_exhausted"].includes(result.reason) ? 429 : 403, result.reason);
    const candidates = result.snapshot.candidates.filter(candidate => ids.has(candidate.connectionId) && candidate.mode === "budget_manager");
    const plan = planSmartRoute({ ...result.snapshot, candidates });
    if (plan.state !== "planned") {
      if (providerAdapter?.id === "openrouter" && candidates.length > 0) {
        const allBlockedBy = reason => candidates.every(candidate => result.diagnostics?.some(diagnostic =>
          diagnostic.connectionId === candidate.connectionId && diagnostic.issue === reason));
        const reason = ["openrouter_context_unavailable", "openrouter_output_limit_exceeded", "openrouter_endpoint_unavailable",
          "openrouter_rate_limited", "openrouter_evidence_missing", "openrouter_evidence_expired", "openrouter_evidence_refresh_failed",
          "openrouter_tariff_changed", "openrouter_tariff_unverified", "openrouter_route_not_approved", "openrouter_parameters_unsupported",
          "daily_submission_limit_reached"].find(allBlockedBy);
        if (reason) return decline(reason === "openrouter_rate_limited" || reason === "daily_submission_limit_reached" ? 429 : 403, reason);
      }
      const issue = submissionRefusal && result.diagnostics?.find(diagnostic => diagnostic.connectionId === connectionIds[0])?.issue;
      return decline(403, CAPACITY_REASONS.has(issue) ? issue : plan.state);
    }
    const id = plan.order[0];
    const selection = result.budgetSelections.get(id);
    if (!selection || result.snapshot.request.model !== (providerAdapter?.id ?? "openai") + "/" + model) return { refusal: refuse(403, "budget_manager_selection_required") };
    return { id, selection, preferences };
  }

  /** Whether a submission would be planned now. It leaves no history and admission checks everything again. */
  async function inspect(request) {
    if (closing) return refuse(503, "budget_execution_closed");
    const { refusal, planning } = await prepare(request);
    return refusal ?? (planning ? refuse(...planning) : new Response(null, { status: 204 }));
  }

  async function route(request, isApproved) {
    const { refusal, planning, id, selection, preferences } = await prepare(request);
    if (refusal) return refusal;
    if (planning) return refusePlanning(...planning);
    return engine.handle(id, request, body => {
      try {
        // A code explains the refusal. Only true lets the submission proceed.
        if (isApproved && !isApproved()) return "automatic_routing_not_approved";
        const refusal = submissionRefusal?.();
        if (refusal) return refusal;
        const current = readSmartRouterPreferences(db);
        return !closing && isGatewayCurrent() && engine.isCurrent() && inventory() &&
          current.revision === preferences.revision && selection.isCurrent(body);
      } catch {
        return false;
      }
    });
  }

  async function handle(request, isApproved) {
    if (closing) return refuse(503, "budget_execution_closed");
    const operation = route(request, isApproved);
    pending.add(operation);
    try { return await operation; }
    catch { return refuse(503, "budget_execution_unavailable"); }
    finally { pending.delete(operation); }
  }

  function close({ drain = false } = {}) {
    if (!closing) closing = (async () => {
      if (!drain) shutdownStreams.abort();
      await Promise.allSettled(pending);
      await Promise.allSettled(streaming);
      engine.close();
      release();
    })();
    return closing;
  }

  return { handle, inspect, close };
}
