import { PROTECTED_TOOL_FIELDS, readProtectedToolHistory, readProtectedTools } from "../openrouter/protectedTools.js";

const UNACCEPTED_AUTH_HEADERS = ["x-api-key", "x-goog-api-key", "x-9r-cli-token", "openai-organization", "openai-project"];
const BODY_FIELDS = ["model", "messages", "max_completion_tokens", "n", "stream"];
const TEXT_ROLES = ["user", "system"];

/** Provisioning-time metadata read that OpenAI refuses for a wrong organization or project. */
export const OPENAI_SCOPE_CHECK = "openai-project-key-metadata-v1";
/**
 * An existing key without its creation response. OpenAI accepted it for one organization and project, and it
 * matches the masked value of exactly one key among all projects of the organization.
 */
export const OPENAI_KEY_LISTING = "openai-project-key-listing-v1";
export const validScopeMethod = method => method === OPENAI_SCOPE_CHECK || method === OPENAI_KEY_LISTING;
export const REASONING_EFFORTS = ["none", "low"];

/** Request options an administrator enabled in the stored text profile. */
export function textRequestOptions(profile) {
  return { allowAssistantHistory: profile?.conversation === true, reasoningEffort: profile?.reasoningEffort, serviceTier: profile?.serviceTier,
    allowTools: profile?.tools === true };
}

/** OpenAI documents Chat Completions tools for this model family only with reasoning disabled. */
export const expectedReasoningEffort = (body, effort) => effort !== undefined && body.tools !== undefined ? "none" : effort;

/** Tool definitions and a complete history of calls and results. Text stays under the rules below. */
function validToolMessages(body) {
  const tools = readProtectedTools(body, false);
  if (!tools || !readProtectedToolHistory(body.messages, tools, { agent: true })) return false;
  return body.messages.every(message => message.role === "tool" || (message.tool_calls === undefined
    ? Object.keys(message).length === 2 && [...TEXT_ROLES, "assistant"].includes(message.role) && typeof message.content === "string"
    : Object.keys(message).every(key => ["role", "content", "tool_calls"].includes(key)) && (message.content == null || typeof message.content === "string"))) &&
    ["user", "tool"].includes(body.messages.at(-1).role);
}

export function validTextRequest(body, model, { allowAssistantHistory = false, reasoningEffort, serviceTier, allowTools = false } = {}) {
  return body && typeof body === "object" && Object.keys(body).every(key => BODY_FIELDS.includes(key) || (allowTools && PROTECTED_TOOL_FIELDS.includes(key)) ||
      (key === "reasoning_effort" && reasoningEffort !== undefined && body[key] === expectedReasoningEffort(body, reasoningEffort)) ||
      (key === "service_tier" && serviceTier === "default" && body[key] === serviceTier)) &&
    body.model === model && (body.stream === undefined || body.stream === false) &&
    (body.n === undefined || body.n === 1) &&
    Number.isSafeInteger(body.max_completion_tokens) && body.max_completion_tokens > 0 &&
    Array.isArray(body.messages) && body.messages.length > 0 && (allowTools ? validToolMessages(body) :
    body.messages.every(message => message && Object.keys(message).length === 2 &&
      (TEXT_ROLES.includes(message.role) || (allowAssistantHistory && message.role === "assistant")) &&
      typeof message.content === "string") &&
    (!allowAssistantHistory || !body.messages.some(message => message.role === "assistant") ||
      (body.messages.at(-1).role === "user" && body.messages.find(message => message.role !== "system")?.role === "user")));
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
    ...(effort === undefined ? {} : { reasoning_effort: expectedReasoningEffort(body, effort) }),
    ...(profile?.serviceTier === "default" ? { service_tier: "default" } : {}) }, false, credentials);
}
