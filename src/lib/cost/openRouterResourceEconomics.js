import { decimalShift, openRouterProvenance } from "../modelCatalog/openRouterCatalog.js";

function difference(left, right) {
  if (left === null || right === null) return null;
  const precision = Math.max(left.split(".")[1]?.length ?? 0, right.split(".")[1]?.length ?? 0);
  const scaled = value => {
    const [integer, fraction = ""] = value.split(".");
    return BigInt(integer + fraction.padEnd(precision, "0"));
  };
  const result = scaled(left) - scaled(right);
  const text = decimalShift(String(result < 0n ? -result : result), -precision);
  return text === null ? null : (result < 0n ? "-" + text : text);
}

/** Read-only evidence scoped to model, credential or account. Provider limits are advisory. */
export function readOpenRouterResourceEconomics({ model, endpoints, key, credits, observedAt }) {
  const amount = (object, field) => decimalShift(object?.data?.[field]);
  const total = amount(credits, "total_credits"), used = amount(credits, "total_usage");
  return { model, endpoints, key: key ? {
    limit: amount(key, "limit"), remaining: amount(key, "limit_remaining"), usage: amount(key, "usage"),
    reset: ["daily", "weekly", "monthly"].includes(key.data?.limit_reset) ? key.data.limit_reset : null,
    evidence: openRouterProvenance("/api/v1/key", observedAt, "api_key"),
  } : null, credits: credits ? {
    total, used, remaining: difference(total, used), currency: "USD",
    evidence: openRouterProvenance("/api/v1/credits", observedAt, "account"),
  } : null, availability: "catalog_observation", entitlement: "unknown", providerReportedCharge: null };
}
