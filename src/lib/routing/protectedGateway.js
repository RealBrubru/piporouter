import { createAnthropicBudgetProvider } from "../anthropic/budgetProvider.js";
import { createGeminiBudgetProvider } from "../gemini/budgetProvider.js";
import { createOpenRouterBudgetProvider } from "../openrouter/budgetProvider.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { hasProtectedOpenAiAuth } from "../quota/openAiProtectedRequest.js";
import { createBudgetManagerExecution } from "./budgetManagerExecution.js";
import { createSmartRouterExecution } from "./smartRouterExecution.js";
import { createMultiProviderRouting } from "./multiProviderRouting.js";
import { createUnifiedResourceRouting } from "./unifiedResourceRouting.js";
import { isProtectedGatewayChat, protectedGatewayError, validProtectedGatewayKey } from "./protectedGatewayKey.js";
import { gatewayCredentialSet, gatewayCredentialValues } from "./protectedGatewayStore.js";

const DAY = 86_400_000;
const refuse = protectedGatewayError;
const MODES = new Set(["quota_guard", "budget_manager", "unified", "multi_provider"]);

export async function createProtectedGateway({ db, conventionalDb, conventionalCredentialInventory, mode, expectedKeyId, budgetProofKey,
  now = Date.now, loopbackOrigin, loopbackOrigins, timeoutMs, toolDiagnostics, verifyGeminiProject, verifyAnthropicConsole, anthropicManualPilot = false, anthropicFollowupAttemptId, trialProvider, trialDiagnostic }) {
  if (!MODES.has(mode)) throw new Error("Invalid protected gateway mode");
  const key = db.get("SELECT key FROM apiKeys WHERE id=?", [expectedKeyId])?.key;
  if (!validProtectedGatewayKey(key)) throw new Error("Provision a protected gateway local key");
  if (db.get("SELECT 1 FROM inferenceCoverageEpochs WHERE closedAt IS NULL LIMIT 1")) {
    throw new Error("Protected gateway has an unrecovered owner epoch");
  }
  const budgetMode = mode === "budget_manager";
  const multiProvider = mode === "multi_provider";
  const config = JSON.parse(((budgetMode || multiProvider)
    ? db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'")
    : db.get("SELECT value FROM kv WHERE scope='quotaGuardPilot' AND key='routerFleet'"))?.value ?? "null");
  if (!config || (mode === "unified") !== Array.isArray(config.budgetConnectionIds)) {
    throw new Error("Protected gateway mode does not match the provisioned inventory");
  }
  const provider = config.provider === undefined ? "openai" : config.provider;
  if (multiProvider ? provider !== "multiple" : provider !== "openai" && !(budgetMode && ["openrouter", "gemini", "anthropic"].includes(provider))) {
    throw new Error("Protected gateway provider does not match the provisioned mode");
  }
  if (provider === "gemini" && config.connectionIds?.length !== 1) throw new Error("Gemini requires one isolated connection");
  if (provider === "anthropic" && (config.connectionIds?.length !== 1 || (loopbackOrigin === undefined && !anthropicManualPilot))) {
    throw new Error("Anthropic protected execution requires one isolated loopback connection");
  }
  const fingerprintCheck = provider === "anthropic" && anthropicManualPilot && loopbackOrigin === undefined;
  const inventoryObservedAt = conventionalCredentialInventory?.observedAt;
  const inventoryCurrent = () => Number.isSafeInteger(inventoryObservedAt) && inventoryObservedAt <= now() &&
    now() < inventoryObservedAt + 60_000;
  const fingerprints = conventionalCredentialInventory?.fingerprints;
  if (fingerprintCheck && (!inventoryCurrent() || !Array.isArray(fingerprints) ||
      !fingerprints.every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)))) {
    throw new Error("Anthropic native pilot requires a current conventional credential inventory");
  }
  const hashes = fingerprintCheck ? new Set(fingerprints) : null;
  let closing = false;
  const allowed = () => {
    if (closing || (fingerprintCheck && !inventoryCurrent())) return false;
    const conventional = hashes ? null : gatewayCredentialSet(conventionalDb.all("SELECT data FROM providerConnections"));
    const protectedRows = db.all("SELECT data FROM providerConnections");
    return protectedRows.every(row => !gatewayCredentialValues(JSON.parse(row.data)).some(value => hashes
      ? hashes.has(createHash("sha256").update(value.trim()).digest("hex")) : conventional.has(value)));
  };
  if (!allowed()) throw new Error("Protected and conventional inventories overlap");

  const verifyAnthropic = fingerprintCheck && typeof verifyAnthropicConsole === "function" ? async input => {
    const evidence = await verifyAnthropicConsole(input);
    return evidence && { ...evidence, validUntil: Math.min(evidence.validUntil, inventoryObservedAt + 60_000) };
  } : verifyAnthropicConsole;
  const options = { db, expectedKeyId, now, loopbackOrigin, timeoutMs, isGatewayCurrent: allowed };
  const providerAdapter = provider === "anthropic"
    ? createAnthropicBudgetProvider({ db, model: config.model, proofKey: budgetProofKey, now,
      connectionId: config.connectionIds[0], verify: verifyAnthropic, followupAttemptId: anthropicFollowupAttemptId, nativePilot: anthropicManualPilot && loopbackOrigin === undefined }) : provider === "openrouter"
    ? createOpenRouterBudgetProvider({ db, model: config.model, proofKey: budgetProofKey, now, toolDiagnostics })
    : provider === "gemini" ? createGeminiBudgetProvider({ db, model: config.model, proofKey: budgetProofKey, now,
      verify: verifyGeminiProject, live: loopbackOrigin === undefined }) : undefined;
  const executor = multiProvider ? createMultiProviderRouting({ ...options, config, proofKey: budgetProofKey,
    verifyGeminiProject, loopbackOrigins, trialProvider, trialDiagnostic }) : budgetMode ? createBudgetManagerExecution({ ...options, model: config.model, proofKey: budgetProofKey,
    connectionIds: config.connectionIds, providerAdapter }) : mode === "unified"
    ? createUnifiedResourceRouting({ ...options, model: config.profile.model, profile: config.profile, budgetProofKey, resealBeforeWindow: true,
      guardConnectionIds: config.connectionIds, budgetConnectionIds: config.budgetConnectionIds, allowBudgetTransition: config.allowBudgetTransition })
    : createSmartRouterExecution({ ...options, model: config.profile.model, profile: config.profile,
      connectionIds: config.connectionIds, resealBeforeWindow: true, resumeAfterIdle: config.resumeAfterIdle === true });
  let window;
  const pending = new Set();
  let shutdown;
  try {
    if (executor.stage) window = await executor.stage((Math.floor(now() / DAY) + 1) * DAY);
  } catch (error) {
    await executor.close();
    throw error;
  }

  async function route(request) {
    if (!isProtectedGatewayChat(request)) return refuse(403, "protected_route_unsupported", mode);
    if (!hasProtectedOpenAiAuth(request)) return refuse(401, "protected_bearer_required", mode);
    const presented = request.headers.get("authorization").split(/[ \t]+/)[1];
    if (!validProtectedGatewayKey(presented) || !timingSafeEqual(Buffer.from(key), Buffer.from(presented))) {
      return refuse(401, "protected_key_invalid", mode);
    }
    if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? "")) {
      return refuse(415, "protected_json_required", mode);
    }
    if (!allowed()) return refuse(503, "protected_inventory_unavailable", mode);
    if (window && (now() < window.start || now() >= window.end)) {
      return refuse(503, "protected_utc_admission_unavailable", mode);
    }
    const canonicalRequest = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST", headers: request.headers, body: request.body, signal: request.signal, ...(request.body ? { duplex: "half" } : {}),
    });
    const result = await executor.handle(canonicalRequest);
    const headers = new Headers(result.headers);
    headers.set("x-piporouter-protected-mode", mode);
    headers.set("x-piporouter-protected-provider", provider);
    headers.set("cache-control", "no-store");
    return new Response(result.body, { status: result.status, headers });
  }

  async function handle(request) {
    if (closing) return refuse(503, "protected_gateway_closed", mode);
    const operation = route(request);
    pending.add(operation);
    try { return await operation; }
    catch { return refuse(503, "protected_gateway_unavailable", mode); }
    finally { pending.delete(operation); }
  }
  return { handle, close() {
    closing = true;
    shutdown ??= (async () => {
      await Promise.allSettled(pending);
      await executor.close();
    })();
    return shutdown;
  } };
}
