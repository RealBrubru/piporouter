import { createHash } from "node:crypto";
import { resolveReviewedModel } from "open-sse/providers/modelCatalog.js";
import { getPricingForModel } from "open-sse/providers/pricing.js";
import { canonicalizeUsage } from "open-sse/utils/usageTracking.js";
import { rateBudgetUsage } from "../budget/budget.js";

const provider = "openai";
const digest = (model, rates) => createHash("sha256").update(JSON.stringify([model, rates])).digest("hex");

export function openAiStandardTariff(identifier) {
  const identity = resolveReviewedModel(provider, identifier);
  if (identity?.tariff) {
    return { ...identity.tariff, model: identity.model, provider, source: "bundled_catalog",
      sourceUrl: identity.source, basis: "current_reference" };
  }
  const price = getPricingForModel(provider, identifier);
  if (!price) return null;
  const rates = {
    input: String(price.input), cachedInput: String(price.cached ?? price.input),
    cacheWrite: String(price.cache_creation ?? price.input), output: String(price.output),
    reasoning: String(price.reasoning ?? price.output),
  };
  return { model: identifier, provider, currency: "USD", priceKind: "standard", source: "bundled_catalog",
    basis: "current_reference", revision: digest(identifier, rates), rates };
}

export function resolveOpenAiReference(recordedModel, returnedModel) {
  const recorded = openAiStandardTariff(recordedModel);
  if (returnedModel == null || returnedModel === recordedModel) return recorded;
  const returned = openAiStandardTariff(returnedModel);
  return returned && (!recorded || recorded.model === returned.model) ? returned : null;
}

export function quoteOpenAiAnalytics(identifier, tokens, override, returnedModel = null) {
  const reference = resolveOpenAiReference(identifier, returnedModel);
  if (returnedModel !== null && returnedModel !== identifier) {
    if (!reference) return null;
    // An identifier-specific override applies only to that identifier or its reviewed snapshot.
    if (!openAiStandardTariff(identifier)) override = null;
  }
  const model = reference?.model ?? identifier;
  let tariff = reference;
  if (override) {
    const rates = { ...reference?.rates };
    for (const [field, category] of Object.entries({ input: "input", cached: "cachedInput",
      cache_creation: "cacheWrite", output: "output", reasoning: "reasoning" })) {
      if (Object.hasOwn(override, field)) rates[category] = String(override[field]);
    }
    tariff = { model, provider, currency: "USD", priceKind: "standard", source: "admin_override",
      revision: digest(model, rates), rates };
  }
  const usage = canonicalizeUsage(tokens);
  if (!usage || !tariff) return null;
  const counts = {
    input: usage.prompt_tokens, output: usage.completion_tokens, cachedInput: usage.cached_tokens ?? 0,
    cacheWrite: usage.cache_creation_input_tokens ?? 0, reasoning: usage.reasoning_tokens ?? 0,
  };
  const quote = rateBudgetUsage({ scopeId: "analytics", provider, model, basis: "estimated", tariff,
    usage: Object.fromEntries(Object.entries(counts).map(([category, count]) => [category, String(count)])) });
  if (quote.amount === null) return null;
  const { rates: _rates, ...provenance } = tariff;
  return { amountNanoUsd: quote.amount, basis: quote.basis, tariff: provenance,
    modelSource: returnedModel === null ? "recorded_model" : "provider_returned" };
}
