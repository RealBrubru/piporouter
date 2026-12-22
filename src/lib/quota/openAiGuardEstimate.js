import { randomUUID } from "node:crypto";

const DAY_MS = 86_400_000;
const FIELDS = ["model", "messages", "max_completion_tokens", "n", "stream"];
const ROLES = ["system", "user"];
export const OPENAI_GUARD_ESTIMATE_METHOD = "openai-json-utf8-v1";

export function isOpenAiGuardProfile(profile, { maxOutputTokens = 256 } = {}) {
  return typeof profile?.model === "string" && /^[a-z0-9][a-z0-9_.:-]{0,100}$/i.test(profile.model) &&
    Number.isSafeInteger(profile.inputPaddingPercent) && profile.inputPaddingPercent >= 100 && profile.inputPaddingPercent <= 1000 &&
    Number.isSafeInteger(profile.maxBodyBytes) && profile.maxBodyBytes >= 256 && profile.maxBodyBytes <= 65536 &&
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
  if (!body || typeof body !== "object" || Object.keys(body).some(key => !FIELDS.includes(key)) ||
      body.model !== profile.model || body.n !== 1 || body.stream !== false ||
      !Number.isSafeInteger(body.max_completion_tokens) || body.max_completion_tokens <= 0 ||
      body.max_completion_tokens > profile.maxCompletionTokens || !Array.isArray(body.messages) ||
      body.messages.length === 0 || body.messages.some(message => !message || typeof message !== "object" ||
        Object.keys(message).length !== 2 || !ROLES.includes(message.role) || typeof message.content !== "string")) return null;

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
