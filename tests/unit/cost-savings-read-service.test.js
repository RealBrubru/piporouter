import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import { createQuotaRepository } from "../../src/lib/db/repos/quotaRepo.js";
import { createAttemptRegistryRepository } from "../../src/lib/db/repos/attemptRegistryRepo.js";
import { MIGRATIONS } from "../../src/lib/db/migrations/index.js";
import { createCostSavingsReadService } from "../../src/lib/cost/costSavingsReadService.js";
import { createCostSavingsAdminApi } from "../../src/lib/cost/costSavingsAdminApi.js";
import { COST_DAY_MS } from "../../src/lib/cost/costSavings.js";

const dayStart = Date.UTC(2026, 0, 2);
const end = dayStart + COST_DAY_MS;
const model = "gpt-4o-mini";
const organizationId = "fixture-cost-org";
const connectionId = "fixture-cost-connection";
const modelUsage = { quality: "measured", source: "provider", completeness: "complete",
  inputTokens: "100", outputTokens: "20", cachedInputTokens: "40", reasoningTokens: "5" };
const query = { organizationId, dayStart };
let db, directory, clock, quotas, registry, service;
const now = () => clock;

beforeEach(async () => {
  clock = dayStart + 10;
  directory = mkdtempSync(join(tmpdir(), "cost-day-"));
  db = await createNodeSqliteAdapter(join(directory, "fixture.sqlite"), { manageSignals: false });
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  quotas = createQuotaRepository(db, { now });
  registry = createAttemptRegistryRepository(db, { now });
  service = createCostSavingsReadService(db, { now });
  quotas.putOrganization({ id: organizationId, provider: "openai", externalId: "fixture-org-private", credentialRef: "ref:fixture-private",
    enabled: true, config: { oidcReaders: [{ issuer: "https://fixture.invalid", subject: "fixture-reader" }], groups: [{ id: "fixture-group", limit: 1000, models: [model] }] } });
  db.run(`INSERT INTO providerConnections(id, provider, authType, data, createdAt, updatedAt)
    VALUES (?, 'openai', 'apikey', ?, 'fixture', 'fixture')`, [connectionId, JSON.stringify({ apiKey: "fixture-inference-private" })]);
  quotas.bindConnection({ organizationId, connectionId, apiKeyId: "fixture-admin-private", validFrom: dayStart });
});
afterEach(() => { db.close(); rmSync(directory, { recursive: true, force: true }); vi.restoreAllMocks(); });

function attempt(instrumentationVersion = "openai-direct-v3", usage = modelUsage, binding = "configured", sentModel = model, returnedModel) {
  const epochId = randomUUID(), attemptId = randomUUID();
  registry.openEpoch({ id: epochId, instanceId: randomUUID(), instrumentationVersion, route: "chat_completions",
    operation: "chat", transport: "http", barrierCertified: false, openedAt: clock });
  let version = registry.prepare({ request: { id: randomUUID(), route: "chat_completions", requestedModel: "openai/" + sentModel, receivedAt: clock },
    attempt: { id: attemptId, epochId, provider: "openai", connectionId, purpose: "primary" },
    eventId: randomUUID(), occurredAt: clock, knownAt: clock }).version;
  const event = () => ({ attemptId, expectedVersion: version, eventId: randomUUID(), occurredAt: clock, knownAt: clock });
  version = registry.markDispatchPossible({ ...event(), sentModel, binding: { status: binding, organizationId, validFrom: dayStart } }).version;
  version = registry.acknowledge({ ...event(), source: "transport", httpStatus: 200, providerAccepted: "unknown" }).version;
  if (returnedModel) version = registry.observeReturnedModel({ ...event(), returnedModel }).version;
  if (usage) version = registry.recordUsage({ ...event(), usage }).version;
  registry.finish({ ...event(), state: "closed", outcome: "completed" });
  clock++;
  return attemptId;
}

function collect(source, { rows = [], dataAsOf = null, omitted = false, endOfQuery = end } = {}) {
  return quotas.collect(organizationId, { source, start: dayStart / 1000, end: endOfQuery / 1000 }, {
    collect: async resolved => ({ query: resolved, startedAt: clock, collectedAt: clock, dataAsOf,
      buckets: omitted ? [] : [{ start: dayStart / 1000, end: end / 1000, rows }] }),
  });
}
const cost = value => ({ line_item: "fixture-line", amount: { currency: "usd", value } });
const usageRow = (id, value, tier) => ({ model, input_tokens: value, output_tokens: 20, num_model_requests: 1,
  project_id: "fixture-project-private", api_key_id: id, service_tier: tier, incentive: tier === "incentivized-tier" ? "incentivized" : "unknown" });

it("reads one closed UTC scope without mutation, keeps external aggregate use separate and excludes simulated and legacy duplicates", async () => {
  const attemptId = attempt();
  attempt("budget-simulated-json-v1");
  attempt("quota-only-json-v1");
  attempt("quota-guard-native-v1");
  attempt("openai-direct-v3", { quality: "measured", source: "provider", completeness: "partial", inputTokens: "2" });
  attempt("openai-direct-v3", null);
  const legacyId = Number(db.run(`INSERT INTO usageHistory(timestamp,provider,model,connectionId,apiKey,tokens)
    VALUES(?, 'openai', ?, ?, 'fixture-local-private', ?)`,
  [new Date(clock).toISOString(), model, connectionId, JSON.stringify({ prompt_tokens: 100, completion_tokens: 20 })]).lastInsertRowid);
  registry.linkUsageHistory({ attemptId, usageHistoryId: legacyId, evidenceId: randomUUID() });
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
  clock = end + 1000;
  await collect("usage", { rows: [usageRow("fixture-admin-private", 100, "incentivized-tier"),
    usageRow("fixture-other-private", 400, "default")] });
  await collect("costs", { rows: [cost("0")] });
  db.exec("PRAGMA query_only=ON");
  const changes = db.get("SELECT total_changes() AS count").count;
  const result = service.read(query);
  expect(result).toMatchObject({
    tokens: { measured: "120", partialKnown: "2", estimatedKnown: null },
    counts: { measured: 1, partial: 1, unknown: 1 },
    local: { linkedLegacyRows: 1, legacyUsage: "excluded_unproven_overlap" },
    referenceCost: { amountNanoUsd: "25500", tariffs: [{ basis: "current_reference", revision: expect.stringMatching(/^[a-f0-9]{64}$/) }] },
    calculatedCost: { amountNanoUsd: null }, estimatedSavings: { amountNanoUsd: null },
    reportedCharges: { amountNanoUsd: "0", coverage: "partial", reasons: ["provider_completeness_unproven"] },
    providerUsage: { totals: { inputTokens: "500", outputTokens: "40", incentivizedTokens: "120" }, origins: "unknown" },
    coverage: { externalUsage: "unknown", attribution: "unknown" },
  });
  expect(db.get("SELECT total_changes() AS count").count).toBe(changes);
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toMatch(/fixture-(?:admin|other|project|inference|local|org)-private/);
});

it("selects the latest applicable bucket, preserves lower revisions and distinguishes an omitted or empty bucket from explicit zero", async () => {
  clock = end + 1000;
  await collect("costs", { rows: [cost("0.000100")], dataAsOf: end });
  expect(service.read(query).reportedCharges).toMatchObject({ amountNanoUsd: "100000", coverage: "complete" });
  clock++;
  await collect("costs", { rows: [cost("1e-8")], dataAsOf: end });
  expect(service.read(query).reportedCharges).toMatchObject({ amountNanoUsd: "10", known: 1 });
  clock++;
  await collect("costs", { omitted: true });
  expect(service.read(query).reportedCharges).toMatchObject({ amountNanoUsd: "10", coverage: "partial",
    reasons: expect.arrayContaining(["collector_returned_no_data"]) });
  clock = end + COST_DAY_MS + 1000;
  await quotas.collect(organizationId, { source: "costs", start: dayStart / 1000, end: (end + COST_DAY_MS) / 1000 }, {
    collect: async resolved => ({ query: resolved, startedAt: clock, collectedAt: clock,
      buckets: [{ start: end / 1000, end: (end + COST_DAY_MS) / 1000, rows: [cost("0")] }] }),
  });
  expect(service.read(query).reportedCharges).toMatchObject({ amountNanoUsd: null, reasons: expect.arrayContaining(["bucket_omitted"]) });
  clock++;
  await collect("costs", { rows: [], dataAsOf: end });
  expect(service.read(query).reportedCharges).toMatchObject({ amountNanoUsd: null, reasons: ["empty_cost_bucket"] });
});

it("retains a known partial cost subtotal and never infers completeness from a closed UTC day", async () => {
  clock = end + 30_000;
  await collect("costs", { rows: [cost("0"), cost("1e-10")], endOfQuery: end - 60_000 });
  const result = service.read(query);
  expect(result.providerCosts).toMatchObject({ temporalCoverage: "partial", completeness: "unknown", dataAsOf: null });
  expect(result.reportedCharges).toMatchObject({ amountNanoUsd: "0", known: 1, coverage: "partial",
    reasons: expect.arrayContaining(["unsupported_reported_precision", "provider_completeness_unproven"]) });
  expect(result.subscriptionCosts.amountNanoUsd).toBeNull();
});

it("rejects live days, unsupported currency and leaked organization scope and excludes later attempts", () => {
  expect(() => service.read(query)).toThrow("closed UTC");
  clock = end + 10;
  expect(() => service.read({ ...query, currency: "EUR" })).toThrow("Invalid cost");
  expect(service.read({ ...query, organizationId: "fixture-other" })).toEqual({ status: "unavailable", reason: "unsupported_organization" });
  attempt();
  expect(service.read(query).tokens.measured).toBeNull();
});

it("prices exact OpenAI standard entries and leaves foreign, generic and free aliases unpriced", () => {
  for (const name of [model, "claude-opus-4-6", "gpt-4o-mini-unknown-build", "openai/gpt-4o-mini", "gpt-4o-mini:free"]) {
    attempt("openai-direct-v3", modelUsage, "configured", name);
  }
  clock = end + 1000;
  const view = service.read(query);
  expect(view.referenceCost).toMatchObject({ amountNanoUsd: "25500", priced: 1, records: 5, coverage: "partial" });
  expect(view.referenceCost.tariffs.map(row => row.model)).toEqual([model]);
  expect(view.coverage.consumption).toBe("partial");
});

it("prices a reviewed returned snapshot at its current reference rate without inferring a charge", () => {
  const nano = "gpt-5.4-nano";
  attempt("openai-direct-v3", { ...modelUsage, inputTokens: "12", outputTokens: "4", cachedInputTokens: "0", reasoningTokens: "0" },
    "configured", nano, "gpt-5.4-nano-2026-03-17");
  clock = end + 1000;
  const view = service.read(query);
  expect(view.referenceCost).toMatchObject({ amountNanoUsd: "7400", coverage: "complete",
    tariffs: [{ model: nano, basis: "current_reference", priceKind: "standard", verifiedOn: "2026-12-17" }] });
  expect(view.coverage.consumption).toBe("partial");
  expect(view.reportedCharges.amountNanoUsd).toBeNull();
  expect(view.estimatedSavings.amountNanoUsd).toBeNull();
});

it("restricts the HTTP view to authorized OpenAI organizations and closed UTC dates, with no SQLite changes", async () => {
  attempt();
  clock = end + 1000;
  await collect("costs", { rows: [cost("0")] });
  quotas.putOrganization({ id: "fixture-no-access", provider: "openai", externalId: "fixture-unlisted-private",
    credentialRef: "ref:fixture-unlisted-private", enabled: true, config: { groups: [] } });
  const handler = createCostSavingsAdminApi({ openDb: () => db, now, resolveSession: token => ({
    admin: { authenticated: true },
    delegated: { authenticated: true, oidc: true, oidcIssuer: "https://fixture.invalid", oidcSub: "fixture-reader" },
    saml: { authenticated: true, saml: true },
  })[token] });
  function request(path = "", token = "admin", method = "GET") {
    const req = new Request("http://fixture.invalid/api/cost-savings" + path,
      { method, headers: { authorization: "Bearer fixture-provider-private" } });
    req.cookies = { get: () => token == null ? undefined : { value: token } };
    return handler(req);
  }
  const detail = "?organizationId=" + organizationId + "&day=2026-01-02";
  db.exec("PRAGMA query_only=ON");
  const changes = db.get("SELECT total_changes() AS count").count;
  expect((await request("", null)).status).toBe(401);
  expect((await request(detail, "saml")).status).toBe(401);
  expect((await request(detail, "admin", "POST")).status).toBe(405);
  expect((await request("?organizationId=fixture-no-access&day=2026-01-02", "delegated")).status).toBe(404);
  expect((await request("?organizationId=fixture-absent&day=2026-01-02", "admin")).status).toBe(404);
  expect((await request(detail + "&day=2026-01-02")).status).toBe(400);
  expect((await request(detail.replace("2026-01-02", "2026-02-30"))).status).toBe(400);
  expect(await (await request(detail.replace("2026-01-02", "2026-01-03"))).json()).toEqual({ error: "closed_utc_day_required" });
  const index = await request("", "delegated");
  expect(index.headers.get("cache-control")).toBe("private, no-store");
  expect(await index.json()).toEqual({ organizations: [{ id: organizationId }], latestDay: "2026-01-02" });
  const result = await request(detail, "delegated");
  expect(result.status).toBe(200);
  const serialized = await result.text();
  expect(serialized).not.toMatch(/fixture-(?:inference|org|admin|provider)-private|credentialRef|externalId|apiKeyId/);
  expect(JSON.parse(serialized)).toMatchObject({ referenceCost: { coverage: "complete", amountNanoUsd: "25500" },
    coverage: { consumption: "partial", referencePrices: "complete" },
    reportedCharges: { amountNanoUsd: "0", explicitZero: true }, estimatedSavings: { amountNanoUsd: null } });
  expect(db.get("SELECT total_changes() AS count").count).toBe(changes);
});
