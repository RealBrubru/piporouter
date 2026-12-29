import { randomUUID } from "node:crypto";
import { decimalBudgetRate } from "../budget/budget.js";
import { createBudgetExecutionBindings } from "../budget/budgetSimulationBindings.js";
import { createBudgetReservationRepository } from "../db/repos/budgetReservationRepo.js";
import { readApiKeyByKey } from "../db/repos/apiKeysRepo.js";
import { hasProtectedOpenAiAuth, validTextRequest } from "../quota/openAiProtectedRequest.js";
import { isAnthropicModel } from "../modelCatalog/anthropicCatalog.js";
import { ANTHROPIC_COUNTED_MODEL, ANTHROPIC_PILOT_CONTEXT, ANTHROPIC_PILOT_OUTPUT, ANTHROPIC_PILOT_PROMPT, ANTHROPIC_VERSION,
  anthropicPilotInputBound, anthropicPilotWire, anthropicReviewedRates, anthropicWireDigest } from "./countedPilot.js";
import { eligibleAnthropicPilotFollowup } from "./rejectedPilot.js";
import { describeAnthropicError, normalizeAnthropicError } from "./messagesError.js";
import { isAnthropicOrganization, isAnthropicWorkspace } from "./analyticsClient.js";

const MODEL = "claude-sonnet-5-6";
const SONNET_MAX_INPUT_TOKENS = 1_000_000;
const MAX_REQUEST_BYTES = 8192;
const MAX_OUTPUT_TOKENS = 256;
const categories = ["input", "output", "cachedInput", "cacheWrite", "cacheWrite1h", "reasoning"];
const isThinking = part => ["thinking", "redacted_thinking"].includes(part?.type);
const stops = { end_turn: "stop", max_tokens: "length" };
const deny = reason => ({ snapshot: null, reason });
const count = value => Number.isSafeInteger(value) && value >= 0;
const requestId = value => typeof value === "string" && /^req_[A-Za-z0-9_-]{1,140}$/.test(value);
const messageId = value => typeof value === "string" && /^msg_[A-Za-z0-9_-]{1,140}$/.test(value);

function normalizeUsage(usage) {
  const fresh = usage?.input_tokens;
  const cached = usage?.cache_read_input_tokens;
  const writeTotal = usage?.cache_creation_input_tokens;
  const output = usage?.output_tokens;
  if (![fresh, cached, writeTotal, output].every(count)) return null;
  const write5m = usage.cache_creation == null && writeTotal === 0 ? 0 : usage.cache_creation?.ephemeral_5m_input_tokens;
  const write1h = usage.cache_creation == null && writeTotal === 0 ? 0 : usage.cache_creation?.ephemeral_1h_input_tokens;
  const thinking = usage.output_tokens_details?.thinking_tokens ?? null;
  const input = fresh + cached + writeTotal;
  const completeCache = count(write5m) && count(write1h) && write5m + write1h === writeTotal;
  if (!count(input) || !count(input + output) || (thinking !== null && (!count(thinking) || thinking > output))) return null;
  return { inputTokens: String(input), outputTokens: String(output), cachedInputTokens: String(cached),
    cacheWrite5mTokens: completeCache ? String(write5m) : null, cacheWrite1hTokens: completeCache ? String(write1h) : null,
    reasoningTokens: thinking === null ? null : String(thinking) };
}

function countedUsage(usage) {
  // The fixed counted request has no cache_control. Treat nullable counters as
  // inapplicable only while there is no evidence to the contrary.
  if ((usage.cache_read_input_tokens ?? 0) === 0 && (usage.cache_creation_input_tokens ?? 0) === 0 &&
      usage.cache_creation == null) {
    return { ...usage, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  }
  return usage;
}

function hasCompleteUsage(usage) {
  const measured = normalizeUsage(usage);
  return Boolean(measured && measured.cacheWrite5mTokens !== null && measured.cacheWrite1hTokens !== null);
}

function sameRates(actual, expected) {
  return categories.every(category => {
    const rate = decimalBudgetRate(actual?.[category]);
    return rate !== null && rate === decimalBudgetRate(expected[category]);
  });
}

function receipt(headers, json) {
  const id = headers.get("request-id");
  const organizationId = headers.get("anthropic-organization-id");
  const workspaceId = headers.get("anthropic-workspace-id");
  if (!requestId(id)) return null;
  return { requestId: id, messageId: messageId(json?.id) ? json.id : null,
    organizationId: isAnthropicOrganization(organizationId) ? organizationId : null,
    workspaceId: isAnthropicWorkspace(workspaceId) ? workspaceId : null,
    ...(json?.upstreamError ? { upstreamError: json.upstreamError } : {}),
    ...(json?.usageCheck ? { usageCheck: json.usageCheck } : {}) };
}

export function createAnthropicBudgetProvider({ db, model, proofKey, verify, connectionId, nativePilot = false, followupAttemptId, now = Date.now }) {
  const counted = model === ANTHROPIC_COUNTED_MODEL;
  if ((!counted && (model !== MODEL || nativePilot)) || typeof verify !== "function") throw new Error("Anthropic loopback evidence is required");
  const canonical = "anthropic/" + model;
  const bindings = createBudgetExecutionBindings(db, { proofKey, now, provider: "anthropic" });
  const budget = createBudgetReservationRepository(db, { now });
  const reviewed = anthropicReviewedRates(model);
  const modelCeiling = counted ? ANTHROPIC_PILOT_CONTEXT : SONNET_MAX_INPUT_TOKENS;
  const connection = () => db.get("SELECT data FROM providerConnections WHERE id=? AND provider='anthropic' AND authType='apikey' AND isActive=1", [connectionId]);
  let observation;

  function signedKey(value, keyId) {
    const key = readApiKeyByKey(db, value);
    return key?.id === keyId && key.isActive && key.access?.restricted === true &&
      key.access.allow.length === 1 && key.access.allow[0] === canonical &&
      key.connectionPolicy.mode === "restricted" && key.connectionPolicy.connectionIds.length === 1 &&
      key.connectionPolicy.connectionIds[0] === connectionId;
  }

  function validateRequest(body) {
    return validTextRequest(body, canonical) && body.messages.length === 1 &&
      body.messages[0].role === "user" && body.messages[0].content.trim().length > 0 &&
      (counted ? body.messages[0].content === ANTHROPIC_PILOT_PROMPT && body.max_completion_tokens === ANTHROPIC_PILOT_OUTPUT
        : body.max_completion_tokens <= MAX_OUTPUT_TOKENS);
  }

  function prepare(body) {
    if (!validateRequest(body)) return null;
    if (counted) return anthropicPilotWire();
    return {
      model, messages: body.messages, max_tokens: body.max_completion_tokens, stream: false,
      service_tier: "standard_only", inference_geo: "global",
      thinking: { type: "adaptive", display: "omitted" }, output_config: { effort: "low" },
    };
  }

  function estimate(serialized, binding, id, at) {
    if (binding.reason) return binding;
    if (counted && db.get("SELECT 1 FROM inferenceAttempts WHERE provider='anthropic' AND dispatchAt IS NOT NULL LIMIT 1") &&
        (!followupAttemptId || !eligibleAnthropicPilotFollowup(db, followupAttemptId, at))) {
      return { reason: "anthropic_pilot_submission_used" };
    }
    if (db.get("SELECT 1 FROM budgetCommitments WHERE scopeId=? AND provider='anthropic' AND state='dispatch_possible' LIMIT 1",
      [binding.scopeId])) return { reason: "anthropic_commitment_unresolved" };
    const evidence = observation;
    if (id !== connectionId || !evidence || evidence.storage !== connection()?.data || evidence.bindingRevision !== binding.revision ||
        evidence.organizationId !== binding.route.organizationId || evidence.workspaceId !== binding.route.workspaceId ||
        !Number.isSafeInteger(evidence.observedAt) || !Number.isSafeInteger(evidence.validUntil) ||
        evidence.observedAt > at || at >= evidence.validUntil || evidence.validUntil - evidence.observedAt > 60_000 ||
        evidence.model !== model || evidence.maxInputTokens !== modelCeiling || !sameRates(evidence.rates, reviewed) ||
        binding.tariff.priceKind !== "standard" || !sameRates(binding.tariff.rates, reviewed)) {
      return { reason: "anthropic_scope_or_tariff_unverified" };
    }
    const output = JSON.parse(serialized).max_tokens;
    if (Buffer.byteLength(serialized) > binding.profile.maxBodyBytes || !count(output) ||
        output < 1 || output > Math.min(binding.profile.maxCompletionTokens, MAX_OUTPUT_TOKENS, evidence.maxOutputTokens)) {
      return { reason: "anthropic_output_or_body_limit" };
    }
    const inputBound = counted ? anthropicPilotInputBound(evidence.inputTokenCount) : modelCeiling;
    if (counted && (!inputBound || evidence.wireDigest !== anthropicWireDigest(serialized))) {
      return { reason: "anthropic_count_evidence_unavailable" };
    }
    // Reserve the applicable input bound at the most expensive cache rate.
    return { usage: { input: String(inputBound), cachedInput: "0", cacheWrite: "0",
      cacheWrite1h: String(inputBound), output: String(output), reasoning: "0" },
    endpoint: { tag: "anthropic/messages" }, observedAt: evidence.observedAt, validUntil: evidence.validUntil };
  }

  async function read(request, policy, keyId) {
    if (!hasProtectedOpenAiAuth(request)) return deny("direct_local_key_required");
    const key = request.headers.get("authorization").split(/[ \t]+/)[1];
    if (!signedKey(key, keyId)) return deny("anthropic_key_policy_unavailable");
    if (!policy.allowMonetarySpend || policy.zeroAdditionalChargesRequired || !policy.allowedModes.includes("budget_manager")) {
      return deny("anthropic_financial_policy_denied");
    }
    if (!request.body) return deny("unsupported_direct_request");
    const parts = [];
    let size = 0;
    for await (const part of request.body) {
      size += part.byteLength;
      if (size > MAX_REQUEST_BYTES) return deny("unsupported_direct_request");
      parts.push(part);
    }
    let wire;
    try { wire = prepare(JSON.parse(Buffer.concat(parts, size))); } catch {}
    if (!wire) return deny("unsupported_direct_request");
    const storage = connection()?.data;
    const at = now();
    const binding = bindings.resolve(connectionId, model, at);
    if (!storage || binding.reason) return deny(binding.reason ?? "anthropic_connection_unavailable");
    const data = JSON.parse(storage);
    if (data.testStatus === "error" || data.testStatus === "unavailable" || data.testStatus === "expired" ||
        (data.rateLimitedUntil && !(Date.parse(data.rateLimitedUntil) <= at))) return deny("anthropic_connection_unavailable");
    const serialized = JSON.stringify(wire);
    const observed = await verify({ apiKey: data.apiKey, model, route: binding.route,
      ...(counted && { wire: serialized }), signal: request.signal });
    if (!observed || !count(observed.maxOutputTokens) || !policy.allowColdStart) return deny("anthropic_availability_unverified");
    const record = { ...observed, storage, bindingRevision: binding.revision };
    observation = record;
    const evaluatedAt = now();
    const quote = estimate(serialized, binding, connectionId, evaluatedAt);
    if (quote.reason) return deny(quote.reason);
    const view = budget.inspectSubmission({ scopeId: binding.scopeId, provider: "anthropic", model,
      tariffRevision: binding.tariff.revision, usage: quote.usage, previewOpening: true });
    if (view.state !== "available" || !view.fits) return deny(view.reasons?.[0] ?? "anthropic_budget_unavailable");
    const comparisonKey = randomUUID();
    const financial = { connectionId, mode: "budget_manager", model: canonical, comparisonKey,
      observedAt: quote.observedAt, validUntil: quote.validUntil, quality: "estimated", source: "local_budget",
      riskAcceptance: "valid", status: "fits" };
    return { snapshot: { strategy: policy.strategy, evaluatedAt, priorityOrder: [connectionId],
      request: { model: canonical, access: { models: [canonical], connectionIds: [connectionId] }, comparisonKey, policy },
      candidates: [{ connectionId, model: canonical, provider: "anthropic", path: "direct", active: true,
        cooldownUntil: null, mode: "budget_manager", operationalPath: "ready_for_revalidation",
        availability: { status: "unknown", source: "unknown", reason: "no_observation" }, financial,
        cost: { ...financial, currency: "USD", basis: "estimated", amount: view.estimatedAmount } }] },
    budgetSelections: new Map([[connectionId, { isCurrent: final => observation === record && final === serialized &&
      signedKey(key, keyId) && !estimate(final, bindings.resolve(connectionId, model, now()), connectionId, now()).reason }]]) };
  }

  return {
    id: "anthropic", nativePilot, url: "https://api.anthropic.com/v1/messages", authHeader: "x-api-key",
    fixedHeaders: Object.freeze({ "anthropic-version": ANTHROPIC_VERSION, "accept-encoding": "identity" }),
    read, validateRequest, prepare, estimate, normalizeUsage, jsonReceipt: () => null, transportReceipt: receipt,
    invalidResponseCode: "anthropic_response_incompatible",
    parse(value, proof, attemptId, headers, status) {
      const raw = JSON.parse(value);
      if (!/^identity$/i.test(headers.get("content-encoding") ?? "identity")) return null;
      if (status >= 400 && raw?.type === "error") return { upstreamError: normalizeAnthropicError(raw) };
      const transport = receipt(headers, raw);
      const verified = raw?.type === "message" && raw.role === "assistant" && messageId(raw.id) &&
        transport?.organizationId === proof.providerScope.organizationId &&
        transport?.workspaceId === proof.providerScope.workspaceId && raw.model === model;
      const thinking = counted && ((Array.isArray(raw.content) && raw.content.some(isThinking)) ||
        (raw.usage?.output_tokens_details?.thinking_tokens ?? 0) !== 0);
      // The counted wire explicitly selects standard_only. An explicit
      // contradictory tier still fails the reviewed pricing check.
      const tier = raw.usage?.service_tier;
      const knownTariff = !thinking && (tier === "standard" || (counted && tier == null)) &&
        (raw.usage?.inference_geo === "global" || (counted && raw.usage?.inference_geo == null)) &&
        (raw.usage?.speed == null || raw.usage.speed === "standard") &&
        Object.values(raw.usage?.server_tool_use ?? {}).every(value => value === 0);
      const usage = verified && knownTariff && raw.usage ? (counted ? countedUsage(raw.usage) : raw.usage) : null;
      const usageCheck = !counted || status !== 200 ? null : !verified ? "unverified_response_scope"
        : thinking ? "unexpected_thinking" : !raw.usage ? "missing_usage" : !knownTariff ? "outside_reviewed_tariff"
          : hasCompleteUsage(usage) ? "complete" : "incomplete_token_breakdown";
      const content = verified && !thinking && Array.isArray(raw.content) &&
        raw.content.every(part => (part?.type === "text" && typeof part.text === "string") || (!counted && isThinking(part)));
      const choice = content && Object.hasOwn(stops, raw.stop_reason) ? {
        index: 0, message: { role: "assistant", content: raw.content.filter(part => part.type === "text").map(part => part.text).join("") },
        finish_reason: stops[raw.stop_reason],
      } : null;
      return { id: raw.id, model: isAnthropicModel(raw.model) ? raw.model : null,
        usage, usageCheck, choices: choice ? [choice] : [] };
    },
    validateCompletion: json => json.choices.length === 1,
    completeUsage(json) {
      return hasCompleteUsage(json.usage);
    },
    clientResponse(response, json, attemptId) {
      if (!response.ok) {
        const upstream = json?.upstreamError;
        return Response.json({ error: { code: "anthropic_upstream_error",
          ...(upstream ? { upstream: { ...upstream, description: describeAnthropicError(upstream) } } : {}) } },
          { status: response.status });
      }
      const measured = normalizeUsage(json.usage);
      const tokens = measured ? { prompt_tokens: Number(measured.inputTokens), completion_tokens: Number(measured.outputTokens),
        total_tokens: Number(measured.inputTokens) + Number(measured.outputTokens),
        prompt_tokens_details: { cached_tokens: Number(measured.cachedInputTokens) },
        ...(measured.reasoningTokens != null && { completion_tokens_details: { reasoning_tokens: Number(measured.reasoningTokens) } }) } : null;
      return Response.json({ id: json.id, object: "chat.completion", model: json.model, choices: json.choices, usage: tokens },
        { headers: { "x-piporouter-attempt-id": attemptId } });
    },
  };
}
