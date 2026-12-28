const descriptions = {
  unsupported_inference_geography: "This model does not support the inference_geo request field.",
  spend_limit: "Anthropic reported an enforced spend limit.",
  invalid_request_error: "Anthropic rejected the Messages request.",
  authentication_error: "Anthropic could not authenticate the credential.",
  billing_error: "Anthropic reported a billing problem.",
  permission_error: "Anthropic refused access to the requested resource.",
  not_found_error: "Anthropic could not find the requested resource.",
  request_too_large: "Anthropic rejected the request size.",
  rate_limit_error: "Anthropic reported a rate limit.",
  api_error: "Anthropic reported an API error.",
  overloaded_error: "Anthropic reported an overload.",
  timeout_error: "Anthropic reported a timeout.",
};

const reasons = new Set(["unsupported_inference_geography", "spend_limit"]);

export function normalizeAnthropicError(value) {
  if (value?.type !== "error") return null;
  const error = value.error;
  if (!validAnthropicError({ type: error?.type })) return null;
  const code = error.details?.error_code;
  const message = typeof error.message === "string" ? error.message : "";
  const reason = code === "enforced_spend_limit_reached" ? "spend_limit"
    : error.type === "invalid_request_error" && /\binference_geo\b/i.test(message) &&
      /\b(?:unsupported|does not support|not supported)\b/i.test(message)
      ? "unsupported_inference_geography" : undefined;
  return { type: error.type, ...(reason ? { reason } : {}) };
}

export function validAnthropicError({ type, reason }) {
  return typeof type === "string" && Object.hasOwn(descriptions, type) && !reasons.has(type) &&
    (reason === undefined || reasons.has(reason));
}

export function describeAnthropicError({ type, reason }) {
  return descriptions[reason ?? type];
}
