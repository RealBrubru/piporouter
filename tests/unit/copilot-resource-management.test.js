import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCopilotBillingClient } from "@/lib/copilot/billingClient.js";
import { copilotBillingSecrets, createCopilotLifecycle } from "@/lib/copilot/resourceLifecycle.js";
import { createNodeSqliteAdapter } from "@/lib/db/adapters/nodeSqliteAdapter.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createSmartRouterAdminApi } from "@/lib/routing/smartRouterAdminApi.js";
import { copilotBillingEnabled } from "@/lib/quota/runtime.js";

const ids = [1, 2, 3].map(n => "10000000-0000-4000-8000-00000000000" + n);
const proofKey = Buffer.alloc(32, 23);
const fixtureToken = "github_pat_" + "fixture".repeat(4);
const target = { accountId: "12345", username: "Fixture-User", token: fixtureToken, legacyMonth: "2026-03" };
const scope = "personal-12345";
const at = Date.UTC(2026, 11, 10);
let folder, db, clock;
const now = () => clock;
const report = (month, usageItems, extra) => ({
  user: "fixture-user", timePeriod: { year: 2026, month }, usageItems, ...extra,
});
const usage = (overrides = {}) => ({
  product: "Copilot AI Credits", sku: "AI Credit", model: "Fixture Large", unitType: "ai-credits",
  pricePerUnit: 0.01, grossQuantity: "12.125", discountQuantity: 12, netQuantity: "0.125",
  grossAmount: "0.12125000000000000005", discountAmount: "0.12", netAmount: "0.00125000000000000005",
  tokenInput: 123, tokenOutput: 10, tokenCacheRead: 0, ...overrides,
});
const legacy = () => usage({ product: "Copilot", sku: "Copilot Premium Request", unitType: "requests",
  grossQuantity: 10, discountQuantity: 10, netQuantity: 0, grossAmount: 0.4, discountAmount: 0.4, netAmount: 0,
  tokenInput: undefined, tokenOutput: undefined, tokenCacheRead: undefined });

function fixture({ profile, credits, premium } = {}) {
  return vi.fn(async (url, init) => {
    const address = new URL(url);
    expect(address.origin).toBe("https://api.github.com");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(init.headers.authorization).toBe("Bearer " + fixtureToken);
    expect(init.headers["x-github-api-version"]).toBe("2026-03-10");
    if (address.pathname === "/user") return profile ?? Response.json({ id: 12345, login: "Fixture-User", type: "User" });
    const month = Number(address.searchParams.get("month"));
    if (address.pathname === "/users/fixture-user/settings/billing/ai_credit/usage") {
      expect(address.searchParams.get("product")).toBe("Copilot");
      return credits ? credits(month) : Response.json(report(month, [usage()]));
    }
    if (address.pathname === "/users/fixture-user/settings/billing/premium_request/usage") {
      expect(address.searchParams.get("product")).toBe("Copilot");
      return premium ? premium(month) : Response.json(report(month, [legacy()]));
    }
    throw Error("Unexpected synthetic endpoint");
  });
}
const declaration = (update = {}) => ({
  accountId: target.accountId, username: target.username, billingScope: "personal", billingEntityId: null,
  credentialRef: "ref:fixture-private", connectionIds: ids.slice(0, 2), legacyMonth: target.legacyMonth,
  plan: "pro", baseCredits: "1000", flexCredits: "500", subscriptionUsd: "10", additionalSpend: null,
  remainingCredits: null, ...update,
});
const service = options => createCopilotLifecycle(db, { proofKey, now, resolveCredential: async () => fixtureToken,
  client: createCopilotBillingClient({ fetcher: fixture(), now }), ...options });

beforeEach(async () => {
  clock = at;
  folder = mkdtempSync(join(tmpdir(), "copilot-billing-"));
  db = await createNodeSqliteAdapter(join(folder, "test.sqlite"), { manageSignals: false });
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  for (const [index, id] of ids.entries()) {
    db.run("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES (?,?,'oauth',1,?,?,?)",
      [id, index === 2 ? "openai" : "github", '{"accessToken":"fixture-unrelated-execution-token"}', "2026", "2026"]);
  }
});
afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

it("verifies the token owner and preserves decimal lexemes, discounts, tokens and legacy units independently", async () => {
  const fetcher = fixture({ credits: month => new Response(JSON.stringify(report(month, [usage()]))
    .replace('"0.12125000000000000005"', "0.12125000000000000005")
    .replace('"0.00125000000000000005"', "0.00125000000000000005"), { headers: { "content-type": "application/json" } }) });
  const result = await createCopilotBillingClient({ fetcher, now })(target);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(result.identity.source).toBe("/user");
  expect(result.credits).toMatchObject({ month: "2026-12", unit: "ai-credits", rows: [{
    grossAmount: "0.12125000000000000005", discountAmount: "0.12", netAmount: "0.00125000000000000005",
    grossQuantity: "12.125", discountQuantity: "12", netQuantity: "0.125",
    tokens: { tokenInput: "123", tokenOutput: "10", tokenCacheRead: "0", tokenCacheWrite: null },
  }] });
  expect(result.premiumRequests).toMatchObject({ month: "2026-03", unit: "requests",
    rows: [{ netAmount: "0", tokens: { tokenInput: null } }] });
});

it("collects two prior months in addition to current reports and reuses a selected legacy month", async () => {
  const fetcher = fixture();
  const client = createCopilotBillingClient({ fetcher, now });
  const result = await client({ ...target, legacyMonth: "2026-11", includeHistory: true });
  expect(fetcher).toHaveBeenCalledTimes(6);
  expect(result.credits.month).toBe("2026-12");
  expect(result.history.credits.map(x => x.month)).toEqual(["2026-11", "2026-10"]);
  expect(result.history.premiumRequests.map(x => x.month)).toEqual(["2026-11", "2026-10"]);
  expect(result.history.premiumRequests[0]).toEqual(result.premiumRequests);
});

it("retains archived report evidence on one failed historical read", async () => {
  const lifecycle = service();
  lifecycle.declare(declaration(), null);
  await lifecycle.collect(scope, { manual: true });
  const partial = service({ client: createCopilotBillingClient({ now, fetcher: fixture({
    credits: month => month === 11 ? Response.json({}, { status: 503 }) : Response.json(report(month, [usage()])),
  }) }) });
  clock += 60_000;
  expect(await partial.collect(scope, { manual: true })).toEqual({ state: "partial_response" });
  const billing = partial.status(scope).economics.consumption.billable;
  expect(billing.credits.state).toBe("observed");
  expect(billing.historical.credits[0]).toMatchObject({ state: "observed", month: "2026-11",
    availability: "unavailable", code: "http_error", observedAt: at });
  expect(billing.historical.credits[1]).toMatchObject({ state: "observed", month: "2026-10", observedAt: clock });
});

it("accepts the live Copilot product and AI Credits SKU without dropping explicit reported zeroes", async () => {
  const fetcher = fixture({ credits: month => Response.json(report(month, [
    usage({ product: "Copilot", sku: "Copilot AI Credits", tokenInput: 0, netAmount: 0 }),
  ])) });
  const result = await createCopilotBillingClient({ fetcher, now })(target);
  expect(result.credits.rows[0]).toMatchObject({
    product: "Copilot", sku: "Copilot AI Credits", netAmount: "0", tokens: { tokenInput: "0" },
  });
});

it("keeps empty reports and unavailable reports distinct from a reported zero", async () => {
  const fetcher = fixture({ credits: month => Response.json(report(month, [])), premium: () => Response.json({}, { status: 404 }) });
  const result = await createCopilotBillingClient({ fetcher, now })(target);
  expect(result.credits).toMatchObject({ state: "empty", rows: [] });
  expect(result.premiumRequests).toMatchObject({ state: "unavailable" });
  expect(result.premiumRequests.rows).toBeUndefined();
});

it("rejects mismatched and non-user credentials before billing reads", async () => {
  for (const type of ["User", "Organization"]) {
    const fetcher = fixture({ profile: Response.json({ id: type === "User" ? 555 : 12345, login: "Fixture-User", type }) });
    await expect(createCopilotBillingClient({ fetcher, now })(target)).rejects.toMatchObject({ code: "authorization" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
});

it.each([
  [month => Response.json(report(month, [usage()], { partial: true })), "partial_response"],
  [month => Response.json(report(month - 1, [usage()])), "partial_response"],
  [month => Response.json(report(month, [usage()]), { headers: { link: '<https://api.github.com/example>; rel="next"' } }), "partial_response"],
  [month => Response.json(report(month, [usage({ netAmount: null })])), "partial_response"],
  [() => Response.json({}, { status: 503 }), "http_error"],
  [() => Response.json({}, { status: 403 }), "authorization"],
  [() => Response.json({}, { status: 403, headers: { "retry-after": "600" } }), "rate_limited"],
  [() => Response.json({}, { status: 429, headers: { "retry-after": "600" } }), "rate_limited"],
])("rejects incomplete or failed collection (%#) with a safe category", async (credits, code) => {
  await expect(createCopilotBillingClient({ fetcher: fixture({ credits }), now })(target))
    .rejects.toMatchObject({ code, ...(code === "rate_limited" && { retryAfterMs: 600000 }) });
});

it("shares one report for multiple connections and keeps organization coverage distinct", async () => {
  const lifecycle = service();
  expect(lifecycle.declare(declaration(), null)).toBe(scope);
  expect(lifecycle.declare(declaration(), null)).toBe(false);
  expect(lifecycle.declare(declaration({ accountId: "900", connectionIds: [ids[1]] }), null)).toBeNull();
  expect(lifecycle.declare(declaration({ accountId: "901", connectionIds: [ids[2]] }), null)).toBeNull();
  const corporate = { billingScope: "organization", billingEntityId: "444", credentialRef: null, legacyMonth: null,
    plan: "business", connectionIds: [] };
  expect(lifecycle.declare(declaration(corporate), null)).toBe("organization-444");
  expect(await lifecycle.collect("organization-444", { manual: true })).toEqual({ state: "unavailable" });
  expect(lifecycle.status("organization-444")).toMatchObject({ collector: null, economics: {
    access: { kind: "organization_license", billingScope: "organization", source: "administrator_declaration" },
    consumption: { quota: { renewal: null, verifiedRemaining: null } }, dispatch: "not_authorized",
  } });
  expect(lifecycle.list().filter(x => x.billingScope === "personal")).toEqual([expect.objectContaining({ connectionIds: ids.slice(0, 2) })]);
  expect(lifecycle.due(at)).toBeNull();
  expect(await lifecycle.collect(scope, { manual: true })).toEqual({ state: "succeeded" });
  const result = lifecycle.status(scope);
  expect(result).toMatchObject({ collector: { enabled: false }, dispatch: "not_authorized", economics: {
    accountIdentity: { status: "verified" }, exposure: { status: "unknown" },
    valuation: { reported: { status: "unknown" }, subscription: { amount: "10" } },
    consumption: { quota: { renewal: { at: Date.UTC(2027, 0, 1), timeZone: "UTC" }, verifiedRemaining: null } },
  } });
  expect(JSON.stringify(result)).not.toMatch(/fixture-private|fixture-unrelated-execution|github_pat_/);
  expect(db.get("SELECT count(*) AS n FROM budgetCommitments").n).toBe(0);
});

it("records declared exhaustion, plan and price changes, then ages evidence without making it an authorization", async () => {
  const lifecycle = service();
  lifecycle.declare(declaration(), null);
  await lifecycle.collect(scope, { manual: true });
  const revision = lifecycle.status(scope).declaration.revision;
  clock += 60000;
  expect(lifecycle.declare(declaration({ plan: "pro_plus", baseCredits: "3900", flexCredits: "3100", additionalSpend: true,
    remainingCredits: { amount: "0", month: "2026-12", validUntil: clock + 60000 } }), revision)).toBe(scope);
  const revised = service({ client: createCopilotBillingClient({ now, fetcher: fixture({
    credits: month => Response.json(report(month, [usage({ pricePerUnit: 0.02 })])),
  }) }) });
  expect(await revised.collect(scope, { manual: true })).toEqual({ state: "succeeded" });
  const { collector, economics } = revised.status(scope);
  expect(collector.history[0].changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "declaration_changed", field: "plan", before: "pro", after: "pro_plus" }),
    expect.objectContaining({ kind: "report_rates_changed", report: "credits" }),
    expect.objectContaining({ kind: "usage_evidence_changed", report: "credits", rowCount: 1 }),
  ]));
  expect(economics.consumption.quota.remaining).toMatchObject({ status: "exhausted", amount: "0" });
  expect(economics.exposure.status).toBe("possible");
  expect(economics.dispatch).toBe("not_authorized");
  clock += 86_400_000;
  expect(revised.status(scope).economics).toMatchObject({ accountIdentity: { status: "unknown" }, consumption: {
    quota: { remaining: { status: "unknown" } }, billable: { credits: { freshness: "expired" } },
  } });
});

it("persists Collector configuration, prevents concurrent runs and backs off without overwriting prior evidence", async () => {
  const lifecycle = service();
  lifecycle.declare(declaration(), null);
  expect(lifecycle.configure(scope, true, 20)).toEqual({ enabled: true, intervalMinutes: 20 });
  expect(service().due(at)).toBe(scope);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const slow = service({ client: async input => { await pending; return createCopilotBillingClient({ fetcher: fixture(), now })(input); } });
  const running = slow.collect(scope);
  expect(await lifecycle.collect(scope, { manual: true })).toEqual({ state: "busy" });
  release();
  expect(await running).toEqual({ state: "succeeded" });
  clock += 20 * 60_000;
  const limited = service({ client: createCopilotBillingClient({ fetcher: fixture({ credits: () =>
    Response.json({}, { status: 429, headers: { "retry-after": "600" } }) }), now }) });
  expect(await limited.collect(scope, { manual: true })).toEqual({ state: "rate_limited" });
  expect(await service().collect(scope, { manual: true })).toEqual({ state: "backoff" });
  expect(service().status(scope)).toMatchObject({ collector: { nextAt: clock + 600000, lastSuccess: at },
    economics: { consumption: { billable: { credits: { state: "observed", collectionStatus: "rate_limited" } } } } });
});

it("retains prior reports while withdrawing current identity after a permission loss", async () => {
  const lifecycle = service();
  lifecycle.declare(declaration(), null);
  await lifecycle.collect(scope, { manual: true });
  const denied = service({ client: createCopilotBillingClient({ now, fetcher: fixture({
    credits: () => Response.json({}, { status: 403 }),
  }) }) });
  expect(await denied.collect(scope, { manual: true })).toEqual({ state: "authorization" });
  expect(denied.status(scope).economics).toMatchObject({ accountIdentity: { status: "unknown" },
    consumption: { billable: { credits: { state: "observed", collectionStatus: "authorization" } } },
    dispatch: "not_authorized",
  });
});

it("reads an allowlisted private billing credential without accepting broader tokens or readable files", async () => {
  const file = join(folder, "billing");
  const resolve = copilotBillingSecrets({ COPILOT_BILLING_SECRETS_DIR: folder, COPILOT_BILLING_SECRET_REFS: "ref:billing" });
  writeFileSync(file, fixtureToken, { mode: 0o600 });
  expect(await resolve("ref:billing")).toBe(fixtureToken);
  await expect(resolve("ref:other")).rejects.toMatchObject({ code: "configuration" });
  chmodSync(file, 0o644);
  await expect(resolve("ref:billing")).rejects.toMatchObject({ code: "configuration" });
  chmodSync(file, 0o600);
  writeFileSync(file, "ghp_fixture_old_token");
  await expect(resolve("ref:billing")).rejects.toMatchObject({ code: "configuration" });
});

it("restricts administrative actions and keeps runtime collection disabled by default", async () => {
  expect(copilotBillingEnabled({})).toBe(false);
  expect(copilotBillingEnabled({ COPILOT_BILLING_ENABLED: "true", NEXT_PHASE: "phase-production-build" })).toBe(false);
  const lifecycle = service();
  lifecycle.declare(declaration(), null);
  const refresh = vi.fn(async () => ({ state: "succeeded" }));
  const makeRequest = (origin = "http://localhost") => new Request("http://localhost/api/smart-router", { method: "POST",
    headers: { origin, "content-type": "application/json", "x-smart-router-admin": "1" },
    body: JSON.stringify({ action: "refresh_copilot_billing", id: scope }) });
  const create = session => createSmartRouterAdminApi({ read: async () => db, now, verificationKey: () => proofKey,
    resolveSession: async () => session, refreshCopilot: refresh });
  expect((await create(null)(makeRequest())).status).toBe(401);
  expect((await create({ authenticated: true, oidc: true })(makeRequest())).status).toBe(403);
  const admin = create({ authenticated: true });
  expect((await admin(makeRequest("http://other"))).status).toBe(403);
  const get = id => new Request("http://localhost/api/smart-router?copilotAccount=" + id);
  expect((await create(null)(get(scope))).status).toBe(401);
  expect((await admin(get("wrong"))).status).toBe(400);
  const read = await admin(get(scope));
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({ resource: { id: scope }, dispatch: "not_authorized" });
  expect(refresh).not.toHaveBeenCalled();
  const result = await admin(makeRequest());
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ dispatch: "not_authorized", refresh: { state: "succeeded" } });
  expect(refresh).toHaveBeenCalledExactlyOnceWith(scope);
});
