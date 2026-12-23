import { getModelLockKey, MODEL_LOCK_ALL } from "../../../open-sse/services/accountFallback.js";
import { randomUUID } from "node:crypto";
import { decimalBudgetRate } from "../budget/budget.js";
import { GEMINI_DEVELOPER_ENDPOINT } from "../budget/budgetExecutionConstants.js";
import { createBudgetExecutionBindings } from "../budget/budgetSimulationBindings.js";
import { readApiKeyByKey } from "../db/repos/apiKeysRepo.js";
import { createBudgetReservationRepository } from "../db/repos/budgetReservationRepo.js";
import { GEMINI_MODELS_URL, isGeminiModel } from "../modelCatalog/geminiCatalog.js";
import { hasProtectedOpenAiAuth, isDirectOpenAiConnection, validTextRequest } from "../quota/openAiProtectedRequest.js";
import { createGeminiProjectResources } from "./projectResources.js";

const zero = value => decimalBudgetRate(value) === 0n;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const ends = { STOP: "stop", MAX_TOKENS: "length", SAFETY: "content_filter" };
const deny = reason => ({ snapshot: null, reason });

function normalizedUsage(raw) {
  if (!raw || (raw.toolUsePromptTokenCount ?? 0) !== 0 || (raw.cachedContentTokenCount ?? 0) !== 0) return null;
  const { promptTokenCount: input, candidatesTokenCount: visible, totalTokenCount: total } = raw;
  const thoughts = raw.thoughtsTokenCount ?? 0;
  if (![input, visible, thoughts, total].every(integer) || !Number.isSafeInteger(input + visible + thoughts) ||
      input + visible + thoughts !== total) return null;
  return { prompt_tokens: input, completion_tokens: visible + thoughts, total_tokens: total,
    prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: thoughts } };
}

function normalizeCompletion(raw) {
  const candidate = raw?.candidates?.length === 1 ? raw.candidates[0] : null;
  const parts = candidate?.content?.parts;
  const safeParts = Array.isArray(parts) && parts.every(part => part && typeof part.text === "string" &&
    Object.keys(part).every(field => ["text", "thought", "thoughtSignature"].includes(field)) &&
    (part.thought == null || typeof part.thought === "boolean"));
  const choices = candidate && safeParts && candidate.content.role === "model" && Object.hasOwn(ends, candidate.finishReason)
    ? [{ index: 0, message: { role: "assistant", content: parts.filter(part => part.thought !== true).map(part => part.text).join("") },
      finish_reason: ends[candidate.finishReason] }] : [];
  return { model: isGeminiModel(raw?.modelVersion) ? raw.modelVersion : null, choices,
    usage: normalizedUsage(raw?.usageMetadata) };
}

/** First protected Gemini profile: one explicit connection in an isolated store. */
export function createGeminiBudgetProvider({ db, model, proofKey, verify, scopedConnectionId, live = true, now = Date.now }) {
  if (!isGeminiModel(model) || typeof verify !== "function") throw new Error("Gemini project verification is required");
  const canonical = "gemini/" + model;
  const resources = createGeminiProjectResources(db, { proofKey, now });
  const bindings = createBudgetExecutionBindings(db, { proofKey, now, provider: "gemini" });
  const repo = createBudgetReservationRepository(db, { now });
  const observations = new Map();
  const readConnection = id => db.get("SELECT data FROM providerConnections WHERE id=? AND provider='gemini' AND authType='apikey' AND isActive=1", [id]);
  const validRequest = input => validTextRequest(input, canonical) && input.messages.length === 1 &&
    input.messages[0].role === "user" && input.messages[0].content.trim().length > 0 && input.max_completion_tokens <= 32;
  const prepare = input => validRequest(input) ? {
    contents: [{ role: "user", parts: [{ text: input.messages[0].content }] }],
    generationConfig: { maxOutputTokens: input.max_completion_tokens, candidateCount: 1 },
  } : null;

  function authorization(id, binding) {
    if (binding.reason) return binding;
    const resource = resources.status(id, model);
    if (resource?.binding.projectNumber !== binding.route.projectNumber) return { reason: "gemini_project_mismatch" };
    const economics = resource.resourceEconomics;
    if (resource.project?.revision !== binding.route.projectRevision || resource.project.status !== "declared" || economics?.tier !== "free" || economics.billingMode !== "none" ||
        economics.freeTierPublished !== true || economics.lifecycle === "earliest_shutdown_date_reached" ||
        economics.reference?.status !== "declared" ||
        ![economics.reference.input, economics.reference.output].every(zero) ||
        (economics.reference.cachedInput != null && !zero(economics.reference.cachedInput)) ||
        binding.tariff.priceKind !== "standard" || !Object.values(binding.tariff.rates).every(zero)) {
      return { reason: "gemini_free_route_unapproved" };
    }
    if (Object.values(resource.quotas.projectLimits ?? {}).includes(0) ||
        resource.quotas.diagnostic === "reported_daily_usage_reaches_declared_limit") return { reason: "gemini_quota_exhausted" };
    // The live pilot authorizes one possible send for the entire dedicated
    // store. The revalidation runs again in the existing atomic barrier.
    if (live && db.get("SELECT 1 FROM inferenceAttempts WHERE provider='gemini' AND dispatchAt IS NOT NULL LIMIT 1")) {
      return { reason: "gemini_pilot_submission_used" };
    }
    return { resource };
  }

  function estimate(serialized, binding, id, at) {
    const approved = authorization(id, binding);
    if (approved.reason) return approved;
    const evidence = observations.get(id);
    const connection = readConnection(id);
    if (!evidence || connection?.data !== evidence.data || evidence.projectRevision !== approved.resource.project.revision ||
        evidence.bindingRevision !== binding.revision || evidence.billing !== "unlinked_disabled" ||
        evidence.projectNumber !== binding.route.projectNumber || evidence.model.id !== model ||
        evidence.observedAt > at || at >= evidence.validUntil) return { reason: "gemini_verified_evidence_unavailable" };
    const output = JSON.parse(serialized).generationConfig?.maxOutputTokens;
    const bytes = Buffer.byteLength(serialized);
    const input = (BigInt(bytes) * BigInt(binding.profile.inputPaddingPercent) + 99n) / 100n;
    if (bytes > binding.profile.maxBodyBytes || !integer(output) || output < 1 || output > binding.profile.maxCompletionTokens ||
        output > evidence.model.outputTokenLimit || input > BigInt(Math.min(evidence.model.inputTokenLimit,
          approved.resource.resourceEconomics.reference.maxInputTokens))) return { reason: "gemini_context_or_output_limit" };
    return { usage: { input: String(input), output: String(output), cachedInput: "0", cacheWrite: "0", reasoning: "0" },
      endpoint: { tag: GEMINI_DEVELOPER_ENDPOINT }, observedAt: evidence.observedAt,
      validUntil: Math.min(evidence.validUntil, approved.resource.project.validUntil) };
  }

  function authorizedKey(key, keyId) {
    const selected = readApiKeyByKey(db, key);
    if (!selected?.isActive || selected.id !== keyId || selected.access?.restricted !== true ||
        (!scopedConnectionId && selected.access.allow.length !== 1) || !selected.access.allow.includes(canonical) || selected.connectionPolicy.mode !== "restricted" ||
        (scopedConnectionId ? !selected.connectionPolicy.connectionIds.includes(scopedConnectionId)
          : selected.connectionPolicy.connectionIds.length !== 1)) return null;
    return scopedConnectionId ?? selected.connectionPolicy.connectionIds[0];
  }

  async function read(request, routing, keyId) {
    if (!hasProtectedOpenAiAuth(request)) return deny("direct_local_key_required");
    const key = request.headers.get("authorization").split(/[ \t]+/)[1];
    const id = authorizedKey(key, keyId);
    if (!id) return deny("local_key_policy_unavailable");
    if (!routing.allowMonetarySpend || routing.zeroAdditionalChargesRequired || !routing.allowedModes.includes("budget_manager")) {
      return deny("gemini_financial_policy_denied");
    }
    if (!routing.allowColdStart) return deny("gemini_quota_availability_unknown");
    if (!request.body || Number(request.headers.get("content-length")) > 8192) return deny("unsupported_direct_request");
    const parts = [];
    let bytes = 0;
    for await (const part of request.body) {
      bytes += part.byteLength;
      if (bytes > 8192) return deny("unsupported_direct_request");
      parts.push(part);
    }
    let wire;
    try { wire = prepare(JSON.parse(Buffer.concat(parts))); }
    catch { return deny("unsupported_direct_request"); }
    if (!wire) return deny("unsupported_direct_request");
    const connection = readConnection(id);
    const data = connection && JSON.parse(connection.data);
    if (!isDirectOpenAiConnection(data)) return deny("gemini_connection_unavailable");
    const atStart = now();
    const binding = bindings.resolve(id, model, atStart);
    const approval = authorization(id, binding);
    if (approval.reason) return deny(approval.reason);
    const evidence = await verify({ apiKey: data.apiKey, projectNumber: binding.route.projectNumber, model, signal: request.signal });
    if (evidence.reason) {
      observations.delete(id);
      return deny(evidence.reason);
    }
    const record = { ...evidence, data: connection.data, projectRevision: approval.resource.project.revision, bindingRevision: binding.revision };
    observations.set(id, record);
    const at = now();
    const serialized = JSON.stringify(wire);
    const quote = estimate(serialized, binding, id, at);
    if (quote.reason) return deny(quote.reason);
    const view = repo.inspectSubmission({ scopeId: binding.scopeId, provider: "gemini", model,
      tariffRevision: binding.tariff.revision, usage: quote.usage, previewOpening: true });
    if (view.reasons?.includes("daily_submission_limit_reached")) return deny("daily_submission_limit_reached");
    const cooldowns = [data[getModelLockKey(model)], data[MODEL_LOCK_ALL], data.rateLimitedUntil]
      .filter(value => value != null && value !== "");
    const cooldownUntil = cooldowns.length ? Math.max(...cooldowns.map(value => typeof value === "string" ? Date.parse(value) : NaN)) : null;
    const comparisonKey = randomUUID();
    const financial = { connectionId: id, mode: "budget_manager", model: canonical, comparisonKey,
      observedAt: quote.observedAt, validUntil: quote.validUntil, quality: "estimated", source: "local_budget",
      riskAcceptance: "valid", status: view.fits && view.state === "available" ? "fits" : "exhausted" };
    return { snapshot: { strategy: routing.strategy, evaluatedAt: at, priorityOrder: [id],
      candidates: [{ connectionId: id, model: canonical, provider: "gemini", path: "direct", active: true, cooldownUntil,
        mode: "budget_manager", operationalPath: "ready_for_revalidation",
        availability: ["error", "unavailable", "expired"].includes(data.testStatus)
          ? { status: "unavailable" } : { status: "unknown", source: "unknown", reason: "no_observation" }, financial,
        cost: { ...financial, currency: "USD", basis: "estimated", amount: view.estimatedAmount } }],
      request: { model: canonical, access: { models: [canonical], connectionIds: [id] }, comparisonKey, policy: routing } },
    budgetSelections: new Map([[id, { isCurrent: final => observations.get(id) === record && final === serialized &&
      authorizedKey(key, keyId) === id && !estimate(serialized, bindings.resolve(id, model, now()), id, now()).reason }]]) };
  }

  return { id: "gemini", url: GEMINI_MODELS_URL + "/" + model + ":generateContent", authHeader: "x-goog-api-key",
    read, validateRequest: validRequest, prepare, estimate, jsonReceipt: () => null,
    parse: value => normalizeCompletion(JSON.parse(value)),
    completeUsage: json => Boolean(json.usage && json.choices.length === 1),
    validateCompletion: json => json.model === model && json.choices.length === 1,
    clientResponse: (response, json, attemptId) => response.status === 200
      ? Response.json({ object: "chat.completion", id: attemptId, model: json.model, choices: json.choices, ...(json.usage && { usage: json.usage }) })
      : Response.json({ error: { code: response.status === 429 ? "gemini_provider_rate_limited" : "gemini_provider_error" } },
        { status: response.status >= 400 ? response.status : 502 }),
  };
}
