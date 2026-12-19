const PREFIX = "pr-protected-";
const PATHS = new Set(["/v1/chat/completions", "/api/v1/chat/completions", "/v1/v1/chat/completions"]);

export const validProtectedGatewayKey = key => /^pr-protected-[a-f0-9]{64}$/.test(key ?? "");

// Scan all conventional key carriers. A second header or query key cannot
// make an opted-in key slip into the conventional handler.
export function usesProtectedGatewayKey(request) {
  const url = new URL(request.url);
  const values = ["authorization", "x-api-key", "x-goog-api-key"].flatMap(name =>
    (request.headers.get(name) ?? "").split(",").map(value => value.trim().replace(/^Bearer[ \t]+/i, "")));
  return [...values, ...url.searchParams.getAll("key")].some(value => value.trim().startsWith(PREFIX));
}

export function isProtectedGatewayChat(request) {
  const url = new URL(request.url);
  return request.method === "POST" && PATHS.has(url.pathname.replace(/\/$/, "")) && !url.search;
}

export function protectedGatewayError(status, code, mode = "unavailable") {
  return Response.json({ error: { code } }, {
    status, headers: { "cache-control": "no-store", "x-piporouter-protected-mode": mode },
  });
}
