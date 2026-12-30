import { createHash, randomUUID } from "node:crypto";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { PROVIDERS } from "open-sse/config/providers.js";
import { resolveReviewedModel } from "open-sse/providers/modelCatalog.js";
import { createNodeSqliteAdapter } from "../db/adapters/nodeSqliteAdapter.js";
import { getApiKeyByKey } from "../db/repos/apiKeysRepo.js";
import { createAttemptRegistryRepository } from "../db/repos/attemptRegistryRepo.js";
import { assertQuotaEnforcementStorage, createQuotaEnforcementRepository } from "../db/repos/quotaEnforcementRepo.js";
import { isProtectedChatRoute, readClientConnectionPolicy } from "@/sse/services/connectionEligibility.js";
import { allowsDirectOpenAiModel, hasProtectedOpenAiAuth, isOpenAiModelShadowed, prepareOpenAiDirectBody, textRequestOptions, validTextRequest } from "./openAiProtectedRequest.js";
import { normalizeUsage } from "./openAiDirectAttemptPilot.js";
import { markDispatchPossible } from "../routing/dispatchScope.js";
import { ProtectedTransportError } from "./openAiSingleSend.js";
import { relayOpenRouterSse } from "../openrouter/protectedSse.js";

const ROUTE = "chat_completions";
const failedCoverageEpochs = new Set();

export async function openQuotaPilotWriter(file, options) {
  const db = await createNodeSqliteAdapter(file, options);
  try {
    db.exec("PRAGMA synchronous = FULL");
    assertQuotaEnforcementStorage(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function sameConnection(a, b) {
  return b?.isActive === 1 && b.provider === a.provider && b.authType === a.authType &&
    b.updatedAt === a.updatedAt && b.data === a.data;
}

function transportFailure(error, signal) {
  if (error?.name === "TimeoutError" || signal.reason?.name === "TimeoutError") return "timeout";
  return signal.aborted || error?.name === "AbortError" ? "cancelled" : "transport_error";
}

/**
 * Internal protected submission pipeline. Its caller owns the transport and
 * attestations. No application route constructs it. Never pass client-supplied
 * implementations.
 */
export function createOpenAiQuotaPilot({ db, connectionId, model, prepareTransport, attestSubmission, attestUsage,
  now = Date.now, instanceId = randomUUID(), mode = "quota_only", readGuardInputs, coverageEpochId, budgetAccounting,
  budgetNative = false, reviewedGuardResponses = false, providerAdapter, streamOwner, streamTimeoutMs = 30_000, textProfile }) {
  if (![prepareTransport, attestSubmission, attestUsage].every(fn => typeof fn === "function")) {
    throw new TypeError("Protected pilot dependencies are required");
  }
  const provider = providerAdapter?.id ?? "openai";
  if (providerAdapter && (!budgetNative || mode !== "budget_manager")) throw new TypeError("Provider adapter requires native budget execution");
  const isBudget = mode === "budget_manager" && typeof budgetAccounting === "function";
  if (budgetNative && (!isBudget || !coverageEpochId)) throw new TypeError("Native budget admission required");
  if (!isBudget && !["quota_only", "quota_guard"].includes(mode)) {
    throw new TypeError("Invalid protected pilot mode");
  }
  const quantityField = isBudget ? "monetary" : mode === "quota_guard" ? "estimate" : "bound";
  const failure = (status, code, category) => Response.json({ error: {
    code: code.replace(/^quota_only/, mode), ...(category && { category }),
  } }, { status });
  const registry = createAttemptRegistryRepository(db, { now });
  const executor = new DefaultExecutor("openai");
  const epochId = coverageEpochId ?? randomUUID();
  const canonical = `${provider}/${model}`;
  const readConnection = isBudget
    ? () => db.get(`SELECT c.provider, c.authType, c.isActive, c.updatedAt, c.data FROM providerConnections c
      WHERE c.id=? AND NOT EXISTS (SELECT 1 FROM quotaEnforcementConnections p WHERE p.connectionId=c.id)`, [connectionId])
    : () => db.get(`SELECT c.provider, c.authType, c.isActive, c.updatedAt, c.data
      FROM providerConnections c JOIN quotaEnforcementConnections p ON p.connectionId=c.id WHERE c.id=? AND p.mode=?`, [connectionId, mode]);
  const isShadowed = () => !providerAdapter && isOpenAiModelShadowed(db, model);

  return async function handle(request, revalidateSelection, requestContext) {
    const receivedAt = requestContext?.receivedAt ?? now();
    if (budgetNative && typeof revalidateSelection !== "function") return failure(403, "budget_manager_selection_required");
    if (coverageEpochId && failedCoverageEpochs.has(epochId)) return failure(503, "quota_only_coverage_unavailable");
    if (!isProtectedChatRoute(request)) return failure(403, "quota_only_unsupported_route");
    if (!hasProtectedOpenAiAuth(request)) {
      return failure(401, "quota_only_local_key_required");
    }
    const { record, eligibleIds, denial } = await readClientConnectionPolicy(request, key => getApiKeyByKey(key, db));
    if (denial) return denial;
    if (!record?.isActive) return failure(401, "quota_only_local_key_required");
    // Use the ingress snapshot. The pilot accepts only direct canonical model
    // entries even if an existing key could reach other models via aliases.
    if (!eligibleIds?.has(connectionId) ||
        !allowsDirectOpenAiModel(record, canonical)) {
      return failure(403, "quota_only_ineligible");
    }
    const body = await request.json().catch(() => null);
    const valid = providerAdapter ? providerAdapter.validateRequest(body) : validTextRequest(body, canonical, textRequestOptions(textProfile));
    if (!valid) return failure(400, "quota_only_unsupported_body");

    let stage = "no_attempt";
    let phase = "preparation";
    let upstreamStatus = null;
    let storageFailed = false;
    const attemptId = randomUUID();
    const report = (category, detail = {}) => {
      try { requestContext?.diagnostic?.({ provider, attemptId, category, phase, upstreamStatus, ...detail }); }
      catch { /* Diagnostics never change admission or accounting. */ }
    };
    let version = 0;
    let enforcement;
    const event = () => {
      const at = now();
      return { attemptId, expectedVersion: version, eventId: randomUUID(), occurredAt: at, knownAt: at };
    };
    function persist(operation) {
      try {
        return operation();
      } catch (error) {
        storageFailed = true;
        if (coverageEpochId) {
          failedCoverageEpochs.add(epochId);
          try {
            registry.markCoverageGap({ id: epochId, occurredAt: now(), reason: "storage_failure" });
          } catch {
            // The process will still deny and a new owner cannot reuse this receipt.
          }
        }
        throw error;
      }
    }
    const write = (kind, details) => {
      version = persist(() => registry[kind]({ ...event(), ...details })).version;
    };

    function closeWithoutSend(outcome) {
      write("finish", { state: "not_sent", outcome, noSendEvidence: "before_transport_invocation" });
      if (stage === "reserved") persist(() => enforcement.settle({ attemptId }));
      stage = "done";
    }

    try {
      if (isShadowed()) return failure(403, "quota_only_unsupported_model");
      const connection = readConnection();
      if (connection?.provider !== provider || connection.authType !== "apikey" || connection.isActive !== 1) {
        return failure(403, "quota_only_connection_unavailable");
      }
      const { apiKey } = JSON.parse(connection.data);
      if (typeof apiKey !== "string" || !apiKey) return failure(403, "quota_only_connection_unavailable");
      // Only the selected key reaches the executor. No overrides, relay links,
      // proxies, provider workspace headers or connection refresh are used.
      const credentials = { apiKey };
      const url = providerAdapter?.url ?? executor.buildUrl(model, false, 0, credentials);
      phase = "request_conversion";
      const finalBody = providerAdapter ? providerAdapter.prepare(body, connectionId) : prepareOpenAiDirectBody(executor, model, body, credentials, textProfile);
      if (providerAdapter ? !finalBody : (url !== PROVIDERS.openai.baseUrl || !validTextRequest(finalBody, model, textRequestOptions(textProfile)))) {
        report("request_conversion");
        return failure(403, "quota_only_unsupported_submission");
      }
      phase = "admission";
      const streaming = finalBody.stream === true;
      if (streaming && (provider !== "openrouter" || !streamOwner)) return failure(403, "quota_only_unsupported_submission");
      const authHeader = providerAdapter?.authHeader ?? "Authorization";
      const authValue = authHeader === "Authorization" ? `Bearer ${apiKey}` : apiKey;
      const headers = Object.freeze(providerAdapter ? { [authHeader]: authValue, "Content-Type": "application/json" }
        : executor.buildHeaders(credentials, false, url, model, finalBody));
      if (headers[authHeader] !== authValue ||
          Object.keys(headers).some(name => name !== authHeader && name !== "Content-Type")) {
        return failure(403, "quota_only_unsupported_submission");
      }
      const transportSignal = streaming
        ? AbortSignal.any([request.signal, streamOwner.signal, AbortSignal.timeout(streamTimeoutMs)]) : request.signal;
      const submission = Object.freeze({ url, method: "POST", body: JSON.stringify(finalBody), headers, redirect: "error",
        signal: transportSignal });
      const submissionIdentity = createHash("sha256").update(JSON.stringify([connectionId, model, url, headers, submission.body])).digest("hex");
      const proof = await attestSubmission(Object.freeze({ connectionId, model, url, body: submission.body, apiKey, submissionIdentity }));
      if (proof?.submissionIdentity !== submissionIdentity || (!isBudget && !proof.binding) || !proof[quantityField]) {
        return failure(403, isBudget && proof?.reason ? proof.reason : "quota_only_evidence_unavailable");
      }
      // Nothing can substitute a different request after this point. The
      // callback preparing the dispatcher receives none of the outbound data.
      let selectionRefusal = null;
      const isSelectionCurrent = () => {
        const selected = revalidateSelection ? revalidateSelection(submission.body) : true;
        selectionRefusal = typeof selected === "string" ? selected : null;
        return selected === true;
      };
      // Keeps the owner's reason from the same transaction that refused the submission.
      const refusalCode = reason => reason === "submission_changed" && selectionRefusal ? selectionRefusal : reason ?? "quota_only_denied";
      const isSubmissionCurrent = () => sameConnection(connection, readConnection()) && !isShadowed() &&
        now() < (proof.validUntil ?? Infinity) && isSelectionCurrent() &&
        (!requestContext || !db.get("SELECT 1 FROM inferenceAttempts WHERE requestId=? AND dispatchAt IS NOT NULL LIMIT 1",
          [requestContext.requestId]));
      if (revalidateSelection && !isSubmissionCurrent()) return failure(403, selectionRefusal ?? "quota_only_selection_changed");
      enforcement = isBudget ? budgetAccounting({ proof, isSubmissionCurrent, registry }) : createQuotaEnforcementRepository(db, {
        now, mode, readGuardInputs, coverageOwnerId: coverageEpochId ? instanceId : undefined, isSubmissionCurrent,
      });
      const at = now();
      if (!persist(() => registry.readCoverage(epochId))) {
        if (coverageEpochId) return failure(403, "quota_only_coverage_unavailable");
        registry.openEpoch({ id: epochId, instanceId, instrumentationVersion: isBudget ? "budget-simulated-json-v1" : mode === "quota_guard" ? "quota-guard-json-v1" : "quota-only-json-v1", route: ROUTE,
          operation: "chat", transport: "http", barrierCertified: true, openedAt: at });
      }
      const previousAttemptId = requestContext?.previousAttemptId;
      version = persist(() => registry.prepare({ request: { id: requestContext?.requestId ?? randomUUID(),
        route: ROUTE, requestedModel: requestContext?.requestedModel ?? canonical, receivedAt },
        attempt: { id: attemptId, epochId, provider, connectionId,
          ...(previousAttemptId ? { purpose: "fallback", previousAttemptId } : { purpose: "primary" }) },
        eventId: randomUUID(), occurredAt: at, knownAt: at })).version;
      stage = "prepared";
      const decision = persist(() => enforcement.reserve({ attemptId, model, eligibility: "allowed", binding: proof.binding,
        [quantityField]: proof[quantityField] }));
      if (decision.state !== "reserved" || decision.replay) {
        closeWithoutSend("invalid_request");
        return failure(isBudget && decision.reason === "daily_submission_limit_reached" ? 429 : 403, isBudget ? refusalCode(decision.reason) : "quota_only_denied");
      }
      stage = "reserved";
      const credentialVersionId = proof.binding?.credentialVersionId;
      const expectedWindow = isBudget ? decision.window : proof[quantityField].windowStart;
      phase = "transport_setup";
      const send = await prepareTransport(streaming);
      phase = "admission";
      if (typeof send !== "function") throw new TypeError("Protected pilot transport unavailable");
      if (coverageEpochId && failedCoverageEpochs.has(epochId)) {
        closeWithoutSend("internal_error");
        return failure(503, "quota_only_coverage_unavailable");
      }
      if (transportSignal.aborted) {
        closeWithoutSend(transportFailure(transportSignal.reason, transportSignal));
        return failure(499, "quota_only_cancelled");
      }
      const permit = persist(() => enforcement.arm({ attemptId, eventId: randomUUID(), credentialVersionId }));
      if (!permit.dispatch) {
        closeWithoutSend("invalid_request");
        const reason = isBudget || selectionRefusal === "automatic_routing_not_approved"
          ? refusalCode(permit.reason) : "quota_only_denied";
        return failure(isBudget && permit.reason === "daily_submission_limit_reached" ? 429 : 403, reason);
      }

      // arm() increments the same Registry attempt. Never yield or retry
      // between this point and the single transport call.
      version++;
      stage = "possible";
      markDispatchPossible();
      if (transportSignal.aborted || (isBudget && !permit.isUsable(now())) ||
          now() >= Math.min(permit.dispatchBefore, proof.validUntil ?? Infinity)) {
        write("finish", { state: "uncertain", outcome: transportSignal.aborted ? transportFailure(transportSignal.reason, transportSignal) : "timeout" });
        return failure(409, "quota_only_permit_unusable");
      }
      phase = "transport";
      const response = await send(isBudget && !budgetNative ? Object.freeze({
        method: submission.method, body: submission.body, signal: submission.signal,
      }) : submission);
      upstreamStatus = response.status;
      phase = "response_processing";
      const redirect = response.redirected || (response.status >= 300 && response.status < 400);
      // Kept with the answer itself, because the price depends on it even when usage is missing.
      const serviceTier = json => json?.service_tier == null ? null
        : ["default", "auto", "flex", "priority", "scale", "incentivized-tier"].includes(json.service_tier) ? json.service_tier : "unrecognized";
      const acknowledge = (providerReceipt, transportReceipt, json) => write("acknowledge", {
        source: "transport", providerAccepted: "unknown", httpStatus: response.status,
        ...(providerReceipt?.scope ? { returnedModel: providerReceipt.scope.model } : {}),
        ...(providerReceipt ? { providerReceipt } : {}), ...(transportReceipt ? { transportReceipt } : {}),
        ...(providerAdapter ? {} : { serviceTier: serviceTier(json) }),
      });
      function observeAccounting(json, receipt, completeResponse) {
        phase = "accounting";
        if (!redirect && (isBudget || reviewedGuardResponses) && typeof json?.model === "string" &&
            (providerAdapter ? /^[a-z0-9][a-z0-9_.:/-]{0,199}$/i : /^[a-z0-9][a-z0-9_.:-]{0,199}$/i).test(json.model) &&
            !/^sk-/i.test(json.model)) write("observeReturnedModel", { returnedModel: json.model });
        const usage = redirect ? null : (providerAdapter?.normalizeUsage ?? normalizeUsage)(json?.usage);
        const returnedModelMatches = json?.model === model ||
          ((!providerAdapter && (budgetNative || (mode === "quota_guard" && reviewedGuardResponses))) &&
            resolveReviewedModel("openai", json?.model)?.model === model);
        const complete = completeResponse && response.ok && returnedModelMatches &&
          (textProfile?.serviceTier === undefined || json.service_tier === textProfile.serviceTier) &&
          (!providerAdapter || (providerAdapter.completeUsage ? providerAdapter.completeUsage(json) :
            receipt?.scope ? receipt.measuredUsageComplete : receipt?.attributable === true)) &&
          Array.isArray(json.choices) && json.choices.length === 1 && Boolean(json.choices[0]?.finish_reason) &&
          usage?.inputTokens != null && usage.outputTokens != null;
        let usageEventId;
        if (usage) {
          const usageEvent = persist(() => enforcement.recordUsage({ ...event(), usage: { ...usage, quality: "measured", source: "provider",
            completeness: complete ? "complete" : "partial" } }));
          version = usageEvent.version;
          usageEventId = usageEvent.eventId;
        }
        return { complete, usageEventId, usage, financialReceipt: Boolean(receipt?.scope && receipt.attributable) };
      }
      async function finishAccounting(outcome, { complete, usageEventId, usage, financialReceipt }, providerReceipt, json) {
        const state = ["completed", "provider_error"].includes(outcome) ? "closed" : "uncertain";
        const reason = json?.choices?.[0]?.finish_reason;
        const finishReason = (["openrouter", "gemini", "anthropic"].includes(provider)) && outcome === "completed" &&
          ["stop", "length", "tool_calls", "content_filter"].includes(reason) ? reason : undefined;
        write("finish", { state, outcome, ...(providerReceipt ? { providerReceipt } : {}),
          ...(finishReason ? { finishReason } : {}) });
        stage = "done";
        if (complete) {
          const attribution = await attestUsage({ attemptId, usageEventId, expectedWindow, usage, financialReceipt });
          if (attribution) persist(() => enforcement.settle({ attemptId, attribution: { ...attribution, usageEventId } }));
        }
      }
      async function finalizeStream(json, outcome) {
        const receipt = providerAdapter.receipt(json, proof);
        const terminal = receipt && outcome !== "completed" ? { ...receipt, attributable: false } : receipt;
        await finishAccounting(outcome, observeAccounting(json, terminal, outcome === "completed"), terminal, json);
      }
      if (streaming && response.status === 200 && !redirect && response.body &&
          /^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
        const initialReceipt = providerAdapter.receipt({ id: response.headers.get("x-generation-id") }, proof);
        acknowledge(initialReceipt);
        write("markInProgress", { mode: "stream" });
        return relayOpenRouterSse(response, { signal: transportSignal, parse: providerAdapter.parse, finish: finalizeStream,
          track: streamOwner.track });
      }
      const json = !redirect && /^application\/json\b/i.test(response.headers.get("content-type") ?? "")
        ? await (providerAdapter ? response.clone().text().then(value => providerAdapter.parse(value, proof, attemptId, response.headers, response.status)) : response.clone().json()).catch(() => null)
        : null;
      // Persist the response receipt and usage before interpreting tool or text output.
      const receipt = providerAdapter && !redirect
        ? providerAdapter.jsonReceipt(json, proof, streaming ? null : response.status, response.headers.get("x-generation-id"))
        : null;
      acknowledge(receipt, !redirect ? providerAdapter?.transportReceipt?.(response.headers, json) : null, json);
      const upstreamComplete = response.ok && Boolean(json) && !streaming && !redirect;
      const accounting = observeAccounting(json, receipt, upstreamComplete);
      if (!streaming && finalBody.tools && providerAdapter?.toolDiagnostics) {
        try { providerAdapter.toolDiagnostics(json, finalBody, response.status); }
        catch { /* Diagnostics never change admission or accounting. */ }
      }
      phase = "response_validation";
      const validCompletion = !providerAdapter || !json || !response.ok || streaming ||
        providerAdapter.validateCompletion(json, finalBody);
      if (!validCompletion || (response.ok && !json && !redirect)) report("response_envelope");
      else if (!response.ok) report("upstream_http_error");
      phase = "accounting";
      await finishAccounting(upstreamComplete && validCompletion ? "completed" : "provider_error", accounting, null, json);
      if (!validCompletion) return failure(502, providerAdapter?.invalidResponseCode ?? "quota_only_unsupported_tool_response");
      if (redirect) return failure(502, "quota_only_redirect");
      if (response.ok && (streaming || !json)) return failure(502, "quota_only_unexpected_response");
      phase = "client_response";
      return providerAdapter?.clientResponse ? providerAdapter.clientResponse(response, json, attemptId) : response;
    } catch (error) {
      const status = stage === "possible" || stage === "done" ? 502 : 503;
      const transport = error instanceof ProtectedTransportError ? error : null;
      const category = storageFailed || phase === "accounting" ? "accounting_failure"
        : transport?.category ?? (phase === "request_conversion" ? "request_conversion"
          : phase === "transport" ? "transport_failure" : "internal_failure");
      report(category, transport ? { phase: transport.phase, elapsedMs: transport.elapsedMs, upstreamStatus: transport.upstreamStatus } : {});
      try {
        if (stage === "prepared" || stage === "reserved") closeWithoutSend("internal_error");
        else if (stage === "possible") write("finish", { state: "uncertain", outcome: transportFailure(error, request.signal) });
      } catch {
        // Without a persisted outcome, the Registry and reservation remain for recovery.
      }
      return failure(status, "quota_only_unavailable", requestContext?.diagnostic ? category : undefined);
    }
  };
}
