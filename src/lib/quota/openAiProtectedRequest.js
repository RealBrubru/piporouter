const UNACCEPTED_AUTH_HEADERS = ["x-api-key", "x-goog-api-key", "x-9r-cli-token", "openai-organization", "openai-project"];
const BODY_FIELDS = ["model", "messages", "max_completion_tokens", "n", "stream"];
const TEXT_ROLES = ["user", "system"];

/** Provisioning-time metadata read that OpenAI refuses for a wrong organization or project. */
export const OPENAI_SCOPE_CHECK = "openai-project-key-metadata-v1";
export const REASONING_EFFORTS = ["none", "low"];

/** Request options an administrator enabled in the stored text profile. */
export function textRequestOptions(profile) {
  return { allowAssistantHistory: profile?.conversation === true, reasoningEffort: profile?.reasoningEffort, serviceTier: profile?.serviceTier };
}

export function validTextRequest(body, model, { allowAssistantHistory = false, reasoningEffort, serviceTier } = {}) {
  return body && typeof body === "object" && Object.keys(body).every(key => BODY_FIELDS.includes(key) ||
      (key === "reasoning_effort" && reasoningEffort !== undefined && body[key] === reasoningEffort) ||
      (key === "service_tier" && serviceTier === "default" && body[key] === serviceTier)) &&
    body.model === model && (body.stream === undefined || body.stream === false) &&
    (body.n === undefined || body.n === 1) &&
    Number.isSafeInteger(body.max_completion_tokens) && body.max_completion_tokens > 0 &&
    Array.isArray(body.messages) && body.messages.length > 0 &&
    body.messages.every(message => message && Object.keys(message).length === 2 &&
      (TEXT_ROLES.includes(message.role) || (allowAssistantHistory && message.role === "assistant")) &&
      typeof message.content === "string") &&
    (!allowAssistantHistory || !body.messages.some(message => message.role === "assistant") ||
      (body.messages.at(-1).role === "user" && body.messages.find(message => message.role !== "system")?.role === "user"));
}

export function hasProtectedOpenAiAuth(request) {
  return /^Bearer[ \t]+\S+$/i.test(request.headers.get("authorization") ?? "") &&
    !UNACCEPTED_AUTH_HEADERS.some(header => request.headers.has(header)) && !new URL(request.url).searchParams.has("key");
}

export function allowsDirectOpenAiModel(record, canonical) {
  return !record.access?.restricted || record.access.allow.some(entry => entry.toLowerCase() === canonical.toLowerCase());
}

export function isDirectOpenAiConnection(data) {
  const transport = data?.providerSpecificData ?? {};
  return typeof data?.apiKey === "string" && data.apiKey.length > 0 && data.apiKey.trim() === data.apiKey &&
    !transport.connectionProxyEnabled && !transport.proxyPoolId &&
    !transport.connectionProxyPoolId && !transport.connectionProxyUrl && !transport.vercelRelayUrl;
}

export function isOpenAiModelShadowed(db, model) {
  const canonical = `openai/${model}`;
  return Boolean(db.get("SELECT 1 FROM combos WHERE name IN (?, ?)", [canonical, model]) ||
    db.get("SELECT 1 FROM kv WHERE scope='modelAliases' AND key IN (?, ?)", [canonical, model]));
}

export function prepareOpenAiDirectBody(executor, model, body, credentials, profile) {
  // Reasoning spends the same output allowance, so its effort is server-owned.
  const effort = profile?.reasoningEffort;
  return executor.transformRequest(model, { ...body, model, stream: false, n: 1,
    ...(effort === undefined ? {} : { reasoning_effort: effort }),
    ...(profile?.serviceTier === "default" ? { service_tier: "default" } : {}) }, false, credentials);
}
