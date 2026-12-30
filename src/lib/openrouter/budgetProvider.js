import { getModelLockKey, MODEL_LOCK_ALL } from "../../../open-sse/services/accountFallback.js";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { decimalBudgetRate } from "../budget/budget.js";
import { createBudgetExecutionBindings } from "../budget/budgetSimulationBindings.js";
import { createBudgetReservationRepository } from "../db/repos/budgetReservationRepo.js";
import { readApiKeyByKey } from "../db/repos/apiKeysRepo.js";
import { AGENT_BODY_BYTES } from "../quota/openAiGuardEstimate.js";
import { isDirectOpenAiConnection, hasProtectedOpenAiAuth, validTextRequest } from "../quota/openAiProtectedRequest.js";
import { OPENROUTER_CHAT, decimalShift, exactOpenRouterModel, nanoUsd, openRouterTokenRates, parseOpenRouterJson } from "../modelCatalog/openRouterCatalog.js";
import { PROTECTED_TOOL_FIELDS, readProtectedTools, readProtectedToolHistory, supportsProtectedTools, validProtectedToolCompletion, validOpenRouterReasoningDetails } from "./protectedTools.js";
import { describeFreeDiscovery, readFreeExecutionObservation } from "./freeDiscovery.js";

const receiptId = /^gen-[A-Za-z0-9_-]{1,150}$/;
const validAt = (e, at) => Number.isSafeInteger(e?.observedAt) && Number.isSafeInteger(e?.validUntil) &&
  e.observedAt <= at && at < e.validUntil && e.validUntil - e.observedAt <= 60_000;
const categoryOrder = ["input", "cachedInput", "cacheWrite", "output", "reasoning"];
const unavailable = reason => ({ snapshot: null, reason });
const REASONING_HISTORY_FIELDS = ["reasoning", "reasoning_content"];
const hasUnsupportedUsage = usage => usage?.deferred_tools_details || usage?.server_tool_use || usage?.server_tool_use_details ||
  usage?.cost_details?.server_tool_cost || usage?.prompt_tokens_details?.cache_write_tokens ||
  usage?.prompt_tokens_details?.audio_tokens || usage?.prompt_tokens_details?.video_tokens ||
  usage?.completion_tokens_details?.audio_tokens || usage?.completion_tokens_details?.image_tokens;
const hasCompleteUsage = usage => usage?.estimated !== true &&
  [usage?.prompt_tokens, usage?.completion_tokens, usage?.total_tokens].every(n => Number.isSafeInteger(n) && n >= 0) &&
  usage.prompt_tokens + usage.completion_tokens === usage.total_tokens && !hasUnsupportedUsage(usage);
const hasTerminalUsage = (json, allowTools) => Array.isArray(json.choices) && json.choices.length === 1 &&
  (["stop", "length"].includes(json.choices[0]?.finish_reason) ||
    (allowTools && json.choices[0]?.finish_reason === "tool_calls")) && hasCompleteUsage(json.usage);
const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

function parseOpenRouterTextRequest(input, canonical, agent) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { max_tokens: legacy, reasoning_effort: effort, messages, stream, stream_options: streamOptions, ...body } = input;
  if (Object.hasOwn(input, "max_tokens") &&
      (!Number.isSafeInteger(legacy) || legacy <= 0 ||
        (Object.hasOwn(body, "max_completion_tokens") && body.max_completion_tokens !== legacy))) return null;
  if (Object.hasOwn(input, "reasoning_effort") && !REASONING_EFFORTS.has(effort)) return null;
  if (stream !== undefined && typeof stream !== "boolean") return null;
  if (streamOptions !== undefined && (stream !== true || streamOptions?.include_usage !== true ||
      Object.keys(streamOptions).length !== 1)) return null;
  if (!Array.isArray(messages)) return null;
  const tools = readProtectedTools(body, stream);
  const history = tools && readProtectedToolHistory(messages, tools, { agent });
  if (!history) return null;
  for (const field of PROTECTED_TOOL_FIELDS) delete body[field];
  const textMessages = [], wireMessages = [];
  let hasReasoningHistory = false;
  for (const message of messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return null;
    if (message.role === "tool") {
      textMessages.push({ role: "user", content: message.content });
      wireMessages.push(message);
      continue;
    }
    const { role, content, tool_calls: calls, reasoning_details: details, refusal, ...metadata } = message;
    if (Object.hasOwn(message, "refusal") && (!calls || refusal !== null)) return null;
    if (Object.hasOwn(message, "reasoning_details")) {
      if (role !== "assistant" || stream || !validOpenRouterReasoningDetails(details)) return null;
      hasReasoningHistory = true;
    }
    const fields = Object.keys(metadata);
    if (fields.length > 0) {
      if (role !== "assistant" || fields.some(field => !REASONING_HISTORY_FIELDS.includes(field) ||
          (typeof metadata[field] !== "string" && !(calls && metadata[field] === null)))) return null;
      if (fields.length === 2 && metadata.reasoning !== metadata.reasoning_content) return null;
      hasReasoningHistory ||= fields.some(field => typeof metadata[field] === "string");
    }
    textMessages.push({ role, content: calls && content == null ? "" : content });
    // OpenRouter defines these as aliases. Keep one copy when Hermes sends both.
    const { reasoning_content: _alias, ...canonicalMessage } = message;
    wireMessages.push(fields.length === 2 ? canonicalMessage : message);
  }
  const output = body.max_completion_tokens ?? legacy;
  return validTextRequest({ ...body, messages: textMessages, max_completion_tokens: output }, canonical,
    { allowAssistantHistory: true }) ? { output, effort, hasReasoningHistory, stream: stream === true, tools, history, messages: wireMessages } : null;
}

export function createOpenRouterEvidenceStore(db, { proofKey, administrative = false }) {
  const scope = administrative ? "openRouterFreeDiscovery" : "openRouterResourceEvidence";
  const credential = id => {
    const row = db.get("SELECT data FROM providerConnections WHERE id=? AND provider='openrouter' AND authType='apikey' AND isActive=1", [id]);
    return row ? JSON.parse(row.data).apiKey : null;
  };
  const digest = (key, id, model, payload) => createHmac("sha256", proofKey)
    .update(JSON.stringify([key, id, model, payload])).digest();
  const recordKey = (id, model) => id + "/" + model;
  const statusScope = "openRouterResourceRefreshStatus";
  function writeEvidence(scope, id, model, key, payload) {
    db.run(`INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`,
      [scope, recordKey(id, model), JSON.stringify({ payload, mac: digest(key, id, model, payload).toString("hex") })]);
  }
  function readScoped(scope, id, model) {
    const key = credential(id);
    const row = db.get("SELECT value FROM kv WHERE scope=? AND key=?", [scope, recordKey(id, model)]);
    if (!key || !row) return null;
    const { payload, mac } = JSON.parse(row.value);
    const signature = Buffer.from(mac ?? "", "hex");
    return signature.length === 32 && timingSafeEqual(signature, digest(key, id, model, payload)) ? payload : null;
  }
  return {
    async refresh(id, model, client, apiKey) {
      if (!apiKey || apiKey !== credential(id) || !exactOpenRouterModel(model)) throw new Error("OpenRouter credential scope changed");
      let payload;
      try {
        payload = await client.inspect({ model, apiKey });
      } catch (error) {
        if (!administrative) db.transaction(() => {
          if (apiKey === credential(id)) writeEvidence(statusScope, id, model, apiKey, {
            state: error?.code === "rate_limited" ? "rate_limited" : "refresh_failed",
          });
        });
        throw error;
      }
      db.transaction(() => {
        if (apiKey !== credential(id)) throw new Error("OpenRouter credential scope changed");
        const previous = administrative ? db.get("SELECT value FROM kv WHERE scope=? AND key=?", [scope, recordKey(id, model)]) : null;
        if (previous && JSON.parse(previous.value).payload.catalog?.observedAt > payload.catalog?.observedAt) return;
        writeEvidence(scope, id, model, apiKey, payload);
        if (!administrative) db.run("DELETE FROM kv WHERE scope=? AND key=?", [statusScope, recordKey(id, model)]);
      });
      return payload;
    },
    read: (id, model) => readScoped(scope, id, model),
    refreshStatus: (id, model) => readScoped(statusScope, id, model),
  };
}

export function createOpenRouterBudgetProvider({ db, model, proofKey, now = Date.now, toolDiagnostics, scopedConnectionId, agent = false,
  evidenceStore = createOpenRouterEvidenceStore(db, { proofKey }), readEvidence = evidenceStore.read }) {
  if (!exactOpenRouterModel(model)) throw new Error("OpenRouter budget requires an exact model variant");
  const canonical = "openrouter/" + model;
  const bindings = createBudgetExecutionBindings(db, { proofKey, now, provider: "openrouter" });
  function unavailableEvidence(connectionId, fallback) {
    const last = evidenceStore.refreshStatus(connectionId, model)?.state;
    return { reason: last === "rate_limited" ? "openrouter_rate_limited" :
      last === "refresh_failed" ? "openrouter_evidence_refresh_failed" : fallback };
  }

  function observe(connectionId, binding, at) {
    const evidence = readEvidence(connectionId, model);
    if (!evidence) return unavailableEvidence(connectionId, "openrouter_evidence_missing");
    const { model: row, endpoints, key } = evidence;
    if (!row || row.id !== model || !row.exactSelection || !row.textOnly || row.provenance?.scope !== "credential_catalog") {
      return { reason: "openrouter_endpoint_unavailable" };
    }
    if (!key?.evidence) return unavailableEvidence(connectionId, "openrouter_evidence_missing");
    if (!validAt(row.provenance, at) || !validAt(key.evidence, at)) {
      return unavailableEvidence(connectionId, "openrouter_evidence_expired");
    }
    const matched = endpoints.filter(endpoint => endpoint.tag === binding.route.endpoint ||
      endpoint.tag?.startsWith(binding.route.endpoint + "/"));
    const [endpoint] = matched;
    if (matched.length !== 1 || endpoints.some(item => item.tag === null) || endpoint.tag !== binding.route.endpoint ||
        endpoint.provenance.scope !== model) return { reason: "openrouter_endpoint_unavailable" };
    if (!validAt(endpoint.provenance, at)) return unavailableEvidence(connectionId, "openrouter_evidence_expired");
    if (endpoint.status !== 0 || !endpoint.providerName || !endpoint.contextLength ||
        !endpoint.maxOutput || !endpoint.parameters.includes("max_tokens")) return { reason: "openrouter_endpoint_unavailable" };
    const rates = openRouterTokenRates(endpoint);
    if (!rates) return { reason: "openrouter_tariff_unverified" };
    if (categoryOrder.some(category => decimalBudgetRate(rates[category]) !== decimalBudgetRate(binding.tariff.rates[category])) ||
        binding.tariff.priceKind !== "standard" || (model.endsWith(":free") && Object.values(rates).some(rate => rate !== "0"))) {
      return { reason: "openrouter_tariff_changed" };
    }
    const contextLength = Math.min(row.contextLength ?? endpoint.contextLength, endpoint.contextLength);
    return { endpoint, rates, key, contextLength, modelParameters: row.parameters };
  }

  function prepareWire(body, connectionId, binding, at) {
    if (binding.reason) return { reason: "openrouter_route_not_approved" };
    const input = parseOpenRouterTextRequest(body, canonical, agent);
    if (!input) return { reason: "unsupported_direct_request" };
    const observation = observe(connectionId, binding, at);
    if (observation.reason) return observation;
    if (input.output > binding.profile.maxCompletionTokens || input.output > observation.endpoint.maxOutput) {
      return { reason: "openrouter_output_limit_exceeded" };
    }
    if (((input.effort !== undefined || input.hasReasoningHistory) && !observation.endpoint.parameters.includes("reasoning")) ||
        !supportsProtectedTools(observation, input.tools, input.history, { agent })) return { reason: "openrouter_parameters_unsupported" };
    const { rates } = observation;
    return { wire: { model, messages: input.messages, max_tokens: input.output, stream: input.stream, ...input.tools.fields,
      ...(input.effort !== undefined && { reasoning: { effort: input.effort } }),
      provider: { only: [binding.route.endpoint], order: [binding.route.endpoint], allow_fallbacks: false,
        require_parameters: true, max_price: { prompt: JSON.rawJSON(rates.input), completion: JSON.rawJSON(rates.output), request: 0, image: 0 } } } };
  }

  function prepare(body, connectionId) {
    const at = now();
    return prepareWire(body, connectionId, bindings.resolve(connectionId, model, at), at).wire ?? null;
  }

  function estimate(body, binding, connectionId, at) {
    const observation = observe(connectionId, binding, at);
    const inputBytes = Buffer.byteLength(body);
    if (observation.reason) return observation;
    if (inputBytes > binding.profile.maxBodyBytes) return { reason: "openrouter_context_unavailable" };
    const wire = JSON.parse(body);
    const tools = readProtectedTools(wire, wire.stream);
    const history = tools && readProtectedToolHistory(wire.messages, tools, { agent });
    if (!history || !supportsProtectedTools(observation, tools, history, { agent }) ||
        ((wire.reasoning !== undefined || wire.messages.some(message => Object.hasOwn(message, "reasoning_details") ||
          Object.hasOwn(message, "reasoning") || Object.hasOwn(message,"reasoning_content"))) &&
          !observation.endpoint.parameters.includes("reasoning"))) {
      return { reason: "openrouter_parameters_unsupported" };
    }
    const output = wire.max_tokens;
    const endpoint = observation.endpoint;
    if (!Number.isSafeInteger(output) || output < 1 || output > binding.profile.maxCompletionTokens || output > endpoint.maxOutput) {
      return { reason: "openrouter_output_limit_exceeded" };
    }
    const input = (BigInt(inputBytes) * BigInt(binding.profile.inputPaddingPercent) + 99n) / 100n;
    if (input + BigInt(output) > BigInt(observation.contextLength) || (endpoint.maxInput !== null && input > BigInt(endpoint.maxInput))) {
      return { reason: "openrouter_context_unavailable" };
    }
    return { usage: { input: String(input), output: String(output), cachedInput: "0", cacheWrite: "0", reasoning: "0" },
      endpoint: { tag: endpoint.tag, providerName: endpoint.providerName }, keyRemaining: observation.key.remaining,
      observedAt: endpoint.provenance.observedAt, validUntil: endpoint.provenance.validUntil };
  }

  function receipt(json, proof, toolCompletion = false) {
    if (typeof json?.id !== "string" || !receiptId.test(json.id)) return null;
    const usage = json?.usage;
    const byok = typeof usage?.is_byok === "boolean" ? usage.is_byok : null;
    const reportedCostUsd = decimalShift(usage?.cost);
    const routeMatches = !json.error && json.model === model && json.provider === proof.endpoint?.providerName;
    const attributable = routeMatches && byok === false && hasTerminalUsage(json, toolCompletion) &&
      reportedCostUsd !== null && reportedCostUsd.length <= 80 && nanoUsd(reportedCostUsd) !== null;
    return { generationId: json.id, reportedCostUsd: reportedCostUsd?.length <= 80 ? reportedCostUsd : null, byok, attributable };
  }

  function jsonReceipt(json, proof, status, headerId) {
    if (json?.id != null && headerId != null && json.id !== headerId) return null;
    const evidence = receipt(json, proof, true);
    if (!evidence) return json?.id == null ? receipt({ id: headerId }, proof) : null;
    if (status !== 200 || json.error || json.model !== model || json.provider !== proof.endpoint?.providerName ||
        evidence.byok === true || hasUnsupportedUsage(json.usage)) return { ...evidence, attributable: false };
    return { ...evidence, measuredUsageComplete: hasTerminalUsage(json, true), scope: { bindingRevision: proof.bindingRevision, model,
      endpoint: proof.endpoint.tag, providerName: proof.endpoint.providerName } };
  }

  function authorizedKey(key, expectedKeyId, connectionId) {
    const record = readApiKeyByKey(db, key);
    if (!record?.isActive || record.id !== expectedKeyId || record.access?.restricted !== true ||
        (!scopedConnectionId && record.access.allow.length !== 1) || !record.access.allow.includes(canonical) || record.connectionPolicy.mode !== "restricted" ||
        (connectionId && !record.connectionPolicy.connectionIds.includes(connectionId))) return null;
    return scopedConnectionId ? record.connectionPolicy.connectionIds.filter(id => id === scopedConnectionId)
      : record.connectionPolicy.connectionIds;
  }

  async function read(request, routing, expectedKeyId) {
    if (!hasProtectedOpenAiAuth(request)) return unavailable("direct_local_key_required");
    if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? "") ||
        Number(request.headers.get("content-length")) > AGENT_BODY_BYTES) return unavailable("unsupported_direct_request");
    const parts = [];
    let bytes = 0;
    if (!request.body) return unavailable("unsupported_direct_request");
    for await (const part of request.body) {
      bytes += part.byteLength;
      if (bytes > AGENT_BODY_BYTES) return unavailable("unsupported_direct_request");
      parts.push(part);
    }
    let input;
    try { input = JSON.parse(Buffer.concat(parts)); }
    catch { return unavailable("unsupported_direct_request"); }
    if (!parseOpenRouterTextRequest(input, canonical, agent)) return unavailable("unsupported_direct_request");
    const key = request.headers.get("authorization").split(/[ \t]+/)[1];
    const comparisonKey = randomUUID(), at = now();
    const connectionIds = authorizedKey(key, expectedKeyId);
    if (!connectionIds) return unavailable("local_key_policy_unavailable");
    const budgetSelections = new Map(), diagnostics = [];
    function quote(connectionId, checkDailyLimit = true) {
      const evaluatedAt = now();
      const binding = bindings.resolve(connectionId, model, evaluatedAt);
      const { wire, reason } = prepareWire(input, connectionId, binding, evaluatedAt);
      if (reason) return { reason };
      const serialized = JSON.stringify(wire);
      const estimateResult = estimate(serialized, binding, connectionId, now());
      if (!estimateResult.usage) return { reason: estimateResult.reason };
      const view = createBudgetReservationRepository(db, { now }).inspectSubmission({ scopeId: binding.scopeId,
        provider: "openrouter", model, tariffRevision: binding.tariff.revision, usage: estimateResult.usage, previewOpening: true });
      if (checkDailyLimit && view.reasons?.includes("daily_submission_limit_reached")) return { reason: "daily_submission_limit_reached" };
      const shifted = decimalShift(estimateResult.keyRemaining, 9);
      const remaining = shifted?.split(".")[0] ?? null;
      const fitsKey = remaining === null || (view.estimatedAmount != null && BigInt(remaining) >= BigInt(view.estimatedAmount));
      return { serialized, estimateResult, view, binding, fitsKey };
    }

    const candidates = connectionIds.flatMap(connectionId => {
      const row = db.get("SELECT data,isActive FROM providerConnections WHERE provider='openrouter' AND id=?", [connectionId]);
      if (!row || !isDirectOpenAiConnection(JSON.parse(row.data))) return [];
      const data = JSON.parse(row.data);
      const cooldowns = [data[getModelLockKey(model)], data[MODEL_LOCK_ALL], data.rateLimitedUntil].filter(value => value != null && value !== "");
      const lockedUntil = cooldowns.length ? Math.max(...cooldowns.map(value => typeof value === "string" ? Date.parse(value) : NaN)) : null;
      const item = { connectionId, model: canonical, provider: "openrouter", path: "direct", active: row.isActive === 1,
        cooldownUntil: lockedUntil, mode: "budget_manager", operationalPath: "unsupported",
        availability: { status: ["error","unavailable","expired"].includes(data.testStatus) ? "unavailable" : "unknown", reason: "incompatible" } };
      const current = quote(connectionId);
      if (model.endsWith(":free")) {
        try {
          const catalog = readEvidence(connectionId, model);
          const binding = current?.binding ?? bindings.resolve(connectionId, model, at);
          const history = readFreeExecutionObservation(db, { connectionId, model, binding, at });
          diagnostics.push({ connectionId, freeDiscovery: describeFreeDiscovery(model, catalog, at, history) });
        } catch {
          diagnostics.push({ connectionId, issue: "openrouter_free_diagnostics_unavailable" });
        }
      }
      if (current.reason) {
        diagnostics.push({ connectionId, issue: current.reason });
        return [item];
      }
      const { serialized, estimateResult, view, binding, fitsKey } = current;
      const time = { observedAt: estimateResult.observedAt, validUntil: estimateResult.validUntil };
      if (item.availability.status !== "unavailable") item.availability = { status: "available", source: "provider_catalog", ...time };
      item.financial = { connectionId, mode: "budget_manager", model: canonical, comparisonKey, ...time,
        quality: "estimated", source: "local_budget", riskAcceptance: "valid",
        status: view.fits === true && view.state === "available" && fitsKey ? "fits" : view.state === "limited" || !fitsKey ? "exhausted" : "unknown" };
      item.operationalPath = "ready_for_revalidation";
      if (view.estimatedAmount != null) item.cost = { connectionId, model: canonical, comparisonKey, ...time,
        currency: "USD", basis: "estimated", estimateGroup: binding.profile.inputPaddingPercent, amount: view.estimatedAmount };
      if (item.financial.status === "fits") budgetSelections.set(connectionId, { isCurrent: final => {
        if (final !== serialized || !authorizedKey(key, expectedKeyId, connectionId)) return false;
        const updated = db.get("SELECT data FROM providerConnections WHERE id=?", [connectionId]);
        if (!updated || updated.data !== row.data) return false;
        const next = quote(connectionId, false);
        return next?.serialized === final && next.binding.revision === binding.revision && next.fitsKey &&
          next.estimateResult.endpoint.providerName === estimateResult.endpoint.providerName;
      } });
      return [item];
    });
    return { diagnostics, budgetSelections, snapshot: { strategy: routing.strategy, evaluatedAt: at,
      priorityOrder: routing.priorityOrder.filter(id => connectionIds.includes(id)), candidates,
      request: { model: canonical, access: { models: [canonical], connectionIds }, comparisonKey, policy: routing } } };
  }

  return { id: "openrouter", url: OPENROUTER_CHAT, prepare, estimate, receipt, jsonReceipt, parse: parseOpenRouterJson,
    validateRequest: input => Boolean(parseOpenRouterTextRequest(input, canonical, agent)),
    validateCompletion: (json, wire) => validProtectedToolCompletion(json, wire, { agent }), toolDiagnostics, read };
}
