import { decimalShift, OPENROUTER_ORIGIN, exactOpenRouterModel, normalizeOpenRouterEndpoints, normalizeOpenRouterModels,
  parseOpenRouterJson } from "../modelCatalog/openRouterCatalog.js";
import { readOpenRouterResourceEconomics } from "../cost/openRouterResourceEconomics.js";

const MAX_BYTES = 8 * 1024 * 1024;
const generationId = id => typeof id === "string" && /^gen-[A-Za-z0-9_-]{1,150}$/.test(id);

/** The only network access used by discovery. The runtime consumes local evidence. */
export function createOpenRouterResourceClient({ fetcher = fetch, now = Date.now } = {}) {
  async function get(path, apiKey, optional = false) {
    const response = await fetcher(OPENROUTER_ORIGIN + path, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/json", ...(apiKey ? { authorization: "Bearer " + apiKey } : {}) },
    });
    if (optional && [401, 403].includes(response.status)) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok || !response.body || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      throw new Error("OpenRouter resource lookup unavailable");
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
    async catalog(apiKey) {
      const at = now();
      return normalizeOpenRouterModels(await get(apiKey ? "/api/v1/models/user" : "/api/v1/models", apiKey), at, Boolean(apiKey));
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
      return { generationId: id, model: body.model, reportedCostUsd: decimalShift(body.total_cost),
        byok: typeof body.is_byok === "boolean" ? body.is_byok : null,
        source: "/api/v1/generation", observedAt: now() };
    },
  };
}
