import { isMunitoModelId } from "../modelCatalog/munitoCatalog.js";
import { lifecycleIssue } from "../quota/resourceLifecycle.js";

const HOSTS = { global: "https://api.munito.ai", eu: "https://api.eu.munito.ai" };
const ADMIN = "https://api.munito.ai/admin/v1";
const MAX_BYTES = 1024 * 1024;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const usd = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? String(value) : null;
const text = (value, max = 64) => typeof value === "string" && value.length <= max && /^[\w .:@+-]*$/.test(value) ? value : null;
const instant = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

/** GET-only reads. No method here can create an inference or change the account. */
export function createMunitoClient({ fetcher = fetch, now = Date.now } = {}) {
  async function get(url, apiKey, signal) {
    const timeout = AbortSignal.timeout(10_000);
    const response = await fetcher(url, { method: "GET", redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { accept: "application/json", authorization: "Bearer " + apiKey } });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) {
        const seconds = Number(response.headers.get("retry-after") ?? 0);
        throw lifecycleIssue("rate_limited", { retryAfterMs: Number.isFinite(seconds) ? Math.min(86_400, Math.max(0, seconds)) * 1000 : 0 });
      }
      throw lifecycleIssue([401, 403].includes(response.status) ? "authorization" : "http_error");
    }
    const body = await response.text();
    if (Buffer.byteLength(body) > MAX_BYTES) throw lifecycleIssue("partial_response");
    try { return JSON.parse(body); } catch { throw lifecycleIssue("partial_response"); }
  }
  const rows = value => { if (!Array.isArray(value)) throw lifecycleIssue("partial_response"); return value; };

  return {
    async models({ apiKey, region, signal }) {
      if (!Object.hasOwn(HOSTS, region)) throw lifecycleIssue("configuration");
      const payload = await get(HOSTS[region] + "/inference/v1/models", apiKey, signal);
      return [...new Set(rows(payload?.data).map(row => row?.id).filter(isMunitoModelId))].sort();
    },
    /** Admin API (admin:read). The organization name and members are not read. */
    async account({ adminKey, signal }) {
      const organization = await get(ADMIN + "/organization", adminKey, signal);
      const limits = await get(ADMIN + "/limits", adminKey, signal);
      // Free daily allowances reset at 00:00 UTC. Usage ranges use whole minutes.
      const at = now();
      const start = at - at % 86_400_000;
      const end = at - at % 60_000;
      let usage = null;
      if (end > start) {
        const query = new URLSearchParams({ start: new Date(start).toISOString(), end: new Date(end).toISOString(), group_by: "model" });
        const report = await get(ADMIN + "/usage?" + query, adminKey, signal);
        usage = { dayStart: start, through: end, models: rows(report?.groups).map(group => {
          const totalTokens = count(group?.total_tokens);
          if (typeof group?.id !== "string" || totalTokens === null) throw lifecycleIssue("partial_response");
          return { id: group.id, totalTokens };
        }) };
      }
      const id = text(organization?.id);
      if (!id) throw lifecycleIssue("partial_response");
      return {
        organization: { id, status: text(organization.status), usageTier: text(organization.usage_tier),
          dataRegion: text(organization.data_region) },
        spend: rows(limits?.periods).slice(0, 4).map(period => ({ period: text(period?.period),
          spentUsd: usd(period?.spent_usd), limitUsd: usd(period?.limit_usd), stoppedUntil: instant(period?.stopped_until) })),
        usage,
      };
    },
  };
}
