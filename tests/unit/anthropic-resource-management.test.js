import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAnthropicAnalyticsClient } from "@/lib/anthropic/analyticsClient.js";
import { createAnthropicLifecycle } from "@/lib/anthropic/resourceLifecycle.js";
import { anthropicReferencePrice } from "@/lib/modelCatalog/anthropicCatalog.js";
import { createNodeSqliteAdapter } from "@/lib/db/adapters/nodeSqliteAdapter.js";
import initial from "@/lib/db/migrations/001-initial.js";
import { createSmartRouterAdminApi } from "@/lib/routing/smartRouterAdminApi.js";
import { anthropicAnalyticsEnabled } from "@/lib/quota/runtime.js";

const DAY = 86_400_000;
const start = Date.UTC(2026, 11, 28, 12);
const org = "00000000-0000-4000-8000-000000000001";
const workspace = "wrkspc_fixture";
const id = "console-" + org;
const model = "claude-sonnet-5-6";
const adminKey = "sk-ant-admin" + "_fixture_only_012345";
const catalogKey = "sk-ant-api" + "_fixture_only_012345";
const key = Buffer.alloc(32);
const consoleResource = {
  kind: "console", organizationId: org, workspaceIds: [workspace], connectionIds: ["00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"],
  adminRef: "ref:fixture-admin", catalogRef: "ref:fixture-catalog",
  terms: { billingMode: "prepaid", autoReload: false, credits: {
    included: { grantedNanoUsd: "10000000", remainingNanoUsd: "0", validUntil: start + DAY,
      expiresAt: start + 1000, renewsAt: start + DAY },
  } },
};
const subscription = {
  kind: "subscription", subscriptionScope: "personal", accountId: "fixture-subscriber", connectionIds: [],
  terms: { plan: "max", linkedOrganizationId: org, windows: [{ product: "claude_code", period: "rolling_5h",
    unit: "percent", remaining: "20", limit: "100", renewsAt: start + 1000, validUntil: start + DAY }] },
};

function provider({ failure, clock = () => start } = {}) {
  return vi.fn(async (url, options) => {
    expect(url.origin).toBe("https://api.anthropic.com");
    expect(options.method).toBe("GET");
    expect(options.redirect).toBe("error");
    expect(options.headers["anthropic-version"]).toBe("2026-10-21");
    expect(url.href).not.toContain("fixture_only");
    const path = url.pathname;
    const credential = options.headers["x-api-key"];
    const refused = failure?.(path);
    if (refused) return refused;
    if (path === "/v1/organizations/me") return Response.json({ id: org, type: "organization", name: "Ignored" });
    if (path === "/v1/models") {
      expect(credential).toBe(catalogKey);
      return Response.json({ data: [{ type: "model", id: model, max_input_tokens: 1_000_000, max_tokens: 128_000,
        lifecycle: "active", retires_at: "2027-12-21T00:00:00Z", capabilities: { image_input: { supported: true } } }],
      first_id: model, last_id: model, has_more: false });
    }
    expect(credential).toBe(adminKey);
    if (path.endsWith("/rate_limits")) {
      const ws = path.includes(workspace);
      if (ws) expect(url.searchParams.get("include_inherited")).toBe("true");
      const row = { group: { type: "model" }, models: [model], limits: [{
        type: "requests_per_minute", value: ws ? 0 : 100,
        ...(ws && { org_limit: 100, source: { type: "workspace" } }),
      }], ...(ws ? { rate_limit_id: "rlt_fixture" } : { id: "rlt_fixture" }) };
      if (!ws && !url.searchParams.has("page")) return Response.json({ data: [row], next_page: "page_rl_second" });
      return Response.json({ data: ws ? [row] : [{ ...row, id: "rlt_second", group: { type: "batch" }, models: null }],
        next_page: null });
    }
    const usage = path.endsWith("/usage");
    expect(usage || path.endsWith("/cost")).toBe(true);
    expect(options.headers["anthropic-beta"]).toBe("analytics-usage-cost-2026-08-24");
    const next = url.searchParams.get("page");
    const row = {
      starting_at: url.searchParams.get("starting_at"), ending_at: url.searchParams.get("ending_at"),
      group: { model: next ? "claude-haiku-5-5" : model, workspace_id: workspace, product: "api" },
      ...(usage ? { usage: { uncached_input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 8,
        cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 1 }, total_tokens: 27, requests: 1 } }
        : { cost: { currency: "USD", amount: next ? "0.000000" : "0.000740", list_amount: "0.000900", requests: null } }),
    };
    if (!usage) Object.assign(row.group, { cost_type: "tokens", token_type: "cache_read_input_tokens" });
    return Response.json({ data: [row], next_page: next ? null : "page_second", has_more: !next,
      data_refreshed_at: new Date(clock()).toISOString() });
  });
}

const target = { organizationId: org, workspaceIds: [workspace], adminKey, catalogKey };

describe("Anthropic provider evidence", () => {
  it("uses separate credentials, scopes and cursors, and preserves cache and pre-credit cost precision", async () => {
    const fetcher = provider();
    const data = await createAnthropicAnalyticsClient({ fetcher, now: () => start })(target);
    expect(fetcher).toHaveBeenCalledTimes(10);
    expect(data.usage.rows).toHaveLength(2);
    expect(data.usage.rows[0].metrics).toMatchObject({ uncachedInput: "12", output: "4", cacheRead: "8", cacheWrite5m: "2", cacheWrite1h: "1" });
    expect(data.cost.rows[0]).toMatchObject({ amountNanoUsd: "7400", listNanoUsd: "9000", discountNanoUsd: "1600" });
    expect(data.cost.rows[1].amountNanoUsd).toBe("0");
    expect(data.limits).toMatchObject([
      { workspaceId: null, verifiedRemaining: null, rows: [{ limits: [{ value: "100", source: "organization" }] }, { id: "rlt_second" }] },
      { workspaceId: workspace, verifiedRemaining: null, rows: [{ limits: [{ value: "0", source: "workspace", organizationLimit: "100", effectiveConfiguredValue: "0" }] }] },
    ]);
    expect(data.catalog.rows[0]).toMatchObject({ identity: "anthropic/" + model, lifecycle: "active",
      capabilities: { image_input: true, thinking: null }, retiresAt: Date.UTC(2027, 11, 21),
      referencePrice: { kind: "public_reference" } });
    expect(anthropicReferencePrice(model + "-20300101")).toBeNull();
    expect(anthropicReferencePrice("claude-haiku-5-5").bands).toMatchObject([
      { maxPromptTokens: 100000, cacheRead: "0.01", cacheWrite5m: "0.125", cacheWrite1h: "0.20" },
      { maxPromptTokens: null, cacheRead: "0.05" },
    ]);
  });

  it("rejects cross-organization keys before report access and rejects inference keys as admin keys", async () => {
    const fetcher = provider({ failure: path => path.endsWith("/me") ? Response.json({ id: "other", type: "organization" }) : null });
    const load = createAnthropicAnalyticsClient({ fetcher, now: () => start });
    await expect(load(target)).rejects.toMatchObject({ code: "authorization" });
    await expect(load({ ...target, adminKey: catalogKey })).rejects.toMatchObject({ code: "configuration" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects a missing page and partial freshness without assuming cost or usage is zero", async () => {
    const fetcher = provider({ failure: path => path.endsWith("/usage") ?
      Response.json({ data: [], has_more: true, next_page: "page_next", data_refreshed_at: "2026-12-02T00:00:00Z" }) : null });
    await expect(createAnthropicAnalyticsClient({ fetcher, now: () => start })(target)).rejects.toMatchObject({ code: "partial_response" });
    const range = provider({ failure: path => path.endsWith("/usage") ? Response.json({}, { status: 206 }) : null });
    await expect(createAnthropicAnalyticsClient({ fetcher: range, now: () => start })(target)).rejects.toMatchObject({ code: "partial_response" });
    const delayed = provider({ clock: () => start - 4 * DAY });
    await expect(createAnthropicAnalyticsClient({ fetcher: delayed, now: () => start })(target)).rejects.toMatchObject({ code: "partial_response" });
  });
});

describe("Anthropic shared Collector and administrator diagnostics", () => {
  let dir, db, at, failure, fetcher, service;
  beforeEach(async () => {
    at = start;
    failure = undefined;
    dir = await mkdtemp(join(tmpdir(), "anthropic-resource-"));
    db = await createNodeSqliteAdapter(join(dir, "local.sqlite"), { manageSignals: false });
    db.transaction(() => initial.up(db));
    for (const id of consoleResource.connectionIds) db.run(`INSERT INTO providerConnections(id,provider,authType,data,createdAt,updatedAt)
      VALUES (?, 'anthropic', 'apikey', '{}', '2026-01-01', '2026-01-01')`, [id]);
    fetcher = provider({ failure: path => failure?.(path), clock: () => at });
    service = createAnthropicLifecycle(db, { now: () => at, proofKey: key,
      resolveAdmin: async () => adminKey, resolveCatalog: async () => catalogKey,
      client: createAnthropicAnalyticsClient({ fetcher, now: () => at }) });
  });

  afterEach(async () => {
    db?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("separates subscription windows from organization credits shared across connection declarations", () => {
    expect(service.declare(consoleResource, null)).toBe(id);
    expect(service.declare(subscription, null)).toBe("personal-fixture-subscriber");
    expect(service.declare({ ...subscription, accountId: "team-fixture", subscriptionScope: "organization",
      terms: { plan: "team", linkedOrganizationId: org } }, null)).toBe("organization-team-fixture");
    expect(service.list()).toHaveLength(3);
    const consoleStatus = service.status(id);
    expect(consoleStatus.declaration.connectionIds).toHaveLength(2);
    expect(consoleStatus.economics).toMatchObject({ consumption: { credits: {
      included: { status: "declared_exhausted", source: "administrator_declaration", verifiedRemaining: null },
      purchased: { status: "unknown" }, promotional: { status: "unknown" },
    } }, exposure: { status: "unknown" }, dispatch: "not_authorized" });
    const personal = service.status("personal-fixture-subscriber");
    expect(personal.collector).toBeNull();
    expect(personal.economics.consumption).toMatchObject({ quota: { windows: [{ freshness: "current" }] } });
    expect(personal.economics.consumption.credits).toBeUndefined();
    expect(personal.economics.consumption.usageCredits.purchased.status).toBe("unknown");
    at += 1000;
    expect(service.status(id).economics.consumption.credits.included.status).toBe("expired");
    expect(service.status("personal-fixture-subscriber").economics.consumption.quota.windows[0].freshness).toBe("expired");
    expect(service.declare({ ...consoleResource, organizationId: "00000000-0000-4000-8000-000000000002" }, null)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([{ autoReload: true }, { billingMode: "invoiced" }, { autoReload: null }])("handles exposure from %o", terms => {
    service.declare({ ...consoleResource, terms }, null);
    const expected = terms.autoReload || terms.billingMode === "invoiced" ? "possible" : "unknown";
    expect(service.status(id).economics.exposure.status).toBe(expected);
    expect(service.status(id).economics.valuation.reported.status).toBe("unknown");
  });

  it("defaults off, retains evidence on partial collection, and backs off on 429", async () => {
    service.declare(consoleResource, null);
    expect(anthropicAnalyticsEnabled({})).toBe(false);
    expect(service.due(at)).toBeNull();
    await expect(service.collect(id)).resolves.toEqual({ state: "disabled" });
    const collecting = service.collect(id, { manual: true });
    await expect(service.collect(id, { manual: true })).resolves.toEqual({ state: "busy" });
    await expect(collecting).resolves.toEqual({ state: "succeeded" });
    const evidence = service.status(id);
    expect(JSON.stringify(evidence)).not.toMatch(/fixture-admin|fixture-catalog|fixture_only/);
    expect(evidence.economics.valuation.providerCost).toMatchObject({ amount: "7400", discount: "10600", status: "provider_reported_pre_credit" });
    failure = path => path.endsWith("/cost") ? Response.json({ data: [], has_more: false }) : null;
    await expect(service.collect(id, { manual: true })).resolves.toEqual({ state: "partial_response" });
    expect(service.status(id).economics.provider.cost).toEqual(evidence.economics.provider.cost);
    at = service.status(id).collector.nextAt;
    failure = path => path.endsWith("/usage") ? new Response(null, { status: 429, headers: { "retry-after": "601" } }) : null;
    await expect(service.collect(id, { manual: true })).resolves.toEqual({ state: "rate_limited" });
    expect(service.status(id).collector.nextAt).toBeGreaterThanOrEqual(at + 601_000);
    await expect(service.collect(id, { manual: true })).resolves.toEqual({ state: "backoff" });
    at += 3 * DAY;
    expect(service.status(id).economics.provider.cost.freshness).toBe("expired");
    expect(service.status(id).economics.identity.status).toBe("unknown");
  });

  it("fences collection on reference rotation and persists state across a new service", async () => {
    service.declare(consoleResource, null);
    service.configure(id, true, 60);
    await expect(service.collect(id)).resolves.toEqual({ state: "succeeded" });
    const reopened = createAnthropicLifecycle(db, { now: () => at, proofKey: key });
    expect(reopened.status(id).collector.lastSuccess).toBe(at);
    const revision = service.status(id).declaration.revision;
    service.declare({ ...consoleResource, adminRef: "ref:fixture-replacement" }, revision);
    expect(reopened.status(id).collector.credentialChanged).toBe(true);
    expect(reopened.status(id).economics.provider).toBeNull();
    expect(reopened.due(at + DAY)).toBeNull();
  });

  it("keeps local admin and origin restrictions with a diagnostic-only response", async () => {
    service.declare(consoleResource, null);
    const refreshAnthropic = vi.fn(async () => ({ state: "disabled" }));
    const api = auth => createSmartRouterAdminApi({ resolveSession: async () => auth, read: async () => db,
      verificationKey: () => key, refreshAnthropic, now: () => at });
    const get = () => new Request("http://localhost/api/smart-router?anthropicResource=" + id);
    const post = origin => new Request("http://localhost/api/smart-router", { method: "POST",
      headers: { origin, "content-type": "application/json", "x-smart-router-admin": "1" }, body: JSON.stringify({ action: "refresh_anthropic_analytics", id }) });
    const admin = api({ authenticated: true });
    expect((await api(null)(get())).status).toBe(401);
    expect((await api({ authenticated: true, oidc: true })(get())).status).toBe(403);
    expect((await admin(post("http://other"))).status).toBe(403);
    expect(await (await admin(get())).json()).toMatchObject({ resource: { id }, dispatch: "not_authorized" });
    expect(refreshAnthropic).not.toHaveBeenCalled();
    expect(await (await admin(post("http://localhost"))).json()).toMatchObject({ dispatch: "not_authorized", refresh: { state: "disabled" } });
  });
});
