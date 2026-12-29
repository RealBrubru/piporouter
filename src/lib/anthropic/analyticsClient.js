import { anthropicTime, isAnthropicModel, normalizeAnthropicModel } from "../modelCatalog/anthropicCatalog.js";
import { decimalShift } from "../modelCatalog/openRouterCatalog.js";
import { lifecycleIssue } from "../quota/resourceLifecycle.js";

const ORIGIN = "https://api.anthropic.com";
const VERSION = "2026-10-21";
const BETA = "analytics-usage-cost-2026-08-24";
const DAY = 86_400_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const USAGE = "/v1/organizations/analytics/usage";
const COST = "/v1/organizations/analytics/cost";
const LIMITS = "/v1/organizations/rate_limits";
const MODELS = "/v1/models";
export const isAnthropicOrganization = value => typeof value === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
export const isAnthropicWorkspace = value => typeof value === "string" && /^wrkspc_[a-zA-Z0-9]{1,80}$/.test(value);
export const isAnthropicAdminKey = value => typeof value === "string" && /^sk-ant-admin[A-Za-z0-9_-]{16,512}$/.test(value);
// The provider authenticates opaque developer keys. This gate only checks
// header/file safety and keeps recognizable Admin API keys out of this path.
export const isAnthropicDeveloperCredential = value => typeof value === "string" &&
  value.length > 0 && value.length <= 4095 && !/[^!-~]/.test(value) && !/^sk-ant-admin/i.test(value);

const partial = () => lifecycleIssue("partial_response");
function list(value) {
  if (!Array.isArray(value)) throw partial();
  return value;
}
const count = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
const label = value => typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;
const model = value => value === null || isAnthropicModel(value);
const cents = value => typeof value === "string" && /^\d{1,22}(?:\.\d{1,6})?$/.test(value)
  ? decimalShift(value, 7) : null;

function dimensions(row, start, end, withCost) {
  const group = row?.group;
  if (!group || !model(group.model) || (group.workspace_id !== null && !isAnthropicWorkspace(group.workspace_id)) ||
      (group.product !== null && !label(group.product)) ||
      anthropicTime(row.starting_at) !== start || anthropicTime(row.ending_at) !== end) throw partial();
  return {
    model: group.model, workspaceId: group.workspace_id, product: group.product,
    ...(withCost ? { costType: group.cost_type === null ? null : label(group.cost_type),
      tokenType: group.token_type === null ? null : label(group.token_type) } : {}),
  };
}

function usageRow(row, start, end) {
  const usage = row.usage;
  if (!usage) throw partial();
  const metrics = {
    uncachedInput: count(usage.uncached_input_tokens), output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens), cacheWrite5m: count(usage.cache_creation?.ephemeral_5m_input_tokens),
    cacheWrite1h: count(usage.cache_creation?.ephemeral_1h_input_tokens),
    requests: count(usage.requests), totalTokens: count(usage.total_tokens),
  };
  // An explicit null count is documented for some groupings. The token dimensions still matter.
  if (Object.entries(metrics).some(([key, value]) => value === null && !(key === "requests" && usage.requests === null))) throw partial();
  return { dimensions: dimensions(row, start, end, false), metrics };
}

function costRow(row, start, end) {
  const cost = row.cost;
  const amountNanoUsd = cents(cost?.amount);
  const listNanoUsd = cents(cost?.list_amount);
  if (cost?.currency !== "USD" || amountNanoUsd === null || listNanoUsd === null ||
      (row.group?.cost_type !== null && !label(row.group?.cost_type)) ||
      (row.group?.token_type !== null && !label(row.group?.token_type))) throw partial();
  return {
    dimensions: dimensions(row, start, end, true),
    amountNanoUsd, listNanoUsd,
    discountNanoUsd: (BigInt(listNanoUsd) - BigInt(amountNanoUsd)).toString(),
  };
}

function limitRow(row, workspaceId) {
  const id = workspaceId ? row?.rate_limit_id : row?.id;
  if (typeof id !== "string" || !/^rlt_[a-zA-Z0-9]{1,80}$/.test(id) ||
      !label(row.group?.type) || (row.models !== null && !list(row.models).every(isAnthropicModel))) throw partial();
  const limits = list(row.limits).map(item => {
    const type = label(item?.type);
    const value = count(item?.value);
    const source = workspaceId ? item?.source?.type : "organization";
    const organizationLimit = workspaceId ? count(item?.org_limit) : value;
    if (!type || value === null || !["organization", "workspace"].includes(source) ||
        (workspaceId && item.org_limit != null && organizationLimit === null)) throw partial();
    const effectiveConfiguredValue = source === "organization" ? value
      : organizationLimit === null ? null : BigInt(value) < BigInt(organizationLimit) ? value : organizationLimit;
    return { type, value, source, organizationLimit, effectiveConfiguredValue };
  });
  return { id, group: row.group.type, models: row.models, workspaceId, limits };
}

export function createAnthropicAnalyticsClient({ fetcher = fetch, now = Date.now } = {}) {
  async function get(path, key, signal, query, beta = false) {
    const url = new URL(path, ORIGIN);
    url.search = query ?? "";
    const headers = { "x-api-key": key, "anthropic-version": VERSION, "user-agent": "PipoRouter/anthropic-collector" };
    if (beta) headers["anthropic-beta"] = BETA;
    const timeout = AbortSignal.timeout(10_000);
    const response = await fetcher(url, { method: "GET", headers, redirect: "error", cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw lifecycleIssue("authorization");
      if (response.status === 429) {
        const retry = response.headers.get("retry-after");
        const delay = retry && /^\d{1,8}$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now();
        throw lifecycleIssue("rate_limited", { retryAfterMs: Number.isFinite(delay) ? Math.max(0, delay) : 0 });
      }
      throw response.status === 206 ? partial() : lifecycleIssue("http_error");
    }
    if (!response.body || response.headers.has("content-range") ||
        !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      throw partial();
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
        size += value.byteLength;
        if (size > MAX_PAGE_BYTES) throw partial();
        chunks.push(value);
      }
    } catch {
      throw partial();
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function pages(path, key, signal, params, { pagination, normalize, identity }) {
    const query = new URLSearchParams(params);
    const beta = pagination === "analytics";
    const cursorOnly = pagination === "rate_limits";
    const cursorParam = pagination === "models" ? "after_id" : "page";
    query.set("limit", "100");
    const seen = new Set(), records = new Map();
    let refreshedAt = null;
    for (let index = 0; index < 20; index++) {
      const page = await get(path, key, signal, query, beta);
      const data = list(page?.data);
      if (page.partial === true || page.complete === false || data.length > 100 || (cursorOnly ? !Object.hasOwn(page, "next_page") : typeof page.has_more !== "boolean")) {
        throw partial();
      }
      if (beta) {
        const refresh = anthropicTime(page.data_refreshed_at);
        if (refresh === null && (data.length || page.has_more || page.data_refreshed_at !== null)) throw partial();
        if (index > 0 && refresh !== refreshedAt) throw partial();
        refreshedAt = refresh;
      }
      for (const row of data) {
        const value = normalize(row);
        const id = value && identity(value);
        if (!id || records.has(id)) throw partial();
        records.set(id, value);
      }
      if (beta && !page.has_more && page.next_page != null) throw partial();
      const more = cursorOnly ? page.next_page !== null : page.has_more;
      if (!more) return { rows: [...records.values()], refreshedAt };
      const cursor = pagination === "models" ? page.last_id : page.next_page;
      if (!data.length || typeof cursor !== "string" || !/^[A-Za-z0-9_.~+\-/=]{1,1024}$/.test(cursor) || seen.has(cursor)) throw partial();
      seen.add(cursor);
      query.set(cursorParam, cursor);
    }
    throw partial();
  }

  async function verifyOrganization(expected, key, signal) {
    const identity = await get("/v1/organizations/me", key, signal);
    if (identity?.type !== "organization" || identity.id !== expected) throw lifecycleIssue("authorization");
  }

  return async ({ organizationId, workspaceIds, adminKey, catalogKey, signal }) => {
    if (!isAnthropicOrganization(organizationId) || !Array.isArray(workspaceIds) || !workspaceIds.every(isAnthropicWorkspace) ||
        !isAnthropicAdminKey(adminKey) || (catalogKey != null && !isAnthropicDeveloperCredential(catalogKey))) throw lifecycleIssue("configuration");
    const at = now();
    const end = Math.floor(at / DAY) * DAY - DAY;
    const start = Math.max(Date.UTC(2026, 0, 1), end - 7 * DAY);
    if (end <= start) throw lifecycleIssue("configuration");
    const window = { starting_at: new Date(start).toISOString(), ending_at: new Date(end).toISOString() };
    const buckets = ["model", "workspace_id", "product"];
    const report = async (path, groups, normalize) => {
      const query = new URLSearchParams(window);
      for (const group of groups) query.append("group_by[]", group);
      const value = await pages(path, adminKey, signal, query, { pagination: "analytics", normalize: row => normalize(row, start, end),
        identity: row => JSON.stringify(row.dimensions) });
      if (value.refreshedAt !== null && value.refreshedAt < end) throw partial();
      return { ...value, state: value.refreshedAt === null ? "unavailable" : value.rows.length ? "observed" : "empty",
        source: path, window, observedAt: at, validUntil: at + 2 * DAY };
    };
    await verifyOrganization(organizationId, adminKey, signal);
    const usage = await report(USAGE, buckets, usageRow);
    const cost = await report(COST, [...buckets, "cost_type", "token_type"], costRow);
    const limits = [];
    for (const workspaceId of [null, ...workspaceIds]) {
      const source = workspaceId ? `/v1/organizations/workspaces/${workspaceId}/rate_limits` : LIMITS;
      const { rows } = await pages(source, adminKey, signal, workspaceId ? { include_inherited: "true" } : {},
        { pagination: "rate_limits", normalize: row => limitRow(row, workspaceId), identity: row => row.id });
      limits.push({ scope: workspaceId ? "workspace" : "organization", workspaceId, rows,
        source, observedAt: at, validUntil: at + DAY, verifiedRemaining: null });
    }
    let catalog = null;
    if (catalogKey) {
      await verifyOrganization(organizationId, catalogKey, signal);
      const { rows } = await pages(MODELS, catalogKey, signal, {}, { pagination: "models", normalize: normalizeAnthropicModel, identity: row => row.id });
      catalog = { rows, scope: "catalog_credential", source: MODELS, observedAt: at, validUntil: at + DAY };
    }
    return { identity: { organizationId, source: "/v1/organizations/me", observedAt: at, validUntil: at + DAY },
      usage, cost, limits, catalog };
  };
}
