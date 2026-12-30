import { randomUUID } from "node:crypto";
import { expectedReasoningEffort, REASONING_EFFORTS, textRequestOptions, validTextRequest } from "./openAiProtectedRequest.js";

const DAY_MS = 86_400_000;
export const OPENAI_GUARD_ESTIMATE_METHOD = "openai-json-utf8-v1";

/** Largest request and answer that an owner can approve for an agent with tools. */
export const AGENT_BODY_BYTES = 262_144;
export const AGENT_OUTPUT_TOKENS = 4096;

export function isOpenAiGuardProfile(profile, { maxOutputTokens = profile?.tools === true ? AGENT_OUTPUT_TOKENS : profile?.conversation === true ? 1024 : 256,
  maxBodyBytes = profile?.tools === true ? AGENT_BODY_BYTES : 65536 } = {}) {
  return (profile?.tools === undefined || (profile.tools === true && profile.conversation === true)) &&
    (profile?.conversation === undefined || typeof profile.conversation === "boolean") &&
    (profile?.reasoningEffort === undefined || REASONING_EFFORTS.includes(profile.reasoningEffort)) &&
    (profile?.serviceTier === undefined || profile.serviceTier === "default") &&
    typeof profile?.model === "string" && /^[a-z0-9][a-z0-9_.:-]{0,100}$/i.test(profile.model) &&
    Number.isSafeInteger(profile.inputPaddingPercent) && profile.inputPaddingPercent >= 100 && profile.inputPaddingPercent <= 1000 &&
    Number.isSafeInteger(profile.maxBodyBytes) && profile.maxBodyBytes >= 256 && profile.maxBodyBytes <= maxBodyBytes &&
    Number.isSafeInteger(profile.maxCompletionTokens) && profile.maxCompletionTokens >= 1 && profile.maxCompletionTokens <= maxOutputTokens;
}

/** Estimates exposure from the final serialized request. The profile belongs to the administrator. */
export function estimateOpenAiGuardSubmission(serializedBody, profile, at = Date.now()) {
  if (typeof serializedBody !== "string" || !Number.isSafeInteger(at) || at < 0 ||
      !isOpenAiGuardProfile(profile)) return null;
  const inputBytes = Buffer.byteLength(serializedBody, "utf8");
  if (inputBytes > profile.maxBodyBytes) return null;
  let body;
  try {
    body = JSON.parse(serializedBody);
  } catch {
    return null;
  }
  if (!validTextRequest(body, profile.model, textRequestOptions(profile)) || body.n !== 1 || body.stream !== false ||
      body.max_completion_tokens > profile.maxCompletionTokens ||
      body.reasoning_effort !== expectedReasoningEffort(body, profile.reasoningEffort) || body.service_tier !== profile.serviceTier) return null;

  // Use the entire wire JSON (including escaping and roles) at one estimated
  // token per byte. Provider framing and its actual tokenizer remain unknown.
  const input = (BigInt(inputBytes) * BigInt(profile.inputPaddingPercent) + 99n) / 100n;
  const output = BigInt(body.max_completion_tokens);
  return {
    estimate: { tokens: String(input + output), windowStart: Math.floor(at / DAY_MS) * DAY_MS, evidenceId: randomUUID(),
      method: OPENAI_GUARD_ESTIMATE_METHOD, inputTokens: String(input), outputTokens: String(output), inputPaddingPercent: profile.inputPaddingPercent },
    method: OPENAI_GUARD_ESTIMATE_METHOD,
    model: profile.model,
    inputBytes,
    inputTokensEstimate: String(input),
    outputTokensEstimate: String(output),
    inputPaddingPercent: profile.inputPaddingPercent,
  };
}
