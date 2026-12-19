import { usesProtectedGatewayKey } from "@/lib/routing/protectedGatewayKey.js";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { extractClientApiKey } from "@/shared/utils/clientApiKey.js";
import { errorResponse } from "open-sse/utils/error.js";

const OPENAI_PATHS = ["/api/v1", "/v1", "/v1/v1"];
const CHAT_PATHS = new Set(OPENAI_PATHS.map(base => base + "/chat/completions"));
const MODEL_PATHS = new Set(OPENAI_PATHS.map(base => base + "/models"));

export function isProtectedChatRoute(request) {
  return request.method === "POST" && CHAT_PATHS.has(new URL(request.url).pathname.replace(/\/$/, ""));
}

function isProtectedModelsRoute(request) {
  return request.method === "GET" && MODEL_PATHS.has(new URL(request.url).pathname.replace(/\/$/, ""));
}

export const unsupportedConnectionRoute = () =>
  errorResponse(403, "This route does not support API keys with connection restrictions.");

export async function readClientConnectionPolicy(request, lookup = getApiKeyByKey) {
  const key = extractClientApiKey(request);
  if (!key) return { key: null, record: null };
  if (lookup === getApiKeyByKey && usesProtectedGatewayKey(request)) {
    return { denial: errorResponse(403, "This route does not support protected gateway API keys.") };
  }
  let record;
  try {
    record = await lookup(key);
  } catch {
    return { denial: errorResponse(503, "API key policy is unavailable.") };
  }
  const policy = record?.connectionPolicy;
  if (policy?.mode === "invalid") {
    return { denial: errorResponse(403, "API key connection policy is invalid.") };
  }
  if (["restricted", "unrestricted"].includes(policy?.mode) && record.isActive !== true) {
    return { denial: errorResponse(401, "Invalid API key.") };
  }
  if (policy?.mode !== "restricted") return { key, record };
  return { key, record, eligibleIds: new Set(policy.connectionIds) };
}

// The supported handlers resolve their own policy. All other ingress paths
// reject restricted keys before any route-specific logic or provider lookup.
export async function blockUnsupportedConnectionRoute(request) {
  if (isProtectedChatRoute(request) || isProtectedModelsRoute(request) || !extractClientApiKey(request)) return null;
  const policy = await readClientConnectionPolicy(request);
  return policy.denial ?? (policy.eligibleIds ? unsupportedConnectionRoute() : null);
}

export function supportsConnectionPolicy(connection) {
  return connection.provider === "openai" && connection.authType === "apikey" &&
    typeof connection.apiKey === "string" && connection.apiKey.length > 0;
}

export function isEligibleOpenAiConnection(connection, allowed) {
  return connection.isActive !== false && allowed.has(connection.id) && supportsConnectionPolicy(connection);
}
