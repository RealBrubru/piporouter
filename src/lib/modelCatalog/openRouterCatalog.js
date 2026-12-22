import { decimalBudgetRate } from "../budget/budget.js";

const PART = "[a-z0-9][a-z0-9._-]{0,78}";
const MODEL = new RegExp(`^(?!openrouter/)${PART}/${PART}(?::free)?$`);
const CATALOG_ID = new RegExp(`^${PART}/${PART}(?::${PART})?$`);
const ENDPOINT = new RegExp(`^${PART}(?:/${PART}){0,3}$`);
export const exactOpenRouterModel = value => typeof value === "string" && value.length <= 149 && MODEL.test(value) && !/-latest(?::free)?$/.test(value);
export const exactOpenRouterEndpoint = value => typeof value === "string" && value.length <= 100 && ENDPOINT.test(value);
export const validOpenRouterProviderName = value => typeof value === "string" && value.trim() === value &&
  /^[a-z0-9][a-z0-9 .&()_/-]{0,99}$/i.test(value) && !/(?:^|[:/])(?:sk-|gh[pousr]_|github_pat_)/i.test(value);
export const OPENROUTER_ORIGIN = "https://openrouter.ai";
export const OPENROUTER_CHAT = OPENROUTER_ORIGIN + "/api/v1/chat/completions";

const numeric = /^(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Shift an exact nonnegative decimal or JSON number lexeme, without using binary floating point. */
export function decimalShift(value, shift = 0) {
  if (typeof value !== "string" || value.length > 80 || !numeric.test(value)) return null;
  const [base, exponent = "0"] = value.toLowerCase().split("e");
  const e = Number(exponent) + shift;
  if (!Number.isSafeInteger(e) || Math.abs(e) > 50) return null;
  const [whole, fraction = ""] = base.split(".");
  const digits = whole + fraction;
  const pivot = whole.length + e;
  const left = (pivot > 0 ? digits.slice(0, pivot).padEnd(pivot, "0") : "").replace(/^0+/, "") || "0";
  const right = ((pivot < 0 ? "0".repeat(-pivot) : "") + digits.slice(Math.max(0, pivot))).replace(/0+$/, "");
  return left + (right ? "." + right : "");
}

export function nanoUsd(value) {
  const shifted = decimalShift(value, 9);
  if (shifted === null) return null;
  const [whole, fraction] = shifted.split(".");
  return whole.length <= 27 ? (BigInt(whole) + (fraction ? 1n : 0n)).toString() : null;
}

export const parseOpenRouterJson = text => JSON.parse(text, (key, value, context) =>
  (["cost", "total_cost", "total_credits", "total_usage", "limit", "limit_remaining", "usage", "usage_daily",
    "usage_weekly", "usage_monthly"].includes(key) && typeof value === "number") ? context?.source ?? null : value);

const pricing = value => Object.fromEntries(Object.entries(value ?? {}).filter(([key]) =>
  key !== "discount" && /^[a-zA-Z0-9_-]{1,48}$/.test(key)).map(([key, amount]) => [key, decimalShift(amount)]));
const discountMetadata = value => {
  if (!Object.hasOwn(value ?? {}, "discount")) return {};
  const discount = value.discount;
  return { discount: typeof discount === "number" && Number.isFinite(discount) && discount >= 0 ? discount : null };
};
const pricingUnits = { prompt: "usd_per_token", completion: "usd_per_token", input_cache_read: "usd_per_token",
  input_cache_write: "usd_per_token", internal_reasoning: "usd_per_token", request: "usd_per_request", image: "usd_per_image" };
const supportedParameters = values => Array.isArray(values) ? values.filter(p => /^[a-z_]{1,48}$/.test(p)) : [];
const tokens = v => Number.isSafeInteger(v) && v > 0 ? v : null;
const expirationDate = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const day = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value ? value : null;
};
export const openRouterProvenance = (path, observedAt, scope) => ({ provider: "openrouter", source: path, scope, observedAt, validUntil: observedAt + 60_000 });

export function normalizeOpenRouterModels(payload, observedAt, authenticated = false) {
  if (!Array.isArray(payload?.data)) throw new Error("Invalid OpenRouter model catalog");
  return payload.data.filter(item => typeof item?.id === "string" && item.id.length <= 160 && CATALOG_ID.test(item.id)).map(item => ({
    id: item.id, identity: "openrouter/" + item.id, freeVariant: item.id.endsWith(":free"),
    exactSelection: exactOpenRouterModel(item.id),
    expirationDate: expirationDate(item.expiration_date),
    textOnly: Array.isArray(item.architecture?.input_modalities) && item.architecture.input_modalities.join(",") === "text" &&
      Array.isArray(item.architecture?.output_modalities) && item.architecture.output_modalities.join(",") === "text",
    pricing: pricing(item.pricing), pricingUnits, ...discountMetadata(item.pricing), contextLength: tokens(item.context_length),
    parameters: supportedParameters(item.supported_parameters),
    provenance: openRouterProvenance(authenticated ? "/api/v1/models/user" : "/api/v1/models", observedAt,
      authenticated ? "credential_catalog" : "catalog_reference"),
  }));
}

export function normalizeOpenRouterEndpoints(payload, model, observedAt) {
  if (!exactOpenRouterModel(model) || payload?.data?.id !== model || !Array.isArray(payload.data.endpoints)) {
    throw new Error("Invalid OpenRouter endpoint scope");
  }
  return payload.data.endpoints.map(item => ({
    tag: exactOpenRouterEndpoint(item?.tag) && (item.model_id == null || item.model_id === model) ? item.tag : null,
    providerName: validOpenRouterProviderName(item?.provider_name) ? item.provider_name : null,
    status: Number.isSafeInteger(item?.status) ? item.status : null,
    parameters: supportedParameters(item?.supported_parameters),
    contextLength: tokens(item?.context_length), maxInput: tokens(item?.max_prompt_tokens),
    maxOutput: tokens(item?.max_completion_tokens), pricing: pricing(item?.pricing), pricingUnits, ...discountMetadata(item?.pricing),
    tiered: Boolean((item?.variable_pricings != null &&
      (!Array.isArray(item.variable_pricings) || item.variable_pricings.length)) || item?.pricing?.tiers || item?.service_tier),
    provenance: openRouterProvenance("/api/v1/models/{author}/{slug}/endpoints", observedAt, model),
  }));
}

export function openRouterTokenRates(endpoint) {
  const p = endpoint.pricing;
  // OpenRouter max_price treats an omitted request fee as zero. An omitted
  // image rate does not apply to this text-only path. Explicit unknown or
  // positive prices and tiered or otherwise unknown fees remain unsupported.
  // Use the listed rates without applying commercial discount metadata.
  const auxiliary = Object.keys(p).filter(k => !["prompt", "completion", "input_cache_read", "input_cache_write", "request", "image"].includes(k));
  if (endpoint.tiered || endpoint.discount === null ||
      (Object.hasOwn(p, "request") && p.request !== "0") || (Object.hasOwn(p, "image") && p.image !== "0") ||
      auxiliary.some(k => p[k] !== "0") ||
      (Object.hasOwn(p, "input_cache_write") && p.input_cache_write !== "0")) return null;
  const input = decimalShift(p.prompt, 6), output = decimalShift(p.completion, 6);
  const cachedInput = Object.hasOwn(p, "input_cache_read") ? decimalShift(p.input_cache_read, 6) : input;
  if ([input, output, cachedInput].some(rate => decimalBudgetRate(rate) === null) ||
      decimalBudgetRate(cachedInput) > decimalBudgetRate(input)) return null;
  return { input, cachedInput, cacheWrite: input, output, reasoning: output };
}
