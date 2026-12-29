import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeSqliteAdapter } from "@/lib/db/adapters/nodeSqliteAdapter.js";
import initial from "@/lib/db/migrations/001-initial.js";
import { MUNITO_EVIDENCE_TTL_MS, munitoTier, readMunitoResourceEconomics } from "@/lib/cost/munitoResourceEconomics.js";
import { munitoModel, munitoReferencePrice } from "@/lib/modelCatalog/munitoCatalog.js";
import { createMunitoClient } from "@/lib/munito/client.js";
import { createMunitoLifecycle, validMunitoDeclaration } from "@/lib/munito/resourceLifecycle.js";
import { createSmartRouterAdminApi } from "@/lib/routing/smartRouterAdminApi.js";
import { PROVIDERS } from "open-sse/providers/index.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getPricingForModel } from "open-sse/providers/pricing.js";

const at = Date.UTC(2026, 11, 29, 12, 30, 45);
const flash = "deepseek-ai/deepseek-v4.1-flash-1214";
const paidOnly = "munito/deepseek-v4.1-flash-1017-abliterated";
const connectionId = "00000000-0000-4000-8000-00000000000a";
const inferenceKey = "munitoai_" + "fixture_inference_only";
const adminKey = "munitoai_" + "fixture_admin_read_only";
const proofKey = Buffer.alloc(32, 7);
const declaration = { region: "global", adminRef: "ref:munito-admin", declaredTier: null, validUntil: null };

let server, origin, seen, usageTier, refusal;
beforeAll(async () => {
  server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    seen.push({ method: request.method, path: url.pathname, query: url.searchParams, key: request.headers.authorization });
    const send = (body, status = 200, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(body));
    };
    if (refusal) return send({}, refusal, { "retry-after": "30" });
    if (url.pathname === "/inference/v1/models") return send({ object: "list", data: [{ id: flash }, { id: paidOnly }, { id: "vendor/new-model" }] });
    if (url.pathname === "/admin/v1/organization") return send({ id: "org_fixture", name: "Private Name", status: "active", usage_tier: usageTier, data_region: "eu" });
    if (url.pathname === "/admin/v1/limits") return send({ usage_tier: usageTier, periods: [{ period: "day", spent_usd: 0, limit_usd: null, stopped_until: null }] });
    if (url.pathname === "/admin/v1/usage") return send({ groups: [{ id: flash, total_tokens: 250_000 }] });
    return send({}, 404);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
afterAll(() => new Promise(resolve => server.close(resolve)));
beforeEach(() => { seen = []; usageTier = "free"; refusal = null; });

// The client only knows the official HTTPS origins; this sends them to the loopback fixture.
const fetcher = (url, options) => {
  const target = new URL(url);
  expect(["https://api.munito.ai", "https://api.eu.munito.ai"]).toContain(target.origin);
  return fetch(origin + target.pathname + target.search, options);
};
const client = () => createMunitoClient({ fetcher, now: () => at });
const account = async () => ({ models: await client().models({ apiKey: inferenceKey, region: "global" }),
  account: await client().account({ adminKey }) });
const modelOf = (view, id) => view.models.find(model => model.id === id);

describe("Munito provider and published terms", () => {
  it("uses the OpenAI-compatible transport without inheriting another vendor's parameters or prices", () => {
    expect(PROVIDERS.munito).toMatchObject({ baseUrl: "https://api.munito.ai/inference/v1/chat/completions", format: "openai" });
    expect(getCapabilitiesForModel("munito", flash)).toMatchObject({ thinkingFormat: "openai", contextWindow: 1048576 });
    expect(getPricingForModel("munito", flash)).toMatchObject({ input: 0.23, cached: 0.0045, output: 0.9 });
  });

  it("applies regions, effective dates and announced aliases", () => {
    expect(munitoReferencePrice(flash, "eu", at).tiers.standard).toEqual({ input: "0.30", cachedInput: "0.01", output: "1.20" });
    expect(munitoReferencePrice(flash, "global", Date.UTC(2026, 11, 26))).toBeNull();
    const old = "deepseek-ai/deepseek-v4.1-flash-1017";
    expect(munitoModel(old, at)).toMatchObject({ lifecycle: "deprecated", servedBy: old });
    expect(munitoModel(old, Date.UTC(2027, 0, 5))).toMatchObject({ lifecycle: "alias", servedBy: flash });
    expect(munitoReferencePrice(old, "global", Date.UTC(2027, 0, 18)).tiers.standard.input).toBe("0.27");
    expect(munitoReferencePrice(old, "global", Date.UTC(2027, 0, 19)).tiers.standard.input).toBe("0.23");
    expect(munitoModel("zai-org/glm-5.3-flash", at)).toMatchObject({ lifecycle: "alias", servedBy: flash });
  });
});

describe("Munito read-only client", () => {
  it("reads with GET only, counts usage since 00:00 UTC and drops the organization name", async () => {
    expect(await client().models({ apiKey: inferenceKey, region: "eu" })).toEqual([flash, paidOnly, "vendor/new-model"].sort());
    const data = await client().account({ adminKey });
    expect(JSON.stringify(data)).not.toContain("Private Name");
    expect(data.spend[0]).toMatchObject({ period: "day", spentUsd: "0", limitUsd: null });
    expect(seen.every(request => request.method === "GET")).toBe(true);
    expect(seen.some(request => request.path.includes("chat/completions"))).toBe(false);
    const usage = seen.find(request => request.path === "/admin/v1/usage");
    expect(usage.query.get("start")).toBe("2026-12-29T00:00:00.000Z");
    expect(usage.query.get("end")).toBe("2026-12-29T12:30:00.000Z");
    expect(seen[0].key).toBe("Bearer " + inferenceKey);
    expect(usage.key).toBe("Bearer " + adminKey);
  });

  it("classifies refusals without returning partial evidence", async () => {
    refusal = 429;
    await expect(client().models({ apiKey: inferenceKey, region: "global" })).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 30_000 });
    refusal = 401;
    await expect(client().account({ adminKey })).rejects.toMatchObject({ code: "authorization" });
  });
});

describe("Munito resource economics", () => {
  it("keeps allowance, capacity and charge separate for an observed free organization", async () => {
    const view = readMunitoResourceEconomics(declaration, await account(), at, at);
    expect(view).toMatchObject({ dispatch: "not_authorized", tier: { value: "free", source: "admin_api" },
      charge: { state: "not_expected_while_free" } });
    expect(modelOf(view, flash)).toMatchObject({
      context: { publishedTokens: 1048576, effectiveTokens: 256000 },
      nominalAllowance: { dailyTokens: 1_000_000, resetsAt: Date.UTC(2026, 11, 30), countsCachedInput: true, applies: "yes" },
      knownCapacity: { state: "estimate", usedTokens: 250_000, remainingTokens: 750_000, guaranteed: false },
      availability: "spare_capacity_only", listed: true,
    });
    expect(modelOf(view, paidOnly)).toMatchObject({ paidTierOnly: true,
      nominalAllowance: { dailyTokens: null, reason: "paid_tier_only" }, knownCapacity: { remainingTokens: null } });
    expect(modelOf(view, "vendor/new-model")).toMatchObject({ reviewed: false, charge: { state: "unknown" }, nominalAllowance: null });
  });

  it("never assumes free use from a declaration, an unknown tier or old evidence", async () => {
    const evidence = await account();
    const declared = { ...declaration, adminRef: null, declaredTier: "free", validUntil: at + 1000 };
    const onlyDeclared = readMunitoResourceEconomics(declared, { models: [flash], account: null }, at, at);
    expect(onlyDeclared).toMatchObject({ tier: { value: "free", source: "administrator" }, charge: { state: "unknown" } });
    expect(modelOf(onlyDeclared, flash).knownCapacity.remainingTokens).toBeNull();
    const stale = readMunitoResourceEconomics(declaration, evidence, at, at + MUNITO_EVIDENCE_TTL_MS);
    expect(stale).toMatchObject({ tier: { value: "unknown" }, charge: { state: "unknown" }, providerSpend: null });
    expect(modelOf(stale, flash)).toMatchObject({ listed: null, context: { effectiveTokens: null } });
    const conflict = readMunitoResourceEconomics({ ...declared, declaredTier: "paid" }, evidence, at, at);
    expect(conflict.tier).toMatchObject({ value: "unknown", source: "conflict" });
    usageTier = "tier_2";
    const paid = readMunitoResourceEconomics(declaration, await account(), at, at);
    expect(paid.charge.state).toBe("possible");
    expect(modelOf(paid, flash)).toMatchObject({ nominalAllowance: { applies: "no" }, knownCapacity: { remainingTokens: null } });
    expect(["free", "Tier 4", "starter", "", null].map(munitoTier)).toEqual(["free", "paid", "unknown", "unknown", "unknown"]);
    // The previous UTC day's usage does not carry over after the reset.
    const midnight = Date.UTC(2026, 11, 30);
    usageTier = "free";
    expect(modelOf(readMunitoResourceEconomics(declaration, await account(), midnight - 1000, midnight), flash).knownCapacity)
      .toMatchObject({ remainingTokens: null, reason: "no_usage_for_current_utc_day" });
  });
});

describe("Munito reported usage", () => {
  it("counts regional variants and aliased IDs against the serving model", () => {
    const at = Date.UTC(2026, 11, 29, 12, 30);
    const usage = { dayStart: at - at % 86_400_000, through: at, models: [
      { id: flash, totalTokens: 100 }, { id: flash + "@eu", totalTokens: 20 },
      { id: "zai-org/glm-5.3-flash@eu-provider", totalTokens: 3 }, { id: "google/gemma-4-12b", totalTokens: 7_000 },
    ] };
    const evidence = { models: [flash], account: { organization: { id: "org_fixture", usageTier: "free" }, spend: [], usage } };
    const result = readMunitoResourceEconomics({ region: "global" }, evidence, at, at);
    expect(result.models.find(model => model.id === flash).knownCapacity)
      .toMatchObject({ usedTokens: 123, remainingTokens: 999_877 });
  });
});

describe("Munito shared Collector and administrator API", () => {
  let dir, db, secrets, previousEnv;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "munito-resource-"));
    secrets = join(dir, "secrets");
    await import("node:fs/promises").then(fs => fs.mkdir(secrets, { mode: 0o700 }));
    await writeFile(join(secrets, "munito-admin"), adminKey + "\n", { mode: 0o600 });
    await chmod(secrets, 0o700);
    previousEnv = { ...process.env };
    process.env.MUNITO_ADMIN_SECRETS_DIR = secrets;
    process.env.MUNITO_ADMIN_SECRET_REFS = "ref:munito-admin";
    db = await createNodeSqliteAdapter(join(dir, "local.sqlite"), { manageSignals: false });
    db.transaction(() => initial.up(db));
    db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
      VALUES (?,'munito','apikey',1,?,?,?)`, [connectionId, JSON.stringify({ apiKey: inferenceKey }), "x", "x"]);
  });
  afterEach(async () => {
    process.env = previousEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("stores credential-scoped evidence without keys and fences it after a new declaration", async () => {
    const service = createMunitoLifecycle(db, { proofKey, now: () => at, client: client() });
    expect(service.declare(connectionId, declaration, null)).toBe(true);
    expect(service.declare(connectionId, declaration, null)).toBe(false);
    expect(await service.collect(connectionId, { manual: true })).toEqual({ state: "succeeded" });
    const status = service.status(connectionId);
    expect(status.economics.tier.value).toBe("free");
    expect(status.declaration).toMatchObject({ adminConfigured: true });
    const stored = JSON.stringify([status, db.all("SELECT * FROM kv")]);
    expect(stored).not.toContain(inferenceKey);
    expect(stored).not.toContain(adminKey);
    service.declare(connectionId, { ...declaration, adminRef: null }, status.declaration.revision);
    expect(service.status(connectionId).economics).toMatchObject({ tier: { value: "unknown" }, evidence: { observedAt: null } });
  });

  it("accepts only file references and requires an expiry for a declared tier", () => {
    expect(validMunitoDeclaration({ ...declaration, adminRef: adminKey })).toBe(false);
    expect(validMunitoDeclaration({ ...declaration, adminRef: "ref:" + adminKey })).toBe(false);
    expect(validMunitoDeclaration({ ...declaration, declaredTier: "free" })).toBe(false);
  });

  it("requires a local administrator and same origin for changes", async () => {
    const refreshMunito = vi.fn(async () => ({ state: "succeeded" }));
    const api = session => createSmartRouterAdminApi({ resolveSession: async () => session, read: async () => db,
      verificationKey: () => proofKey, refreshMunito, now: () => at });
    const post = (body, from = "http://localhost") => new Request("http://localhost/api/smart-router", { method: "POST",
      headers: { origin: from, "content-type": "application/json", "x-smart-router-admin": "1" }, body: JSON.stringify(body) });
    const refresh = { action: "refresh_munito_lifecycle", connectionId };
    expect((await api(null)(post(refresh))).status).toBe(401);
    expect((await api({ authenticated: true })(post(refresh, "http://evil.example"))).status).toBe(403);
    const response = await api({ authenticated: true })(post(refresh));
    expect(await response.json()).toMatchObject({ refresh: { state: "succeeded" }, dispatch: "not_authorized" });
    expect((await api({ authenticated: true })(post({ ...refresh, extra: 1 }))).status).toBe(400);
    expect(refreshMunito).toHaveBeenCalledTimes(1);
  });
});
