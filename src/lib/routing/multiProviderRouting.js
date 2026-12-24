import { randomUUID } from "node:crypto";
import { decimalBudgetRate } from "../budget/budget.js";
import { BUDGET_EXECUTION_BINDINGS_SCOPE } from "../budget/budgetExecutionConstants.js";
import { createBudgetExecutionBindings } from "../budget/budgetSimulationBindings.js";
import { readApiKeyByKey } from "../db/repos/apiKeysRepo.js";
import { assertQuotaEnforcementStorage } from "../db/repos/reservationTransaction.js";
import { historyAffinity } from "../gemini/conversation.js";
import { createGeminiBudgetProvider } from "../gemini/budgetProvider.js";
import { isGeminiModel } from "../modelCatalog/geminiCatalog.js";
import { exactOpenRouterModel } from "../modelCatalog/openRouterCatalog.js";
import { createOpenRouterBudgetProvider } from "../openrouter/budgetProvider.js";
import { claimGuardPilotOwner } from "../quota/guardPilotFiles.js";
import { validTextRequest } from "../quota/openAiProtectedRequest.js";
import { openBudgetExecutionEpoch } from "./budgetManagerExecution.js";
import { planSmartRoute } from "./smartRouter.js";
import { readSmartRouterPreferences, validId } from "./smartRouterPreferences.js";

const refuse = (status, code) => Response.json({ error: { code } }, { status });
export const validLogicalModel = value => typeof value === "string" && /^piporouter\/[a-z][a-z0-9-]{0,39}$/.test(value);
const dial = new Set(["openrouter", "gemini"]);

function noSend(db, requestId, connectionId, epochId) {
  return db.get(`SELECT a.id FROM inferenceAttempts a
    JOIN inferenceCoverageEpochs e ON e.id=a.epochId AND e.barrierCertified=1 AND e.closedAt IS NULL AND e.gapAt IS NULL
    JOIN inferenceAttemptEvents f ON f.attemptId=a.id AND f.kind='finish'
    LEFT JOIN budgetCommitments b ON b.attemptId=a.id
    WHERE a.requestId=? AND a.connectionId=? AND a.epochId=? AND a.state='not_sent'
      AND json_extract(f.details,'$.noSendEvidence')='before_transport_invocation'
      AND (b.attemptId IS NULL OR (b.state='released' AND b.barrierEventId IS NULL))
      AND NOT EXISTS(SELECT 1 FROM inferenceAttempts prior WHERE prior.requestId=a.requestId AND prior.dispatchAt IS NOT NULL)`,
  [requestId, connectionId, epochId])?.id;
}

function loopback(value) {
  const url = new URL(value);
  return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port &&
    url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash;
}

/** One isolated owner. Candidate budgets remain independent. */
export function createMultiProviderRouting({ db, expectedKeyId, proofKey, config, verifyGeminiProject, loopbackOrigins, trialProvider, trialDiagnostic,
  now = Date.now, timeoutMs, isGatewayCurrent }) {
  const { logicalModel, routes, conversations = false } = config;
  const trial = trialProvider !== undefined;
  const caps = { gemini: 3, openrouter: 1 };
  if (trial ? (!dial.has(trialProvider) || !conversations || config.liveValidation !== true)
    : config.liveValidation !== undefined || !loopbackOrigins) {
    throw new Error("Multi-provider validation requires an explicit isolated trial");
  }
  if (typeof conversations !== "boolean" || !validLogicalModel(logicalModel) || !Array.isArray(routes) || routes.length !== 2 ||
      routes.some(route => !dial.has(route?.provider) || !validId(route.connectionId) || (loopbackOrigins && !loopback(loopbackOrigins[route.provider])) ||
        (route.provider === "gemini" ? !isGeminiModel(route.model)
          : !exactOpenRouterModel(route.model) || !route.model.endsWith(":free"))) ||
      new Set(routes.map(route => route.provider)).size !== 2 || new Set(routes.map(route => route.connectionId)).size !== 2) {
    throw new Error("Multi-provider routing requires one isolated loopback route per supported provider");
  }
  assertQuotaEnforcementStorage(db);
  const file = db.all("PRAGMA database_list").find(row => row.name === "main")?.file;
  const release = claimGuardPilotOwner(file);
  const engines = new Map();
  const pending = new Set();
  const instanceId = randomUUID();
  let closing;
  const configCurrent = () => JSON.stringify(JSON.parse(db.get(
    "SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'")?.value ?? "null")) === JSON.stringify(config);
  try {
    for (const { provider, model, connectionId } of routes) {
      const options = { db, model, proofKey, now, scopedConnectionId: connectionId };
      const bindings = createBudgetExecutionBindings(db, { now, proofKey, provider });
      const adapter = provider === "gemini" ? createGeminiBudgetProvider({ ...options, verify: verifyGeminiProject, conversation: conversations })
        : createOpenRouterBudgetProvider(options);
      const engine = openBudgetExecutionEpoch({ db, model, connectionIds: [connectionId], proofKey, instanceId,
        now, timeoutMs, loopbackOrigin: loopbackOrigins?.[provider], providerAdapter: adapter });
      engines.set(connectionId, { bindings, adapter, engine });
    }
  } catch (error) {
    try { for (const { engine } of engines.values()) engine.close(); } finally { release(); }
    throw error;
  }

  function independentScopes() {
    const scopes = routes.map(({ connectionId, model, provider }) => {
      const bound = db.get("SELECT json_extract(value,'$.scopeId') AS scope FROM kv WHERE scope=? AND key=?",
        [BUDGET_EXECUTION_BINDINGS_SCOPE, connectionId + "/" + model])?.scope;
      if (!bound || db.get("SELECT 1 FROM budgetCommitments WHERE scopeId=? AND provider<>? LIMIT 1", [bound, provider])) return null;
      return bound;
    });
    return scopes.every(Boolean) && scopes[0] !== scopes[1];
  }

  function report(requested, considered, selected) {
    try {
      db.run(`INSERT INTO kv(scope,key,value) VALUES ('multiProviderDiagnostics','latest',?)
         ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`,
      [JSON.stringify({ at: now(), requested, considered, selected })]);
    } catch { /* Advisory diagnostics do not affect dispatch. */ }
  }

  function trialCapacity(provider) {
    if (!trial) return true;
    if (provider !== trialProvider || db.get("SELECT 1 FROM budgetCommitments WHERE state='dispatch_possible' LIMIT 1")) return false;
    return db.get("SELECT COUNT(*) AS used FROM inferenceAttempts WHERE provider=? AND dispatchAt IS NOT NULL", [provider]).used < caps[provider];
  }

  async function route(request) {
    const limit = conversations ? 65536 : 8192;
    if (!request.body || Number(request.headers.get("content-length")) > limit) return refuse(400, "unsupported_direct_request");
    const chunks = [];
    let length = 0;
    for await (const part of request.body) {
      length += part.byteLength;
      if (length > limit) return refuse(400, "unsupported_direct_request");
      chunks.push(part);
    }
    let input;
    try { input = JSON.parse(Buffer.concat(chunks)); } catch { return refuse(400, "unsupported_direct_request"); }
    const requested = input?.model;
    if (typeof requested !== "string" || !Array.isArray(input.messages) || !input.messages.length ||
        (conversations ? (input.stream !== undefined && input.stream !== false) :
          (!validTextRequest(input, requested) || input.messages.length !== 1 ||
            input.messages[0].role !== "user" || !input.messages[0].content.trim()))) return refuse(400, "unsupported_direct_request");
    const logical = requested === logicalModel;
    const affinity = conversations ? historyAffinity(input.messages) : null;
    if (affinity === "incompatible") return refuse(403, "multi_provider_history_incompatible");
    const eligibleRoutes = routes.filter(({ provider, model }) => logical || requested === provider + "/" + model);
    if (!eligibleRoutes.length) return refuse(403, "model_not_authorized");
    const key = request.headers.get("authorization").split(/[ \t]+/)[1];
    const authorized = () => {
      const entry = readApiKeyByKey(db, key);
      return entry?.id === expectedKeyId && entry.isActive && entry.access?.restricted === true &&
        entry.access.allow.includes(requested) && entry.connectionPolicy.mode === "restricted" ? entry : null;
    };
    if (!authorized()) return refuse(403, "local_key_policy_unavailable");
    const routing = readSmartRouterPreferences(db);
    if (routing.strategy !== "priority_order") return refuse(403, "multi_provider_priority_required");
    if (!independentScopes()) return refuse(403, "multi_provider_shared_scope");
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    const context = { requestId: randomUUID(), receivedAt: now(), requestedModel: requested };
    let previous, prior, previousResponse;
    const tried = new Set();
    const current = () => !closing && !request.signal.aborted && isGatewayCurrent() && configCurrent() &&
      authorized() && independentScopes() && readSmartRouterPreferences(db).revision === routing.revision &&
      (!previous || noSend(db, context.requestId, prior.connectionId, prior.epochId) === previous);

    while (current()) {
      const considered = [], choices = [];
      for (const item of eligibleRoutes) {
        const { provider, model, connectionId } = item;
        if (tried.has(connectionId)) {
          considered.push({ provider, model, eligible: false, reasons: ["previous_attempt_not_sent"] });
          continue;
        }
        const { adapter, engine, bindings } = engines.get(connectionId);
        const canonical = provider + "/" + model;
        const exact = new Request(request.url, { method: "POST", headers, signal: request.signal,
          body: JSON.stringify({ ...input, model: canonical }) });
        const binding = bindings.resolve(connectionId, model, now());
        const candidate = { provider, model, eligible: false, reasons: [] };
        considered.push(candidate);
        if (!trialCapacity(provider)) {
          candidate.reasons = [provider === trialProvider ? "trial_capacity_unavailable" : "trial_provider_not_selected"];
          continue;
        }
        if (affinity && affinity !== provider) {
          candidate.reasons = ["multi_provider_history_incompatible"];
          continue;
        }
        const access = authorized();
        if (!access?.access.allow.includes(canonical) || !access.connectionPolicy.connectionIds.includes(connectionId)) {
          candidate.reasons = ["connection_or_model_not_authorized"];
          continue;
        }
        if (binding.reason || !Object.values(binding.tariff.rates).every(rate => decimalBudgetRate(rate) === 0n)) {
          candidate.reasons = [binding.reason ?? "multi_provider_zero_tariff_required"];
          continue;
        }
        const result = await adapter.read(exact.clone(), routing, expectedKeyId);
        if (trial && result.reason === "unsupported_direct_request") {
          try { trialDiagnostic?.({ provider, attemptId: null, category: "request_conversion", phase: "planning" }); }
          catch { /* Diagnostics never change admission. */ }
        }
        const plan = result.snapshot && planSmartRoute(result.snapshot);
        const choice = result.budgetSelections?.get(connectionId);
        candidate.reasons = result.reason ? [result.reason] : [...(result.diagnostics?.filter(row => row.connectionId === connectionId)
          .map(row => row.issue).filter(Boolean) ?? []), ...(plan?.considered.find(row => row.connectionId === connectionId)?.reasons ?? [])];
        if (!choice || !plan?.order.includes(connectionId)) continue;
        candidate.eligible = true;
        choices.push({ item, exact, engine, choice, revision: binding.revision, bindings });
      }
      choices.sort((a,b) => {
        const rank = id => routing.priorityOrder.includes(id) ? routing.priorityOrder.indexOf(id) : Infinity;
        return rank(a.item.connectionId) - rank(b.item.connectionId) || routes.indexOf(a.item) - routes.indexOf(b.item);
      });
      const selected = choices[0];
      report(requested, considered, selected ? selected.item.provider : null);
      if (!selected || !current()) return previousResponse ?? refuse(403, "multi_provider_no_eligible_route");
      const { item, exact, engine, choice, revision, bindings } = selected;
      const response = await engine.handle(item.connectionId, exact, body => current() && engine.isCurrent() && trialCapacity(item.provider) &&
        bindings.resolve(item.connectionId, item.model, now()).revision === revision && choice.isCurrent(body),
      { ...context, previousAttemptId: previous, diagnostic: trial ? trialDiagnostic : undefined });
      const predecessor = !trial && !response.ok && logical && !request.signal.aborted &&
        noSend(db, context.requestId, item.connectionId, engine.epochId);
      if (!predecessor) return response;
      previousResponse = response;
      previous = predecessor;
      prior = { connectionId: item.connectionId, epochId: engine.epochId };
      tried.add(item.connectionId);
    }
    return previousResponse ?? refuse(403, "multi_provider_admission_unavailable");
  }

  return {
    async handle(request) {
      if (closing) return refuse(503, "multi_provider_closed");
      const work = route(request);
      pending.add(work);
      try { return await work; }
      catch { return refuse(503, "multi_provider_unavailable"); }
      finally { pending.delete(work); }
    },
    close() {
      closing ??= (async () => {
        await Promise.allSettled(pending);
        try { for (const { engine } of engines.values()) engine.close(); }
        finally { release(); }
      })();
      return closing;
    },
  };
}
