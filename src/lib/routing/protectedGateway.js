import { createAnthropicBudgetProvider } from "../anthropic/budgetProvider.js";
import { createGeminiBudgetProvider } from "../gemini/budgetProvider.js";
import { createOpenRouterBudgetProvider } from "../openrouter/budgetProvider.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { recordSharedUsage, validPriorUsage } from "../quota/quotaGuardCoverage.js";
import { hasProtectedOpenAiAuth, OPENAI_SCOPE_CHECK } from "../quota/openAiProtectedRequest.js";
import { assertCreditIdentity, creditRefusal } from "../budget/openAiCredits.js";
import { createBudgetManagerExecution } from "./budgetManagerExecution.js";
import { createSmartRouterExecution } from "./smartRouterExecution.js";
import { createMultiProviderRouting } from "./multiProviderRouting.js";
import { createUnifiedResourceRouting } from "./unifiedResourceRouting.js";
import { isProtectedGatewayChat, protectedGatewayError, validProtectedGatewayKey } from "./protectedGatewayKey.js";
import { currentCredentialInventory, gatewayCredentialSet, gatewayCredentialValues, inventoryHasCredential } from "./protectedGatewayStore.js";

const DAY = 86_400_000;

// Daily use needs project key metadata and the single-submission policy.
function assertDailyIdentity(db, config, at) {
  for (const connectionId of config.connectionIds) {
    const row = db.get(`SELECT c.data,b.projectId,b.apiKeyId,o.externalId,p.settings,k.value
      FROM providerConnections c JOIN quotaConnectionBindings b ON b.connectionId=c.id
      JOIN quotaOrganizations o ON o.id=b.organizationId
      JOIN quotaGuardPolicies p ON p.organizationId=b.organizationId
      JOIN kv k ON k.scope='quotaGuardOpenAiScopeCheck' AND k.key=c.id WHERE c.id=?`, [connectionId]);
    const check = row && JSON.parse(row.value);
    if (!row || JSON.parse(row.settings).unresolvedBlocksDispatch !== true || check?.method !== OPENAI_SCOPE_CHECK ||
        typeof check.serviceAccountId !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(check.serviceAccountId) ||
        !Number.isSafeInteger(check.checkedAt) || check.checkedAt < 0 || check.checkedAt > at ||
        check.organizationId !== row.externalId || check.projectId !== row.projectId || check.apiKeyId !== row.apiKeyId ||
        check.credentialDigest !== createHash("sha256").update(JSON.parse(row.data).apiKey ?? "").digest("hex")) {
      throw new Error("provider_scope_unverified");
    }
  }
}
const refuse = protectedGatewayError;
const MODES = new Set(["quota_guard", "budget_manager", "unified", "multi_provider"]);

export async function createProtectedGateway({ db, conventionalDb, conventionalCredentialInventory, mode, expectedKeyId, budgetProofKey,
  now = Date.now, loopbackOrigin, loopbackOrigins, timeoutMs, drainMarginMs = 0, budgetUnsettledScope, toolDiagnostics, verifyGeminiProject, verifyAnthropicConsole, anthropicManualPilot = false, anthropicFollowupAttemptId, trialProvider, trialDiagnostic }) {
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
  const anthropicNative = provider === "anthropic" && anthropicManualPilot && loopbackOrigin === undefined;
  // A function is read again at every check, so a long-running owner sees new inventories.
  const readInventory = typeof conventionalCredentialInventory === "function" ? conventionalCredentialInventory
    : anthropicNative ? () => conventionalCredentialInventory : null;
  const required = config.credentialInventory;
  if ((required && typeof conventionalCredentialInventory !== "function") || ((config.resumeAfterIdle || config.sameDayAdmission || config.credits) && !required)) {
    throw new Error("conventional_inventory_unavailable");
  }
  const credits = config.credits;
  if (credits && (!budgetMode || provider !== "openai" || config.connectionIds.length !== 1)) throw new Error("credit_resource_unsupported");
  if (credits) {
    if (config.profile?.serviceTier !== "default" || assertCreditIdentity(db, config.connectionIds[0], now()).model !== config.model) throw new Error("credit_identity_unverified");
    budgetUnsettledScope = credits.scopeId;
  } else if (required) assertDailyIdentity(db, config, now());
  const creditsRefused = () => credits ? creditRefusal(db, { connectionId: config.connectionIds[0], scopeId: credits.scopeId, at: now() }) : null;
  const fingerprintCheck = readInventory !== null;
  const currentFingerprints = () => {
    let inventory;
    try { inventory = readInventory(); } catch { return null; }
    return currentCredentialInventory(inventory, required, now());
  };
  const initial = fingerprintCheck ? currentFingerprints() : null;
  if (fingerprintCheck && !initial) {
    throw new Error(required ? "conventional_inventory_unavailable"
      : "Anthropic native pilot requires a current conventional credential inventory");
  }
  let closing = false, window;
  let staged = false, sameDayRefused = null;
  const windowOpen = () => !staged || Boolean(window) && (now() >= window.start && now() < window.end - drainMarginMs);
  const credentialsAreExclusive = inventory => {
    const protectedRows = db.all("SELECT data FROM providerConnections");
    if (fingerprintCheck) return !inventoryHasCredential(inventory, protectedRows);
    const conventional = gatewayCredentialSet(conventionalDb.all("SELECT data FROM providerConnections"));
    return protectedRows.every(row => !gatewayCredentialValues(JSON.parse(row.data)).some(value => conventional.has(value)));
  };
  const allowed = () => {
    if (closing) return false;
    const inventory = fingerprintCheck ? currentFingerprints() : null;
    return (!fingerprintCheck || inventory !== null) && credentialsAreExclusive(inventory);
  };
  if (!credentialsAreExclusive(initial)) {
    throw new Error(required ? "conventional_credential_conflict" : "Protected and conventional inventories overlap");
  }

  const verifyAnthropic = fingerprintCheck && typeof verifyAnthropicConsole === "function" ? async input => {
    const evidence = await verifyAnthropicConsole(input);
    return evidence && { ...evidence, validUntil: Math.min(evidence.validUntil, initial.observedAt + 60_000) };
  } : verifyAnthropicConsole;
  const budgetHasUnsettled = () => budgetUnsettledScope !== undefined && Boolean(db.get(
    "SELECT 1 FROM budgetCommitments WHERE scopeId=? AND state='dispatch_possible' LIMIT 1", [budgetUnsettledScope]));
  const options = { db, expectedKeyId, now, loopbackOrigin, timeoutMs,
    isGatewayCurrent: () => windowOpen() && allowed() && !budgetHasUnsettled() && creditsRefused() === null };
  const providerAdapter = provider === "anthropic"
    ? createAnthropicBudgetProvider({ db, model: config.model, proofKey: budgetProofKey, now,
      connectionId: config.connectionIds[0], verify: verifyAnthropic, followupAttemptId: anthropicFollowupAttemptId, nativePilot: anthropicManualPilot && loopbackOrigin === undefined }) : provider === "openrouter"
    ? createOpenRouterBudgetProvider({ db, model: config.model, proofKey: budgetProofKey, now, toolDiagnostics })
    : provider === "gemini" ? createGeminiBudgetProvider({ db, model: config.model, proofKey: budgetProofKey, now,
      verify: verifyGeminiProject, live: loopbackOrigin === undefined }) : undefined;
  const executor = multiProvider ? createMultiProviderRouting({ ...options, config, proofKey: budgetProofKey,
    verifyGeminiProject, loopbackOrigins, trialProvider, trialDiagnostic }) : budgetMode ? createBudgetManagerExecution({ ...options, model: config.model, proofKey: budgetProofKey,
    connectionIds: config.connectionIds, providerAdapter, textProfile: config.profile,
    ...(credits ? { submissionRefusal: () => budgetHasUnsettled() ? "unresolved_submission" : creditsRefused() } : {}), resumeAfterIdle: config.resumeAfterIdle === true }) : mode === "unified"
    ? createUnifiedResourceRouting({ ...options, model: config.profile.model, profile: config.profile, budgetProofKey, resealBeforeWindow: true,
      guardConnectionIds: config.connectionIds, budgetConnectionIds: config.budgetConnectionIds, allowBudgetTransition: config.allowBudgetTransition })
    : createSmartRouterExecution({ ...options, model: config.profile.model, profile: config.profile,
      connectionIds: config.connectionIds, resealBeforeWindow: true, resumeAfterIdle: config.resumeAfterIdle === true });
  const pending = new Set();
  let shutdown, admitting, activePrior;
  staged = Boolean(executor.stage);

  // Usage of the whole organization today, as last reported by the provider to a
  // conventional store's collector. Absent evidence is never read as zero.
  const latestUsage = at => {
    const start = Math.floor(at / DAY) * DAY;
    try {
      const inventory = currentFingerprints()?.snapshot;
      const { externalId, projectId, apiKeyId } = db.get(`SELECT o.externalId,b.projectId,b.apiKeyId
        FROM quotaConnectionBindings b JOIN quotaOrganizations o ON o.id=b.organizationId
        WHERE b.connectionId=? AND b.validTo IS NULL`, [config.connectionIds[0]]);
      const digest = value => createHash("sha256").update(value).digest("hex");
      const organization = digest(externalId), key = digest(JSON.stringify([projectId, apiKeyId]));
      const previousTokens = config.previousUsage?.windowStart === start ? config.previousUsage.tokens : "0";
      const candidates = inventory?.usage?.filter(item => item.organizationDigest === organization && item.windowStart === start)
        .map(({ observedAt, counts }) => {
          if (!counts || Object.entries(counts).some(([id, count]) => !/^[a-f0-9]{64}$/.test(id) ||
              typeof count !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/.test(count))) return null;
          const external = Object.entries(counts).reduce((total, [id, count]) => id === key ? total : total + BigInt(count), 0n);
          return { externalTokens: String(external), credentialTokens: counts[key] ?? "0", previousTokens, observedAt };
        }).filter(item => validPriorUsage(item, { start, end: start + DAY }, at))
        .sort((a, b) => b.observedAt - a.observedAt) ?? [];
      const [latest] = candidates;
      // Reports of the same instant must all agree.
      if (candidates.some(item => item.observedAt === latest.observedAt && JSON.stringify(item) !== JSON.stringify(latest))) return null;
      return latest ?? null;
    } catch { return null; }
  };
  const reportedUsage = at => {
    const start = Math.floor(at / DAY) * DAY;
    return config.sameDayAdmission !== true || at >= start + DAY - drainMarginMs || sameDayRefused === start ? null : latestUsage(at);
  };

  // A shared-allowance policy counts the organization's usage in every window, however it
  // was sealed. The stored report is read again when reserving and at the dispatch barrier.
  const sharedOrganization = mode === "quota_guard" && config.connectionIds.length === 1 ? db.get(`SELECT b.organizationId
    FROM quotaConnectionBindings b JOIN quotaGuardPolicies p ON p.organizationId=b.organizationId
    WHERE b.connectionId=? AND b.validTo IS NULL AND json_extract(p.settings,'$.sharedAllowance')=1`, [config.connectionIds[0]])?.organizationId : undefined;
  const refreshSharedUsage = () => {
    if (!sharedOrganization || closing) return;
    const at = now(), usage = latestUsage(at);
    if (usage) recordSharedUsage(db, sharedOrganization, Math.floor(at / DAY) * DAY, usage);
  };

  async function admit() {
    const at = now(), start = Math.floor(at / DAY) * DAY;
    const prior = reportedUsage(at);
    window = undefined;
    activePrior = null;
    if (prior) {
      try { window = await executor.stage(start, prior); activePrior = prior; return; }
      catch { sameDayRefused = start; } // the next window has its own checks
    }
    window = await executor.stage(start + DAY);
  }

  /** Keeps an admission in force: renews it for the next day and opens today once usage evidence exists. */
  async function maintain() {
    if (!staged || closing) return;
    refreshSharedUsage();
    const at = now();
    if (window && at < window.end - drainMarginMs) {
      if (at >= window.start && (!activePrior || validPriorUsage(activePrior, window, at + 5 * 60_000))) return;
      const fresh = reportedUsage(at);
      if (at < window.start ? !fresh : fresh && fresh.observedAt <= activePrior.observedAt) return;
    }
    admitting ??= admit().finally(() => { admitting = undefined; });
    await admitting;
  }
  try {
    refreshSharedUsage();
    if (staged) await admit();
  } catch (error) {
    await executor.close();
    throw error;
  }

  /** Null when the request may reach the planner. */
  function gate(request) {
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
    if (budgetHasUnsettled()) return refuse(403, "unresolved_submission", mode);
    const creditReason = creditsRefused();
    if (creditReason) return refuse(403, creditReason, mode);
    if (!windowOpen()) {
      return refuse(503, "protected_utc_admission_unavailable", mode);
    }
    refreshSharedUsage();
    return null;
  }

  async function route(request, action) {
    const refusal = gate(request);
    if (refusal) return refusal;
    if (!executor[action]) return refuse(501, "protected_inspection_unsupported", mode);
    const canonicalRequest = new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST", headers: request.headers, body: request.body, signal: request.signal, ...(request.body ? { duplex: "half" } : {}),
    });
    const result = await executor[action](canonicalRequest);
    const headers = new Headers(result.headers);
    headers.set("x-piporouter-protected-mode", mode);
    headers.set("x-piporouter-protected-provider", provider);
    headers.set("cache-control", "no-store");
    return new Response(result.body, { status: result.status, headers });
  }

  async function run(request, action) {
    if (closing) return refuse(503, "protected_gateway_closed", mode);
    const operation = route(request, action);
    pending.add(operation);
    try { return await operation; }
    catch { return refuse(503, "protected_gateway_unavailable", mode); }
    finally { pending.delete(operation); }
  }
  // `inspect` runs the same gates and planning, and answers 204 when a submission would be planned.
  return { handle: request => run(request, "handle"), inspect: request => run(request, "inspect"), maintain, admission: () => window ? { ...window } : null, close() {
    closing = true;
    shutdown ??= (async () => {
      await Promise.allSettled([admitting, ...pending]);
      await executor.close();
    })();
    return shutdown;
  } };
}
