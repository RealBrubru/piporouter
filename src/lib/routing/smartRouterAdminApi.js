import { budgetSimulationVerificationKey, getDashboardAuthSession } from "../auth/dashboardSession.js";
import { getAdapter } from "../db/driver.js";
import { createSmartRouterSnapshotAdapter } from "./smartRouterSnapshot.js";
import { inspectMultiProviderDiagnostics } from "./multiProviderDiagnostics.js";
import { planSmartRoute } from "./smartRouter.js";
import { readOpenRouterFreeAdmin } from "../openrouter/freeDiscoveryAdmin.js";
import { inspectProtectedFreeDiscovery } from "../openrouter/protectedFreeInspection.js";
import { createOpenRouterLifecycle } from "../openrouter/resourceLifecycle.js";
import { exactOpenRouterModel } from "../modelCatalog/openRouterCatalog.js";
import { isGeminiModel } from "../modelCatalog/geminiCatalog.js";
import { readApiKeyByKey } from "../db/repos/apiKeysRepo.js";
import { allowsDirectOpenAiModel } from "../quota/openAiProtectedRequest.js";
import { createAnthropicLifecycle, isAnthropicResourceId } from "../anthropic/resourceLifecycle.js";
import { createCopilotLifecycle } from "../copilot/resourceLifecycle.js";
import { createGeminiLifecycle } from "../gemini/resourceLifecycle.js";
import { createGeminiProjectResources } from "../gemini/projectResources.js";
import { createMunitoLifecycle } from "../munito/resourceLifecycle.js";
import { anthropicAnalyticsEnabled, refreshAnthropicAnalytics, copilotBillingEnabled, refreshCopilotBilling, geminiDiscoveryEnabled, openRouterDiscoveryEnabled, refreshGeminiLifecycle, refreshOpenRouterLifecycle, munitoDiscoveryEnabled, refreshMunitoLifecycle } from "../quota/runtime.js";
import { exactFields, readSmartRouterPreferences, validId, writeSmartRouterPreferences } from "./smartRouterPreferences.js";

const LIMIT = 100;
const COPILOT_ACCOUNT = /^(personal|organization|enterprise)-[0-9]{1,20}$/;
const MODEL = /^openai\/(?!sk-|gh[pousr]_|github_pat_)[a-z0-9][a-z0-9_.:-]{0,100}$/;
const isGeminiIdentity = value => typeof value === "string" && value.startsWith("gemini/") && isGeminiModel(value.slice(7));
const SECRET = /AIza[\w-]+|sk[-_][\w-]+|gh[pousr]_[\w-]+|github_pat_|munitoai_[\w-]+|bearer\s/i;
const reply = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });

function options(db) {
  const safeRows = rows => rows.filter(row => validId(row.id)).map(({ id, name }) =>
    ({ id, name: typeof name === "string" && !SECRET.test(name) ? name.trim().slice(0, 80) || null : null }));
  // Labels are administrator-defined. Suppress known credential material
  // before returning labels from either table.
  const label = `CASE WHEN EXISTS (SELECT 1 FROM apiKeys k WHERE k.key<>'' AND instr(item.name,k.key)>0)
    OR EXISTS (SELECT 1 FROM providerConnections c WHERE
      instr(item.name,nullif(json_extract(c.data,'$.apiKey'),''))>0 OR
      instr(item.name,nullif(json_extract(c.data,'$.accessToken'),''))>0)
    THEN NULL ELSE item.name END AS name`;
  const keys = db.all(`SELECT id,${label} FROM apiKeys item WHERE isActive=1 ORDER BY name,id LIMIT ?`, [LIMIT + 1]);
  const connections = db.all(`SELECT id,${label} FROM providerConnections item
    WHERE provider='openai' AND authType='apikey' ORDER BY name,id LIMIT ?`, [LIMIT + 1]);
  const openRouter = db.all(`SELECT id,${label} FROM providerConnections item
    WHERE provider='openrouter' AND authType='apikey' AND isActive=1 ORDER BY name,id LIMIT ?`, [LIMIT + 1]);
  return { keys: safeRows(keys.slice(0, LIMIT)), connections: safeRows(connections.slice(0, LIMIT)),
    openRouterConnections: safeRows(openRouter.slice(0, LIMIT)),
    copilotConnections: safeRows(db.all(`SELECT id,${label} FROM providerConnections item
      WHERE provider='github' ORDER BY name,id LIMIT ?`, [LIMIT])),
    munitoConnections: safeRows(db.all(`SELECT id,${label} FROM providerConnections item
      WHERE provider='munito' AND authType='apikey' AND isActive=1 ORDER BY name,id LIMIT ?`, [LIMIT])),
    geminiConnections: safeRows(db.all(`SELECT id,${label} FROM providerConnections item
      WHERE provider='gemini' AND authType='apikey' AND isActive=1 ORDER BY name,id LIMIT ?`, [LIMIT])),
    truncated: keys.length > LIMIT || connections.length > LIMIT || openRouter.length > LIMIT };
}

async function jsonBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > 8192) {
      await reader.cancel();
      return null;
    }
    chunks.push(chunk.value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return null; }
}

function sameOrigin(request) {
  const host = request.headers.get("host") ?? new URL(request.url).host;
  const origin = request.headers.get("origin");
  return request.headers.get("x-smart-router-admin") === "1" && request.headers.get("sec-fetch-site") !== "cross-site" &&
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json" &&
    (origin === "https://" + host || origin === "http://" + host);
}

function save(db, input) {
  const result = writeSmartRouterPreferences(db, input);
  if (result === null) return reply({ code: "invalid_router_preferences" }, 400);
  return result ? reply({ preferences: result }) : reply({ code: "router_preferences_changed" }, 409);
}

function simulateGemini(db, input, now, proofKey, key) {
  const record = readApiKeyByKey(db, key);
  if (!record?.isActive || record.connectionPolicy.mode === "invalid") {
    return reply({ code: "local_key_policy_unavailable", dispatch: "not_authorized" }, 422);
  }
  const model = input.model.slice(7);
  const preferences = readSmartRouterPreferences(db);
  const evaluatedAt = now();
  const candidates = db.all(`SELECT id FROM providerConnections WHERE provider='gemini' AND authType='apikey' AND isActive=1
    ORDER BY id LIMIT ?`, [LIMIT]).filter(row => validId(row.id)).map(({ id }) => ({
    connectionId: id, provider: "gemini", model: input.model, path: "direct", active: true,
    cooldownUntil: null, mode: "observation", availability: { status: "unknown", reason: "incompatible" }, operationalPath: "unsupported",
  }));
  const connectionIds = record.connectionPolicy.mode === "restricted" ? record.connectionPolicy.connectionIds
    : candidates.map(candidate => candidate.connectionId);
  const modelAllowed = allowsDirectOpenAiModel(record, input.model);
  const plan = planSmartRoute({ strategy: preferences.strategy, priorityOrder: preferences.priorityOrder, evaluatedAt, candidates,
    request: { model: input.model, access: { connectionIds, models: modelAllowed ? [input.model] : [] }, policy: preferences } });
  const service = createGeminiProjectResources(db, { proofKey, now: () => evaluatedAt });
  for (const item of plan.considered) {
    if (!modelAllowed || !connectionIds.includes(item.connectionId)) continue;
    const facts = service.status(item.connectionId, model);
    if (facts?.resourceEconomics) item.evidence.geminiEconomics = facts.resourceEconomics;
  }
  return reply({ plan, diagnostics: [] });
}

async function simulate(db, input, now, proofKey) {
  if (!exactFields(input, ["action", "keyId", "model", "text", "maxCompletionTokens"]) ||
      !validId(input.keyId) || typeof input.model !== "string" || (!MODEL.test(input.model) && !isGeminiIdentity(input.model)) ||
      typeof input.text !== "string" || !input.text.trim() || Buffer.byteLength(input.text) > 2048 ||
      !Number.isInteger(input.maxCompletionTokens) || input.maxCompletionTokens < 1 || input.maxCompletionTokens > 256) {
    return reply({ code: "invalid_router_simulation" }, 400);
  }
  const key = db.get("SELECT key FROM apiKeys WHERE id=? AND isActive=1", [input.keyId])?.key;
  if (!key) return reply({ code: "local_key_policy_unavailable", dispatch: "not_authorized" }, 404);
  if (isGeminiIdentity(input.model)) return simulateGemini(db, input, now, proofKey, key);
  const local = new Request("http://localhost/v1/chat/completions", { method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ model: input.model, messages: [{ role: "user", content: input.text }],
      max_completion_tokens: input.maxCompletionTokens }) });
  const result = await createSmartRouterSnapshotAdapter(db, { now, budgetProofKey: proofKey, includeEconomics: true })
    .read(local, readSmartRouterPreferences(db), input.keyId);
  if (!result.snapshot) return reply({ code: result.reason, dispatch: "not_authorized" }, 422);
  // Only send the allowlisted plan and diagnostic codes, never its inputs.
  const plan = planSmartRoute(result.snapshot);
  for (const item of plan.considered) {
    const economics = result.economics?.get(item.connectionId);
    if (economics) item.evidence.resourceEconomics = economics;
  }
  return reply({ plan, reason: result.reason, diagnostics: result.diagnostics });
}

export function createSmartRouterAdminApi({ resolveSession = getDashboardAuthSession, read = getAdapter,
  verificationKey = budgetSimulationVerificationKey, now = Date.now, readProtectedFree = inspectProtectedFreeDiscovery,
  discoveryEnabled = openRouterDiscoveryEnabled, refreshLifecycle = refreshOpenRouterLifecycle,
  anthropicEnabled = anthropicAnalyticsEnabled, refreshAnthropic = refreshAnthropicAnalytics,
  copilotEnabled = copilotBillingEnabled, refreshCopilot = refreshCopilotBilling,
  geminiEnabled = geminiDiscoveryEnabled, refreshGemini = refreshGeminiLifecycle,
  munitoEnabled = munitoDiscoveryEnabled, refreshMunito = refreshMunitoLifecycle,
  readMultiProvider = inspectMultiProviderDiagnostics } = {}) {
  return async request => {
    try {
      const session = await resolveSession(request.cookies?.get("auth_token")?.value);
      if (session?.authenticated !== true) return reply({ code: "authentication_required" }, 401);
      if (session.oidc || session.saml) return reply({ code: "local_admin_required" }, 403);
      if (request.method === "GET") {
        const db = await read();
        const params = new URL(request.url).searchParams;
        if (params.has("anthropicResource")) {
          const id = params.get("anthropicResource");
          if (params.size !== 1 || !isAnthropicResourceId(id)) return reply({ code: "invalid_router_input" }, 400);
          const resource = createAnthropicLifecycle(db, { now }).status(id);
          return resource ? reply({ resource, dispatch: "not_authorized" }) : reply({ code: "invalid_router_input" }, 404);
        }
        if (params.has("copilotAccount")) {
          const id = params.get("copilotAccount");
          if (params.size !== 1 || !COPILOT_ACCOUNT.test(id)) return reply({ code: "invalid_router_input" }, 400);
          const resource = createCopilotLifecycle(db, { now }).status(id);
          return resource ? reply({ resource, dispatch: "not_authorized" }) : reply({ code: "invalid_router_input" }, 404);
        }
        let protectedFreeDiscovery;
        try { protectedFreeDiscovery = readProtectedFree(now); }
        catch { protectedFreeDiscovery = null; }
        let multiProvider;
        try { multiProvider = readMultiProvider(); } catch { multiProvider = null; }
        return (db.readTransaction ?? db.transaction).call(db, () =>
          reply({ ...options(db), preferences: readSmartRouterPreferences(db), protectedFreeDiscovery, multiProvider,
            openRouterDiscoveryEnabled: discoveryEnabled(), geminiDiscoveryEnabled: geminiEnabled(),
            munitoDiscoveryEnabled: munitoEnabled(), anthropicAnalyticsEnabled: anthropicEnabled(), anthropicResources: createAnthropicLifecycle(db, { now }).list(),
            copilotBillingEnabled: copilotEnabled(), copilotAccounts: createCopilotLifecycle(db, { now }).list() }));
      }
      if (request.method !== "POST" || !sameOrigin(request)) return reply({ code: "invalid_router_origin" }, 403);
      const input = await jsonBody(request);
      if (input?.action === "save_preferences") {
        const { action, ...settings } = input;
        return save(await read(), settings);
      }
      if (input?.action === "simulate") return await simulate(await read(), input, now, verificationKey());
      if (["read_munito_resources", "declare_munito_resource", "configure_munito_lifecycle",
        "refresh_munito_lifecycle"].includes(input?.action)) {
        const { action, connectionId } = input;
        const fields = { declare_munito_resource: ["declaration", "expectedRevision"],
          configure_munito_lifecycle: ["enabled", "intervalMinutes"] }[action] ?? [];
        if (!exactFields(input, ["action", "connectionId", ...fields]) || !validId(connectionId)) return reply({ code: "invalid_router_input" }, 400);
        const service = createMunitoLifecycle(await read(), { proofKey: verificationKey(), now });
        if (!service.status(connectionId)) return reply({ code: "invalid_router_input" }, 400);
        if (action === "declare_munito_resource") {
          const saved = service.declare(connectionId, input.declaration, input.expectedRevision);
          if (saved === false) return reply({ code: "router_preferences_changed" }, 409);
          if (!saved) return reply({ code: "invalid_router_input" }, 400);
        }
        if (action === "configure_munito_lifecycle" && !service.configure(connectionId, input.enabled, input.intervalMinutes)) {
          return reply({ code: "invalid_router_input" }, 400);
        }
        const refresh = action === "refresh_munito_lifecycle" ? await refreshMunito(connectionId) : null;
        return reply({ resource: service.status(connectionId), refresh, dispatch: "not_authorized" });
      }
      if (["declare_anthropic_resource", "configure_anthropic_analytics", "refresh_anthropic_analytics"].includes(input?.action)) {
        const { action } = input;
        const service = createAnthropicLifecycle(await read(), { proofKey: verificationKey(), now });
        let id = input.id;
        let refresh = null;
        if (action === "declare_anthropic_resource") {
          if (!exactFields(input, ["action", "declaration", "expectedRevision"])) return reply({ code: "invalid_router_input" }, 400);
          id = service.declare(input.declaration, input.expectedRevision);
          if (id === false) return reply({ code: "router_preferences_changed" }, 409);
          if (!id) return reply({ code: "invalid_router_input" }, 400);
        } else {
          const configure = action === "configure_anthropic_analytics";
          const fields = configure ? ["action", "id", "enabled", "intervalMinutes"] : ["action", "id"];
          if (!exactFields(input, fields) || !isAnthropicResourceId(id) || !service.status(id)?.collector ||
              (configure && !service.configure(id, input.enabled, input.intervalMinutes))) {
            return reply({ code: "invalid_router_input" }, 400);
          }
          if (!configure) refresh = await refreshAnthropic(id);
        }
        return reply({ resource: service.status(id), refresh, dispatch: "not_authorized" });
      }
      if (["read_copilot_resources", "declare_copilot_account", "configure_copilot_billing",
        "refresh_copilot_billing"].includes(input?.action)) {
        const { action } = input;
        const db = await read();
        const service = createCopilotLifecycle(db, { proofKey: verificationKey(), now });
        let id = input.id;
        if (action === "declare_copilot_account") {
          if (!exactFields(input, ["action", "declaration", "expectedRevision"])) return reply({ code: "invalid_router_input" }, 400);
          id = service.declare(input.declaration, input.expectedRevision);
          if (id === false) return reply({ code: "router_preferences_changed" }, 409);
        } else {
          const configure = action === "configure_copilot_billing";
          if (!exactFields(input, configure ? ["action", "id", "enabled", "intervalMinutes"] : ["action", "id"]) ||
              typeof id !== "string" || !COPILOT_ACCOUNT.test(id) ||
              !service.status(id) || (configure && !service.configure(id, input.enabled, input.intervalMinutes))) {
            return reply({ code: "invalid_router_input" }, 400);
          }
        }
        if (!id) return reply({ code: "invalid_router_input" }, 400);
        if (action === "refresh_copilot_billing" && !service.status(id).collector) return reply({ code: "invalid_router_input" }, 400);
        const refresh = action === "refresh_copilot_billing" ? await refreshCopilot(id) : null;
        return reply({ resource: service.status(id), refresh, dispatch: "not_authorized" });
      }
      if (["read_gemini_resources", "configure_gemini_lifecycle", "refresh_gemini_lifecycle",
        "bind_gemini_project", "declare_gemini_project"].includes(input?.action)) {
        const { action, connectionId, model } = input;
        const fields = {
          read_gemini_resources: model === undefined ? [] : ["model"],
          configure_gemini_lifecycle: ["enabled", "intervalMinutes"],
          refresh_gemini_lifecycle: [],
          bind_gemini_project: ["projectNumber", "expectedRevision"],
          declare_gemini_project: ["declaration"],
        }[action];
        if (!exactFields(input, ["action", "connectionId", ...fields]) || !validId(connectionId) ||
            (model !== undefined && !isGeminiModel(model))) return reply({ code: "invalid_router_input" }, 400);
        const db = await read();
        const proofKey = verificationKey();
        const service = createGeminiProjectResources(db, { proofKey, now });
        const lifecycle = createGeminiLifecycle(db, { proofKey, now });
        let result;
        if (action === "bind_gemini_project") result = service.bind(connectionId, input.projectNumber, input.expectedRevision);
        if (action === "declare_gemini_project") result = service.declare(connectionId, input.declaration);
        if (action === "configure_gemini_lifecycle") result = lifecycle.configure(connectionId, input.enabled, input.intervalMinutes);
        if (result === false) return reply({ code: "router_preferences_changed" }, 409);
        if (result === null || !lifecycle.status(connectionId)) return reply({ code: "invalid_router_input" }, 400);
        const refresh = action === "refresh_gemini_lifecycle" ? await refreshGemini(connectionId) : null;
        return (db.readTransaction ?? db.transaction).call(db, () => reply({ lifecycle: lifecycle.status(connectionId),
          resources: service.status(connectionId, model), refresh, dispatch: "not_authorized" }));
      }
      if (["read_openrouter_lifecycle", "configure_openrouter_lifecycle", "refresh_openrouter_lifecycle"].includes(input?.action)) {
        const { action, connectionId } = input;
        const configuration = action === "configure_openrouter_lifecycle";
        const fields = configuration ? ["action", "connectionId", "enabled", "intervalMinutes"] : ["action", "connectionId"];
        if (!exactFields(input, fields) || !validId(connectionId)) return reply({ code: "invalid_router_input" }, 400);
        const lifecycle = createOpenRouterLifecycle(await read(), { proofKey: verificationKey(), now });
        if (configuration && !lifecycle.configure(connectionId, input.enabled, input.intervalMinutes)) {
          return reply({ code: "invalid_router_input" }, 400);
        }
        const refresh = action === "refresh_openrouter_lifecycle" ? await refreshLifecycle(connectionId) : null;
        const lifecycleView = lifecycle.status(connectionId);
        return lifecycleView ? reply({ lifecycle: lifecycleView, refresh }) : reply({ code: "invalid_router_input" }, 400);
      }
      if (["list_openrouter_free", "read_openrouter_free", "refresh_openrouter_free"].includes(input?.action)) {
        const db = await read();
        const proofKey = verificationKey();
        if (discoveryEnabled()) {
          const { action, connectionId, model } = input;
          const listing = action === "list_openrouter_free";
          if (!exactFields(input, listing ? ["action", "connectionId"] : ["action", "connectionId", "model"]) ||
              !validId(connectionId) || (!listing && !exactOpenRouterModel(model))) return reply({ code: "invalid_router_input" }, 400);
          const service = createOpenRouterLifecycle(db, { proofKey, now });
          if (!service.status(connectionId)) return reply({ code: "invalid_router_input" }, 400);
          const refresh = action === "refresh_openrouter_free" ? await refreshLifecycle(connectionId, model) : null;
          const view = service.status(connectionId, { model });
          return view ? reply(listing ? { models: view.models, dispatch: "not_authorized" } :
            { freeDiscovery: view.freeDiscovery, refresh }) : reply({ code: "invalid_router_input" }, 400);
        }
        const result = await readOpenRouterFreeAdmin(db, input, { proofKey, now });
        return result ? reply(result) : reply({ code: "invalid_router_input" }, 400);
      }
      return reply({ code: "invalid_router_input" }, 400);
    } catch {
      return reply({ code: "router_information_unavailable" }, 503);
    }
  };
}
