// Reviewed snapshot of https://docs.munito.ai/{models,pricing,rate-limits,deprecations}.
// Published terms only: none of this describes a particular organization.
export const MUNITO_REVIEWED_AT = "2026-12-29";
export const MUNITO_FREE_CONTEXT_TOKENS = 256_000;
export const MUNITO_PRICES_FROM = Date.UTC(2026, 11, 26, 12);
const REPLACEMENT = "deepseek-ai/deepseek-v4.1-flash-1214";

const tiers = (standard, priority, flex) => Object.fromEntries(Object.entries({ standard, priority, flex })
  .map(([name, [input, cachedInput, output]]) => [name, { input, cachedInput, output }]));
const model = (contextTokens, freeDailyTokens, freeRates, global, eu = global, deprecation = null) =>
  ({ contextTokens, freeDailyTokens, freeRates, prices: { global, eu }, deprecation });
const rates = (requestsPerMinute, inputTokensPerMinute, outputTokensPerMinute) =>
  ({ requestsPerMinute, inputTokensPerMinute, outputTokensPerMinute });
// The alias starts on aliasFrom and keeps the old price until the day before repricedFrom.
const alias = (aliasFrom, repricedFrom) =>
  ({ aliasFrom: Date.parse(aliasFrom + "T00:00:00Z"), repricedFrom: Date.parse(repricedFrom + "T00:00:00Z"), replacement: REPLACEMENT });

const models = {
  [REPLACEMENT]: model(1_048_576, 1_000_000, rates(2.5, 250_000, 2_000),
    tiers(["0.23", "0.0045", "0.90"], ["0.40", "0.0079", "1.60"], ["0.12", "0.0023", "0.45"]),
    tiers(["0.30", "0.01", "1.20"], ["0.53", "0.018", "2.10"], ["0.15", "0.005", "0.60"])),
  "munito/deepseek-v4.1-flash-1017-abliterated": model(1_048_576, null, null,
    tiers(["0.30", "0.02", "1.00"], ["0.53", "0.035", "1.80"], ["0.15", "0.01", "0.50"])),
  "deepseek-ai/deepseek-v4.1-flash-1017": model(1_048_576, 1_000_000, rates(200, 400_000, 60_000),
    tiers(["0.27", "0.0054", "1.00"], ["0.47", "0.0095", "1.80"], ["0.14", "0.0027", "0.50"]),
    tiers(["0.30", "0.006", "1.20"], ["0.53", "0.011", "2.10"], ["0.15", "0.003", "0.60"]), alias("2027-01-05", "2027-01-19")),
  "zai-org/glm-5.3-flash": model(1_048_576, 1_000_000, rates(10, 150_000, 15_000),
    tiers(["0.13", "0.027", "0.45"], ["0.23", "0.047", "0.79"], ["0.065", "0.014", "0.23"]),
    tiers(["0.15", "0.03", "0.50"], ["0.26", "0.053", "0.88"], ["0.075", "0.015", "0.25"]), alias("2026-12-29", "2027-01-12")),
  "thinkingmachines/inkling-2-mini": model(1_048_576, 4_000_000, rates(15, 120_000, 7_500),
    tiers(["0.10", "0.02", "0.40"], ["0.18", "0.035", "0.70"], ["0.05", "0.01", "0.20"]),
    tiers(["0.11", "0.022", "0.44"], ["0.19", "0.039", "0.77"], ["0.055", "0.011", "0.22"]), alias("2027-01-05", "2027-01-19")),
  "google/gemma-4-12b": model(32_768, 4_000_000, rates(20, 40_000, 6_000),
    tiers(["0.10", "0.10", "0.30"], ["0.18", "0.18", "0.53"], ["0.05", "0.05", "0.15"]),
    tiers(["0.11", "0.11", "0.33"], ["0.19", "0.19", "0.58"], ["0.055", "0.055", "0.17"]), alias("2027-01-05", "2027-01-19")),
};

export const MUNITO_CHAT_MODELS = Object.keys(models);
export const isMunitoModelId = value => typeof value === "string" &&
  /^[a-z0-9][a-z0-9-]{0,47}\/[a-z0-9][a-z0-9._-]{0,99}$/.test(value);

export function munitoModel(id, at) {
  if (!Object.hasOwn(models, id)) return null;
  const { prices, deprecation, ...facts } = models[id];
  const aliased = Boolean(deprecation) && at >= deprecation.aliasFrom;
  return { id, ...facts, lifecycle: aliased ? "alias" : deprecation ? "deprecated" : "active",
    servedBy: aliased ? deprecation.replacement : id,
    aliasFrom: deprecation?.aliasFrom ?? null, replacement: deprecation?.replacement ?? null };
}

/** USD per million tokens. Null when no reviewed price applies at that instant. */
export function munitoReferencePrice(id, region, at) {
  const entry = Object.hasOwn(models, id) ? models[id] : null;
  if (!entry || at < MUNITO_PRICES_FROM) return null;
  const billed = entry.deprecation && at >= entry.deprecation.repricedFrom ? models[entry.deprecation.replacement] : entry;
  const byTier = billed.prices[region];
  return byTier ? { currency: "USD", unit: "per_million_tokens", region, reviewedAt: MUNITO_REVIEWED_AT, tiers: byTier } : null;
}
