const PRICING = "https://platform.claude.com/docs/en/models/";
const review = (model, source, bands) => ({
  provider: "anthropic", model, source: PRICING + source + "/overview", reviewedAt: "2026-12-28",
  kind: "public_reference", currency: "USD", unit: "per_million_tokens", modality: "standard_claude_api", bands,
});

const prices = {
  "claude-haiku-4-5-20251001": review("claude-haiku-4-5-20251001", "haiku-4-5", [
    { maxPromptTokens: null, input: "1", output: "5", cacheRead: "0.10", cacheWrite5m: "1.25", cacheWrite1h: "2" },
  ]),
  "claude-sonnet-5-6": review("claude-sonnet-5-6", "sonnet-5-6", [
    { maxPromptTokens: null, input: "2", output: "10", cacheRead: "0.10", cacheWrite5m: "2.50", cacheWrite1h: "4" },
  ]),
  "claude-haiku-5-5": review("claude-haiku-5-5", "haiku-5-5", [
    { maxPromptTokens: 100000, input: "0.10", output: "0.50", cacheRead: "0.01", cacheWrite5m: "0.125", cacheWrite1h: "0.20" },
    { maxPromptTokens: null, input: "0.50", output: "2.50", cacheRead: "0.05", cacheWrite5m: "0.625", cacheWrite1h: "1" },
  ]),
};

export const isAnthropicModel = value => typeof value === "string" && /^claude-[a-z0-9-]{1,100}$/.test(value);
export const anthropicReferencePrice = model => Object.hasOwn(prices, model) ? prices[model] : null;
export const anthropicTime = value => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
  Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

export function normalizeAnthropicModel(row) {
  if (row?.type !== "model" || !isAnthropicModel(row.id)) return null;
  const count = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  const flag = value => typeof value?.supported === "boolean" ? value.supported : null;
  return {
    id: row.id, identity: "anthropic/" + row.id, createdAt: anthropicTime(row.created_at),
    lifecycle: ["active", "deprecated", "retired", "preview"].includes(row.lifecycle) ? row.lifecycle : null,
    deprecatedAt: anthropicTime(row.deprecated_at), retiresAt: anthropicTime(row.retires_at),
    inputTokenLimit: count(row.max_input_tokens), outputTokenLimit: count(row.max_tokens),
    capabilities: Object.fromEntries(["image_input", "pdf_input", "structured_outputs", "thinking",
      "context_management", "search_result_blocks", "code_execution", "citations"]
      .map(name => [name, flag(row.capabilities?.[name])])),
    referencePrice: anthropicReferencePrice(row.id),
  };
}
