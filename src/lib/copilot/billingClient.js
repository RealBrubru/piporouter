import { decimalShift } from "../modelCatalog/openRouterCatalog.js";
import { lifecycleIssue } from "../quota/resourceLifecycle.js";

const origin = "https://api.github.com";
const MAX_BYTES = 2 * 1024 * 1024;
const fields = ["pricePerUnit", "grossQuantity", "grossAmount", "discountQuantity", "discountAmount", "netQuantity", "netAmount"];
const tokenFields = ["tokenInput", "tokenOutput", "tokenImageInput", "tokenImageOutput", "tokenCacheRead", "tokenCacheWrite"];
const numericFields = new Set([...fields, ...tokenFields, "id"]);
const unknown = () => lifecycleIssue("partial_response");
const safeLabel = value => typeof value === "string" && /^[a-z0-9][a-z0-9 ._:/()+&'@-]{0,127}$/i.test(value) &&
  !/(?:github_pat_|gh[pousr]_|sk-|bearer\s)/i.test(value);

export const githubLogin = value => typeof value === "string" && /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(value);
export const githubAccountId = value => typeof value === "string" && /^[1-9]\d{0,19}$/.test(value);
export const billingMonth = value => typeof value === "string" && /^20\d\d-(0[1-9]|1[0-2])$/.test(value);
export const copilotBillingToken = value => typeof value === "string" && /^github_pat_[a-zA-Z0-9_]{20,255}$/.test(value);

export function billingDecimal(value) {
  if (typeof value !== "string" || !/^\d{1,32}(?:\.\d{1,24})?(?:e[+-]?\d{1,2})?$/i.test(value)) return null;
  const result = decimalShift(value);
  return result !== null && result.length <= 64 ? result : null;
}

function normalizeReport(payload, login, month, kind, at) {
  const [year, number] = month.split("-").map(Number);
  if (!githubLogin(payload?.user) || payload.user.toLowerCase() !== login || payload.timePeriod?.year !== year ||
      payload.timePeriod?.month !== number || payload.timePeriod?.day != null || !Array.isArray(payload.usageItems) ||
      payload.usageItems.length > 500 || payload.partial === true || payload.complete === false || payload.has_more ||
      payload.truncated || payload.next || payload.next_cursor ||
      (payload.total_count != null && payload.total_count !== payload.usageItems.length)) throw unknown();

  const unit = kind === "ai_credit" ? "ai-credits" : "requests";
  // The AI Credits API uses Copilot as the product filter. Its live
  // rows put Copilot AI Credits in the SKU. Keep the documented example
  // product compatible for the same endpoint and unit.
  const products = kind === "ai_credit" ? ["Copilot", "Copilot AI Credits"] : ["Copilot"];
  const rows = payload.usageItems.map(row => {
    if (!products.includes(row?.product) || row.unitType !== unit || !safeLabel(row.sku) ||
        ["organization", "organizationName", "enterprise", "enterpriseName", "billingEntity"].some(field => row[field] != null) ||
        (row.model != null && !safeLabel(row.model))) throw unknown();
    const values = Object.fromEntries(fields.map(key => [key, billingDecimal(row[key])]));
    if (Object.values(values).some(value => value === null)) throw unknown();
    const tokens = Object.fromEntries(tokenFields.map(key => {
      const value = row[key];
      if (value != null && !/^(0|[1-9]\d{0,31})$/.test(value)) throw unknown();
      return [key, value ?? null];
    }));
    return { model: row.model ?? null, product: row.product, sku: row.sku, ...values, tokens };
  });
  return { state: rows.length ? "observed" : "empty", month, unit, currency: "USD", rows,
    source: "/users/{username}/settings/billing/" + kind + "/usage", scope: "personal_billing_account",
    observedAt: at, validUntil: at + 86_400_000 };
}

function retryDelay(headers, at) {
  const retry = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-remaining") === "0" ? Number(headers.get("x-ratelimit-reset")) * 1000 - at : 0;
  const wait = retry && /^\d{1,10}$/.test(retry) ? Number(retry) * 1000 : retry ? Date.parse(retry) - at : 0;
  return Math.min(86_400_000, Math.max(0, Number.isFinite(wait) ? wait : 0, Number.isFinite(reset) ? reset : 0));
}

export function precedingCopilotMonths(month) {
  const [year, number] = month.split("-").map(Number);
  return [2, 3].map(offset => new Date(Date.UTC(year, number - offset, 1)).toISOString().slice(0, 7));
}

export function createCopilotBillingClient({ fetcher = fetch, now = Date.now } = {}) {
  async function get(path, token, signal, optional = false) {
    const timeout = AbortSignal.timeout(10_000);
    const response = await fetcher(origin + path, { method: "GET", redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: {
        accept: "application/vnd.github+json", authorization: "Bearer " + token, "x-github-api-version": "2026-03-10",
      } });
    const rateLimited = response.status === 429 || (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")));
    if (response.status !== 200 || !response.body || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "") ||
        response.headers.has("content-range") || /rel\s*=\s*"?next\b/i.test(response.headers.get("link") ?? "")) {
      await response.body?.cancel();
      if (rateLimited) throw lifecycleIssue("rate_limited", { retryAfterMs: retryDelay(response.headers, now()) });
      if (optional && response.status === 404) return null;
      if ([401, 403].includes(response.status)) throw lifecycleIssue("authorization");
      throw lifecycleIssue(response.ok ? "partial_response" : "http_error");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_BYTES) throw unknown();
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"), (key, value, context) =>
        numericFields.has(key) && typeof value === "number" ? context?.source ?? null : value);
    } catch { throw unknown(); }
  }

  return async function collect({ accountId, username, token, legacyMonth, includeHistory = false, signal }) {
    if (!githubAccountId(accountId) || !githubLogin(username) || !copilotBillingToken(token)) throw lifecycleIssue("configuration");
    const profile = await get("/user", token, signal);
    const login = username.toLowerCase();
    if (profile?.type !== "User" || profile.id !== accountId || !githubLogin(profile.login) ||
        profile.login.toLowerCase() !== login) throw lifecycleIssue("authorization");
    const observedAt = now();
    const currentMonth = new Date(observedAt).toISOString().slice(0, 7);
    const legacy = legacyMonth ?? currentMonth;
    const monthOffset = value => Number(value.slice(0, 4)) * 12 + Number(value.slice(5));
    if (!billingMonth(legacy) || legacy > currentMonth || monthOffset(currentMonth) - monthOffset(legacy) >= 24) {
      throw lifecycleIssue("configuration");
    }
    async function report(kind, month) {
      const [year, number] = month.split("-");
      const query = new URLSearchParams({ year, month: String(Number(number)), product: "Copilot" });
      const payload = await get(`/users/${login}/settings/billing/${kind}/usage?${query}`, token, signal, true);
      return payload === null ? { state: "unavailable", month, observedAt, validUntil: observedAt + 86_400_000 }
        : normalizeReport(payload, login, month, kind, observedAt);
    }
    const definitions = {
      credits: ["ai_credit", currentMonth],
      premiumRequests: ["premium_request", legacy],
    };
    const primary = Object.fromEntries(await Promise.all(Object.entries(definitions).map(async ([key, [kind, month]]) =>
      [key, await report(kind, month)])));
    async function historicalReport(key, [kind, month], period) {
      if (period === month) return primary[key];
      try {
        return await report(kind, period);
      } catch (error) {
        if (signal?.aborted || error.code === "rate_limited") throw error;
        const code = ["authorization", "http_error", "partial_response"].includes(error.code) ? error.code : "lookup_failed";
        return { state: "unavailable", month: period, code, observedAt, validUntil: observedAt + 86_400_000 };
      }
    }
    const history = includeHistory ? Object.fromEntries(await Promise.all(Object.entries(definitions).map(
      async ([key, definition]) => [key, await Promise.all(precedingCopilotMonths(currentMonth).map(period =>
        historicalReport(key, definition, period)
      ))]
    ))) : undefined;
    return { identity: { login, source: "/user", scope: "personal_billing_account", observedAt, validUntil: observedAt + 86_400_000 },
      ...primary, ...(history && { history }) };
  };
}
