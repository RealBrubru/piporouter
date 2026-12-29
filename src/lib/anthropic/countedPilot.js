import { createHash } from "node:crypto";
import { anthropicReferencePrice } from "../modelCatalog/anthropicCatalog.js";

export const ANTHROPIC_COUNTED_MODEL = "claude-haiku-4-5-20251001";
export const ANTHROPIC_PILOT_PROMPT = "Reply only OK.";
export const ANTHROPIC_PILOT_OUTPUT = 32;
export const ANTHROPIC_PILOT_CONTEXT = 200_000;
export const ANTHROPIC_PILOT_DAILY = "1000000";
export const ANTHROPIC_PILOT_MONTHLY = "10000000";
export const ANTHROPIC_PILOT_USAGE_CHECKS = ["complete", "missing_usage", "incomplete_token_breakdown",
  "unexpected_thinking", "unverified_response_scope", "outside_reviewed_tariff"];
export const ANTHROPIC_VERSION = "2026-10-21";

export const anthropicWireDigest = wire => createHash("sha256").update(wire).digest("hex");

export function anthropicPilotInputBound(count) {
  // Provider's count is explicitly approximate. Limit the eligible payload and
  // apply a fixed conservative policy independent of the proposed budget.
  return Number.isSafeInteger(count) && count > 0 && count <= 64 ? Math.max(256, 4 * count + 64) : null;
}

export function anthropicReviewedRates(model) {
  const [band] = anthropicReferencePrice(model)?.bands ?? [];
  if (!band || band.maxPromptTokens !== null) return null;
  return { input: band.input, output: band.output, cachedInput: band.cacheRead,
    cacheWrite: band.cacheWrite5m, cacheWrite1h: band.cacheWrite1h, reasoning: band.output };
}

export function anthropicPilotClientBody() {
  return { model: "anthropic/" + ANTHROPIC_COUNTED_MODEL,
    messages: [{ role: "user", content: ANTHROPIC_PILOT_PROMPT }], max_completion_tokens: ANTHROPIC_PILOT_OUTPUT,
    stream: false };
}

export function anthropicPilotWire() {
  return { model: ANTHROPIC_COUNTED_MODEL, messages: anthropicPilotClientBody().messages,
    max_tokens: ANTHROPIC_PILOT_OUTPUT, stream: false, service_tier: "standard_only",
    thinking: { type: "disabled" } };
}
