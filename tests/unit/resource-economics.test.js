import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeSqliteAdapter } from "@/lib/db/adapters/nodeSqliteAdapter.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createQuotaRepository } from "@/lib/db/repos/quotaRepo.js";
import { createQuotaEnforcementRepository } from "@/lib/db/repos/quotaEnforcementRepo.js";
import { recordOpenAiGuardIssuance } from "@/lib/quota/openAiGuardBinding.js";
import { readOpenAiResourceEconomics } from "@/lib/cost/resourceEconomics.js";

const start = Date.UTC(2026, 0, 17);
const collected = start + 60_000;
const at = collected + 10_000;
const model = "gpt-5.4-nano";
const snapshot = "gpt-5.4-nano-2026-03-17";
const org = "fixture-organization";
const project = "fixture-project";
const group = { id: "fixture-token-group", models: [model], limit: 2000 };
let db, quotas, directory;

function saveOrg(groups = [group]) {
  quotas.putOrganization({ id: org, provider: "openai", externalId: "fixture-provider-org",
    enabled: true, credentialRef: "ref:fixture-admin", config: { groups, usageStaleAfterMs: 120_000 } });
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "resource-economics-"));
  db = await createNodeSqliteAdapter(join(directory, "test.sqlite"), { manageSignals: false });
  db.exec("PRAGMA synchronous=FULL");
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  quotas = createQuotaRepository(db, { now: () => collected });
  saveOrg();
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function connection(id, { bind = true, verify = false, expiresAt } = {}) {
  const value = "private-fixture-credential-" + id;
  const timestamp = new Date(start - 2000).toISOString();
  db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
    VALUES (?,'openai','apikey',1,?,?,?)`, [id, JSON.stringify({ apiKey: value }), timestamp, timestamp]);
  if (bind) quotas.bindConnection({ connectionId: id, organizationId: org,
    apiKeyId: "tracking-" + id, projectId: project, validFrom: start - 1000 });
  if (verify) {
    createQuotaEnforcementRepository(db, { now: () => start, mode: "quota_guard" }).protectConnection(id);
    recordOpenAiGuardIssuance(db, { connectionId: id, projectId: project, at: start, apiKey: {
      object: "organization.project.service_account.api_key", id: "tracking-" + id, value,
      created_at: start / 1000 - 2, expires_at: expiresAt,
    } });
  }
}

function usage(id, overrides = {}) {
  return { api_key_id: "tracking-" + id, project_id: project, model: snapshot,
    service_tier: "incentivized-tier", incentive: "incentivized", input_tokens: 12, output_tokens: 4,
    num_model_requests: 1, ...overrides };
}

async function report(source, rows, end = collected) {
  const result = await quotas.collect(org, { source, start: start / 1000, end: end / 1000 }, {
    collect: async query => ({ query, startedAt: collected - 1000, collectedAt: collected,
      buckets: [{ start: start / 1000, end: start / 1000 + 86400, rows }] }),
  });
  expect(result.outcome).toBe("success");
}

const read = (id, overrides = {}) => readOpenAiResourceEconomics(db, {
  connectionId: id, model: "openai/" + model, path: "direct", at, ...overrides,
});

it("distinguishes matched incentive, administrative declarations and zero, without writes or network", async () => {
  connection("confirmed", { verify: true });
  connection("declared");
  connection("zero", { verify: true });
  await report("usage", [usage("confirmed"), usage("declared"), usage("zero", { input_tokens: 0, output_tokens: 0 })]);
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network disabled"));
  const changes = db.get("SELECT total_changes() AS n").n;
  db.exec("PRAGMA query_only=ON");
  const view = read("confirmed");
  expect(view).toMatchObject({
    access: { kind: "api_key", plan: "unknown", status: "configured" },
    consumption: {
      quota: { nominalLimit: "2000", status: "configured", scope: "organization_group" },
      incentives: { amount: "16", status: "observed", source: "collector_usage", scope: "credential_model",
        window: { start, end: collected }, observedAt: collected, validUntil: collected + 120_000 },
      purchasedCredits: { status: "unknown" }, promotionalCredits: { status: "unknown" },
      billable: { status: "unknown" },
    },
    exposure: { status: "unknown" },
    valuation: { reference: { status: "known", currency: "USD", basis: "current_reference",
      revision: expect.any(String) }, estimate: { status: "unknown" }, calculated: { status: "unknown" },
      reported: { status: "unknown" } },
  });
  expect(read("declared").consumption).toMatchObject({ quota: { status: "configured" },
    incentives: { status: "unknown", reason: "credential_scope_unverified" } });
  expect(read("zero").consumption.incentives).toMatchObject({ status: "observed", amount: "0" });
  expect(JSON.stringify(view)).not.toMatch(/private-fixture|tracking-|fixture-project|fixture-organization|fixture-token-group|ref:fixture/);
  expect(db.get("SELECT total_changes() AS n").n).toBe(changes);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps exact request estimates and possible exposure separate from quota and reported charges", async () => {
  connection("a", { verify: true });
  await report("usage", [usage("a"), usage("a", { service_tier: "default", incentive: "other" })]);
  await report("costs", [{ amount: { currency: "usd", value: "0" } }]);
  const view = read("a", { estimatedAmountNanoUsd: "1" });
  expect(view.consumption.incentives).toMatchObject({ status: "observed", amount: "16" });
  expect(view.consumption.billable.status).toBe("unknown");
  expect(view.exposure).toMatchObject({ status: "possible", reason: "other_provider_tier_observed" });
  expect(view.valuation.estimate).toMatchObject({ status: "estimated", amountNanoUsd: "1", currency: "USD" });
  expect(view.valuation.reported).toMatchObject({ status: "unknown", reason: "organization_charge_unattributed",
    source: "collector_costs", scope: "organization" });
  expect(view.valuation.reported).not.toHaveProperty("amountNanoUsd");
  connection("unbound", { bind: false });
  expect(read("unbound", { estimatedAmountNanoUsd: "0" })).toMatchObject({
    exposure: { status: "unknown" }, valuation: { estimate: { status: "estimated", amountNanoUsd: "0" } },
  });
  expect(read("unbound", { estimatedAmountNanoUsd: "1" }).exposure).toMatchObject({
    status: "possible", reason: "positive_request_estimate",
  });
});

it("keeps reviewed identity separate from observed incentive and rejects unknown prices", async () => {
  connection("a", { verify: true });
  await report("usage", [usage("a", { model })]);
  expect(read("a", { model: "openai/" + snapshot })).toMatchObject({
    consumption: { quota: { status: "configured" },
      incentives: { status: "unknown", reason: "matching_incentive_unobserved" } },
    valuation: { reference: { status: "known" } },
  });
  expect(read("a", { model: "openai/gpt-5.4-nano-fictitious" })).toMatchObject({
    consumption: { quota: { status: "unknown", reason: "quota_group_unclassified" }, incentives: { status: "unknown" } },
    valuation: { reference: { status: "unknown" } },
  });
  expect(read("a", { path: "proxy" }).access).toMatchObject({ status: "unknown", reason: "unsupported_economic_context" });
});

it("keeps missing, stale, expired and conflicting evidence from becoming positive", async () => {
  connection("a", { verify: true });
  connection("expires", { verify: true, expiresAt: start / 1000 + 65 });
  expect(read("a").consumption.incentives.reason).toBe("provider_observation_unavailable");
  await report("usage", [usage("a"), usage("expires")]);
  expect(read("a", { at: collected + 120_000 }).consumption.incentives.reason).toBe("provider_observation_stale");
  expect(read("expires").consumption.incentives.reason).toBe("credential_scope_unverified");
  await report("usage", [usage("a"), usage("a", { input_tokens: 100 })]);
  expect(read("a").consumption.incentives.reason).toBe("conflicting_provider_observations");
  saveOrg([group, { ...group, id: "fixture-conflict", models: [snapshot] }]);
  expect(read("a").consumption.quota.reason).toBe("quota_group_conflict");
});

it("does not carry positive usage across a temporal rebind or a credential change", async () => {
  connection("rebound", { verify: true });
  connection("rotated", { verify: true });
  connection("missing", { bind: false });
  await report("usage", [usage("rebound"), usage("rotated")]);
  expect(read("rebound").consumption.incentives.status).toBe("observed");
  expect(read("rotated").consumption.incentives.status).toBe("observed");
  expect(read("missing").consumption.quota.reason).toBe("quota_binding_unavailable");
  quotas.bindConnection({ connectionId: "rebound", organizationId: org, apiKeyId: "tracking-new",
    projectId: project, validFrom: collected });
  expect(read("rebound").consumption.incentives.reason).toBe("credential_scope_unverified");
  db.run("UPDATE providerConnections SET data=?, updatedAt=? WHERE id='rotated'",
    [JSON.stringify({ apiKey: "fixture-new-value" }), new Date(collected).toISOString()]);
  expect(read("rotated").consumption.incentives.reason).toBe("quota_binding_incompatible");
});
