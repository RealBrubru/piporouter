import { isAnthropicDeveloperCredential, isAnthropicOrganization, isAnthropicWorkspace } from "./analyticsClient.js";
import { ANTHROPIC_COUNTED_MODEL, ANTHROPIC_PILOT_CONTEXT, ANTHROPIC_PILOT_OUTPUT, ANTHROPIC_VERSION,
  anthropicPilotInputBound, anthropicPilotWire, anthropicReviewedRates, anthropicWireDigest } from "./countedPilot.js";

const ORIGIN = "https://api.anthropic.com";
const MAX_BYTES = 128 * 1024;
const MAX_APPROVAL_AGE = 15 * 60_000;

export function validAnthropicFunding(approval, at) {
  return isAnthropicOrganization(approval?.organizationId) && isAnthropicWorkspace(approval.workspaceId) &&
    approval.billingMode === "prepaid" && approval.autoReload === false &&
    typeof approval.balanceNanoUsd === "string" && /^\d{1,27}$/.test(approval.balanceNanoUsd) &&
    BigInt(approval.balanceNanoUsd) >= 5_000_000_000n &&
    Number.isSafeInteger(approval.confirmedAt) && approval.confirmedAt <= at && at < approval.confirmedAt + MAX_APPROVAL_AGE;
}

export function createAnthropicPilotVerifier({ approval, fetcher = fetch, now = Date.now }) {
  async function query(path, key, signal, payload) {
    const timeout = AbortSignal.timeout(8_000);
    const response = await fetcher(ORIGIN + path, {
      method: payload ? "POST" : "GET",
      headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION, accept: "application/json",
        ...(payload && { "content-type": "application/json" }) },
      redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(payload && { body: JSON.stringify(payload) }),
    });
    if (response.status !== 200 || !response.body || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new Error("anthropic_preflight_credential_refused");
      throw new Error(response.status === 429 ? "anthropic_preflight_rate_limited" : "anthropic_preflight_http_error");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new Error("anthropic_preflight_response_limit");
      chunks.push(chunk);
    }
    return { headers: response.headers, data: JSON.parse(Buffer.concat(chunks, size)) };
  }

  return async function verify({ apiKey, model, route, wire, signal }) {
    const at = now();
    const expected = anthropicPilotWire();
    if (!isAnthropicDeveloperCredential(apiKey)) throw new Error("anthropic_preflight_invalid_developer_credential");
    if (!validAnthropicFunding(approval, at) ||
        model !== ANTHROPIC_COUNTED_MODEL || wire !== JSON.stringify(expected) ||
        route?.organizationId !== approval.organizationId || route.workspaceId !== approval.workspaceId) {
      throw new Error("anthropic_preflight_approval_required");
    }
    const matchesScope = headers => headers.get("anthropic-organization-id") === route.organizationId &&
      headers.get("anthropic-workspace-id") === route.workspaceId;
    const organization = await query("/v1/organizations/me", apiKey, signal);
    if (organization.data?.type !== "organization" || organization.data?.id !== route.organizationId) {
      throw new Error("anthropic_preflight_organization_mismatch");
    }
    const metadata = await query("/v1/models/" + ANTHROPIC_COUNTED_MODEL, apiKey, signal);
    const row = metadata.data;
    if (!matchesScope(metadata.headers) || row?.type !== "model" || row.id !== model || row.lifecycle !== "active" ||
        row.max_input_tokens !== ANTHROPIC_PILOT_CONTEXT || !Number.isSafeInteger(row.max_tokens) ||
        row.max_tokens < ANTHROPIC_PILOT_OUTPUT) throw new Error("anthropic_preflight_model_or_workspace_unverified");

    const counted = await query("/v1/messages/count_tokens", apiKey, signal,
      { model, messages: expected.messages, thinking: expected.thinking });
    if (!matchesScope(counted.headers) || !anthropicPilotInputBound(counted.data?.input_tokens)) {
      throw new Error("anthropic_preflight_count_unverified");
    }
    const observedAt = now();
    if (!validAnthropicFunding(approval, observedAt)) throw new Error("anthropic_preflight_approval_expired");
    return { organizationId: route.organizationId, workspaceId: route.workspaceId, model,
      maxInputTokens: row.max_input_tokens, maxOutputTokens: row.max_tokens, rates: anthropicReviewedRates(model),
      inputTokenCount: counted.data.input_tokens, wireDigest: anthropicWireDigest(wire), observedAt,
      validUntil: Math.min(observedAt + 60_000, approval.confirmedAt + MAX_APPROVAL_AGE) };
  };
}
