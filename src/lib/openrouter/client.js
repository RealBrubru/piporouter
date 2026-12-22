import { validOpenRouterProviderName, decimalShift, OPENROUTER_ORIGIN, exactOpenRouterModel, normalizeOpenRouterEndpoints, normalizeOpenRouterModels,
  parseOpenRouterJson } from "../modelCatalog/openRouterCatalog.js";
import { readOpenRouterResourceEconomics } from "../cost/openRouterResourceEconomics.js";

const MAX_BYTES = 8 * 1024 * 1024;
const generationId = id => typeof id === "string" && /^gen-[A-Za-z0-9_-]{1,150}$/.test(id);
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
const issue = (code, extra) => Object.assign(new Error(code), { code, ...extra });
const modelPath = model => model.split("/").map(encodeURIComponent).join("/");

function complete(payload, rows) {
  if (!Array.isArray(rows) || payload.partial === true || payload.complete === false ||
      (payload.data && !Array.isArray(payload.data) && (payload.data.partial === true || payload.data.complete === false)) ||
      [payload, payload.data, payload.pagination, payload.data?.pagination, payload.links, payload.data?.links].some(page =>
        page?.has_more === true || page?.next || page?.next_cursor ||
        [page?.total, page?.total_count].some(total => Number.isSafeInteger(total) && total !== rows.length))) {
    throw issue("partial_response");
  }
}

/** The only network access used by discovery. The runtime consumes local evidence. */
export function createOpenRouterResourceClient({ fetcher = fetch, now = Date.now } = {}) {
  async function get(path, apiKey, optional = false, signal, allowMissing = false) {
    const timeout = AbortSignal.timeout(10_000);
    const response = await fetcher(OPENROUTER_ORIGIN + path, {
      method: "GET", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { accept: "application/json", ...(apiKey ? { authorization: "Bearer " + apiKey } : {}) },
    });
    if ((optional && [401, 403].includes(response.status)) || (allowMissing && response.status === 404)) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok || !response.body || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      if (response.status === 429) {
        const header = response.headers.get("retry-after") ?? "";
        const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now();
        throw issue("rate_limited", { retryAfterMs: Number.isFinite(delay) ? Math.min(86_400_000, Math.max(0, delay)) : 0 });
      }
      throw issue([401, 403].includes(response.status) ? "authorization" : "http_error");
    }
    if (response.status === 206 || response.headers.has("content-range") || /rel\s*=\s*"?next/i.test(response.headers.get("link") ?? "")) {
      await response.body.cancel();
      throw issue("partial_response");
    }
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return parseOpenRouterJson(Buffer.concat(chunks, size).toString("utf8"));
      size += value.length;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new Error("OpenRouter response exceeds size limit");
      }
      chunks.push(value);
    }
  }

  return {
    async catalog(apiKey, { signal, strict = false } = {}) {
      const at = now();
      const payload = await get(apiKey ? "/api/v1/models/user" : "/api/v1/models", apiKey, false, signal);
      const rows = normalizeOpenRouterModels(payload, at, Boolean(apiKey));
      if (strict) {
        complete(payload, payload.data);
        const ids = payload.data.map(row => row?.id);
        if (!rows.length || ids.some(id => typeof id !== "string" || id.length > 161 ||
            !/^@?~?[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*)?$/.test(id)) ||
            new Set(ids).size !== ids.length) {
          throw issue("partial_response");
        }
      }
      return rows;
    },
    async endpoints(model, apiKey, signal) {
      if (!exactOpenRouterModel(model)) throw issue("configuration");
      const at = now();
      const payload = await get("/api/v1/models/" + modelPath(model) + "/endpoints", apiKey, false, signal);
      complete(payload, payload?.data?.endpoints);
      const rows = normalizeOpenRouterEndpoints(payload, model, at);
      if (rows.some(row => !row.tag) || new Set(rows.map(row => row.tag)).size !== rows.length) throw issue("partial_response");
      return rows;
    },
    async modelMissing(model, signal) {
      if (!exactOpenRouterModel(model)) throw issue("configuration");
      return (await get("/api/v1/model/" + modelPath(model), undefined, false, signal, true)) === null;
    },
    async account(apiKey, signal) {
      const observedAt = now();
      const key = await get("/api/v1/key", apiKey, false, signal);
      const credits = await get("/api/v1/credits", apiKey, true, signal);
      return readOpenRouterResourceEconomics({ key, credits, observedAt });
    },
    async inspect({ model, apiKey, creditsKey }) {
      if (!exactOpenRouterModel(model)) throw new Error("OpenRouter requires an exact model variant");
      const observedAt = now();
      const [modelListing, endpoints, key, credits] = await Promise.all([get(apiKey ? "/api/v1/models/user" : "/api/v1/models", apiKey),
        get("/api/v1/models/" + model.split("/").map(encodeURIComponent).join("/") + "/endpoints", apiKey),
        apiKey ? get("/api/v1/key", apiKey, true) : null, creditsKey ? get("/api/v1/credits", creditsKey, true) : null]);
      const catalog = normalizeOpenRouterModels(modelListing, observedAt, Boolean(apiKey)).filter(item => item.id === model);
      return readOpenRouterResourceEconomics({ model: catalog.length === 1 ? catalog[0] : null,
        endpoints: normalizeOpenRouterEndpoints(endpoints, model, observedAt), key, credits, observedAt });
    },
    async generation(id, apiKey) {
      if (!generationId(id) || !apiKey) throw new Error("Invalid OpenRouter generation scope");
      const body = (await get("/api/v1/generation?id=" + encodeURIComponent(id), apiKey)).data;
      if (body?.id !== id || !exactOpenRouterModel(body.model)) throw new Error("OpenRouter generation identity mismatch");
      return { generationId: id, model: body.model,
        providerName: validOpenRouterProviderName(body.provider_name) ? body.provider_name : null,
        finishReason: ["stop", "length", "tool_calls", "error", "content_filter"].includes(body.finish_reason)
          ? body.finish_reason : null,
        reportedCostUsd: decimalShift(body.total_cost),
        streamed: typeof body.streamed === "boolean" ? body.streamed : null,
        cancelled: typeof body.cancelled === "boolean" ? body.cancelled : null,
        nativeUsage: { inputTokens: tokenCount(body.native_tokens_prompt), outputTokens: tokenCount(body.native_tokens_completion),
          cachedInputTokens: tokenCount(body.native_tokens_cached), reasoningTokens: tokenCount(body.native_tokens_reasoning) },
        byok: typeof body.is_byok === "boolean" ? body.is_byok : null,
        source: "/api/v1/generation", observedAt: now() };
    },
  };
}
