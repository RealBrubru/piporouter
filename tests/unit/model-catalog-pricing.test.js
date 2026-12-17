import { describe, expect, it } from "vitest";
import { resolveReviewedModel } from "open-sse/providers/modelCatalog.js";
import { getPricingForModel } from "open-sse/providers/pricing.js";
import { openAiStandardTariff, quoteOpenAiAnalytics, resolveOpenAiReference } from "../../src/lib/cost/openAiTariff.js";

const model = "gpt-5.4-nano";
const alias = "openai/gpt-5.4-nano";
const snapshot = "gpt-5.4-nano-2026-03-17";
const usage = { prompt_tokens: 12, completion_tokens: 4, cached_tokens: 0, reasoning_tokens: 0 };

describe("reviewed OpenAI model and pricing", () => {
  it("uses one exact identity and tariff for the requested alias and returned snapshot", () => {
    expect(resolveReviewedModel("openai", alias)).toBe(resolveReviewedModel("openai", snapshot));
    expect(openAiStandardTariff(alias)).toEqual(openAiStandardTariff(snapshot));
    expect(quoteOpenAiAnalytics(model, usage, null, snapshot)).toMatchObject({
      amountNanoUsd: "7400", basis: "estimated", modelSource: "provider_returned", tariff: { model, priceKind: "standard",
        revision: "openai-gpt-5.4-nano-standard-2026-12-17",
        sourceUrl: "https://developers.openai.com/api/docs/models/gpt-5.4-nano" },
    });
    expect(quoteOpenAiAnalytics(model, { ...usage, cached_tokens: 2, reasoning_tokens: 3 })?.amountNanoUsd).toBe("7040");
  });

  it("keeps streaming usage without a returned model explicitly estimated at the recorded model rate", () => {
    expect(quoteOpenAiAnalytics(alias, usage)).toMatchObject({
      amountNanoUsd: "7400", basis: "estimated", modelSource: "recorded_model",
    });
    expect(quoteOpenAiAnalytics("gpt-5.4-nano-2099-03-17", usage)).toBeNull();
    expect(resolveOpenAiReference(model, "gpt-5.4-nano-2099-03-17")).toBeNull();
    expect(resolveOpenAiReference(model, "gpt-5")).toBeNull();
    expect(resolveOpenAiReference("fixture-unpriced-alias", snapshot)).toEqual(openAiStandardTariff(snapshot));
  });

  it("keeps unknown and incompatible returned identities unpriced", () => {
    for (const identifier of ["gpt-5.4-nano-2099-03-17", "gpt-5-unknown", "foreign/gpt-5.4-nano", "cline-free/gpt-5.4-nano", "constructor"]) {
      expect(openAiStandardTariff(identifier)).toBeNull();
      expect(quoteOpenAiAnalytics(model, usage, null, identifier)).toBeNull();
    }
    expect(quoteOpenAiAnalytics(model, usage, null, "gpt-5")).toBeNull();
    expect(quoteOpenAiAnalytics(model, { ...usage, cached_tokens: 13 })).toBeNull();
    expect(quoteOpenAiAnalytics(model, { ...usage, cached_tokens: 2 }, { cached: null })).toBeNull();
  });

  it("separates explicitly zero rates from unknown pricing and direct OpenAI from other providers", () => {
    expect(resolveReviewedModel("other-provider", snapshot)).toBeNull();
    expect(getPricingForModel("other-provider", model)).toBeNull();
    expect(getPricingForModel("openai", snapshot)).toMatchObject({ input: 0.2, cached: 0.02, output: 1.25 });
    expect(quoteOpenAiAnalytics("fixture-model", usage)).toBeNull();
    expect(quoteOpenAiAnalytics("fixture-model", usage, { input: 0, output: 0 })).toMatchObject({
      amountNanoUsd: "0", tariff: { source: "admin_override" },
    });
  });
});
