import { GEMINI_MODELS_URL, normalizeGeminiModel } from "../modelCatalog/geminiCatalog.js";
import { lifecycleIssue } from "../quota/resourceLifecycle.js";

const MAX_PAGES = 20;
const MAX_BYTES = 1024 * 1024;
const MAX_MODELS = 1000;

async function readPage(response, now) {
  if (response.status !== 200 || !response.body ||
      !/^application\/json\b/i.test(response.headers.get("content-type") ?? "") || response.headers.has("content-range")) {
    await response.body?.cancel();
    if (response.status === 429) {
      const retryAfter = response.headers.get("retry-after") ?? "";
      const delay = /^\d+$/.test(retryAfter) ? 1000 * Number(retryAfter) : Date.parse(retryAfter) - now();
      throw lifecycleIssue("rate_limited", { retryAfterMs: Number.isFinite(delay) ? Math.min(86_400_000, Math.max(0, delay)) : 0 });
    }
    if ([401, 403].includes(response.status)) throw lifecycleIssue("authorization");
    throw lifecycleIssue(response.ok ? "partial_response" : "http_error");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw lifecycleIssue("partial_response");
    }
    chunks.push(next.value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw lifecycleIssue("partial_response"); }
}

export function createGeminiResourceClient({ fetcher = fetch, now = Date.now } = {}) {
  return {
    async catalog(apiKey, signal) {
      const models = new Map(), seenTokens = new Set();
      let token;
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = new URL(GEMINI_MODELS_URL);
        url.searchParams.set("pageSize", "100");
        if (token) url.searchParams.set("pageToken", token);
        const timeout = AbortSignal.timeout(10_000);
        const response = await fetcher(url.href, {
          method: "GET", redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
          headers: { "x-goog-api-key": apiKey, accept: "application/json" },
        });
        const payload = await readPage(response, now);
        if (!Array.isArray(payload?.models) || (payload.models.length === 0 && (page === 0 || payload.nextPageToken))) {
          throw lifecycleIssue("partial_response");
        }
        for (const row of payload.models) {
          const model = normalizeGeminiModel(row);
          if (!model || models.has(model.id) || models.size >= MAX_MODELS) throw lifecycleIssue("partial_response");
          models.set(model.id, model);
        }
        token = payload.nextPageToken;
        if (token === undefined || token === "") {
          const observedAt = now();
          return { models: [...models.values()], evidence: { source: GEMINI_MODELS_URL, scope: "credential_catalog",
            observedAt, validUntil: observedAt + 86_400_000 } };
        }
        if (typeof token !== "string" || token.length > 2048 || seenTokens.has(token)) throw lifecycleIssue("partial_response");
        seenTokens.add(token);
      }
      throw lifecycleIssue("partial_response");
    },
  };
}
