import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGuardAdminApi } from "@/lib/quota/guardAdminApi.js";
import { createQuotaRepository } from "@/lib/db/repos/quotaRepo.js";
import { createBetterSqliteAdapter } from "@/lib/db/adapters/betterSqliteAdapter.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { QUOTA_GUARD_RISK_VERSION } from "@/lib/quota/quotaGuard.js";

const at = Date.UTC(2026, 0, 6, 12);
const origin = "http://fixture.invalid";
const policy = {
  action: "save_policy", expectedRevision: null, source: "local_only", nominalLimit: 25000, safetyMargin: 0.2, localCap: "10000",
  maxCollectionAgeMs: 300000, maxObservationTailMs: 60000, maxReportingLagMs: 0, zeroAdditionalChargesRequired: false,
  estimator: { model: "fixture-luna", inputPaddingPercent: 150, maxBodyBytes: 2048, maxCompletionTokens: 100 },
};
let directory, file, db, quota, api, session, writer;

function request(payload, headers = {}) {
  return new Request(origin + "/api/guard", payload === undefined ? {} : {
    method: "POST", body: JSON.stringify(payload),
    headers: { Origin: origin, "Content-Type": "application/json", "X-Quota-Admin": "1", ...headers },
  });
}

function use(payload, headers, organization = "fixture-org", group = "group") {
  return api(request(payload, headers), organization, group);
}

async function state() {
  const res = await use();
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  return res.json();
}

function addConnection(id, secret = "fixture-credential", organizationId = "fixture-org") {
  db.run(`INSERT INTO providerConnections(id,provider,authType,name,isActive,data,createdAt,updatedAt)
    VALUES (?,'openai','apikey','Synthetic connection',1,?,'fixture','fixture')`, [id, JSON.stringify({ apiKey: secret })]);
  quota.bindConnection({ organizationId, connectionId: id, projectId: "fixture-project", apiKeyId: "admin-id-" + id, validFrom: 0 });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "guard-admin-fixture-"));
  file = join(directory, "data.sqlite");
  db = createBetterSqliteAdapter(file);
  db.exec("PRAGMA synchronous=FULL");
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  quota = createQuotaRepository(db, { now: () => at });
  quota.putOrganization({ id: "fixture-org", provider: "openai", externalId: "external-fixture-id",
    credentialRef: "ref:fixture-admin", config: { groups: [{ id: "group", limit: 20000, models: ["fixture-luna"] }] } });
  addConnection("connection");
  session = { authenticated: true };
  writer = vi.fn(fn => fn(db));
  api = createGuardAdminApi({ now: () => at, resolveSession: async () => session, openRead: async () => db, write: writer });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("Quota Guard administrative policy and consent", () => {
  it("requires the installation administrator and same-origin JSON before opening the writer", async () => {
    session = null;
    expect((await use(policy)).status).toBe(401);
    session = { authenticated: true, oidc: true };
    expect((await use()).status).toBe(403);
    expect((await use(policy)).status).toBe(403);
    session = { authenticated: true };
    expect((await use(policy, { Origin: "https://other.invalid" })).status).toBe(403);
    expect((await use(policy, { "X-Quota-Admin": "0" })).status).toBe(403);
    expect(writer).not.toHaveBeenCalled();
  });

  it("saves one versioned policy and independent consent, reloads from disk, and revokes on edits", async () => {
    expect((await state()).policy).toBeNull();
    expect((await use(policy)).status).toBe(200);
    const configured = await state();
    expect(configured).toMatchObject({ nominalLimit: 25000, safetyMargin: 0.2,
      policy: { state: "saved", source: "local_only", localCap: "10000", estimator: policy.estimator },
      diagnostics: { capacity: null, admission: "not_available_on_dashboard", dispatch: "not_authorized" },
      connections: [{ id: "connection", mode: "observation", credential: "configured" }] });
    expect(JSON.stringify(configured)).not.toMatch(/fixture-credential|fixture-admin|admin-id-|fixture-project|external-fixture-id/);
    const revision = configured.policy.revision;
    const consent = { action: "accept_risk", revision, version: QUOTA_GUARD_RISK_VERSION, accepted: true };
    expect((await use({ ...consent, externalUnknownAccepted: false })).status).toBe(400);
    expect((await use({ ...consent, externalUnknownAccepted: true })).status).toBe(200);
    db.close();
    db = createBetterSqliteAdapter(file);
    db.exec("PRAGMA synchronous=FULL");
    expect((await state()).risk).toMatchObject({ accepted: true, externalUnknownAccepted: true });
    expect((await use({ ...policy, expectedRevision: revision, estimator: { ...policy.estimator, inputPaddingPercent: 170 } })).status).toBe(200);
    const changed = await state();
    expect(changed.risk.accepted).toBe(false);
    expect(changed.policy.revision).not.toBe(revision);
    expect((await use({ ...consent, externalUnknownAccepted: true })).status).toBe(409);
    expect((await use({ ...consent, revision: changed.policy.revision, externalUnknownAccepted: true })).status).toBe(200);
    expect((await use({ action: "revoke_risk", revision: changed.policy.revision })).status).toBe(200);
    expect((await state()).risk.accepted).toBe(false);
  });

  it("rolls back allowance changes on invalid model, plan or cap and rejects evidence injection", async () => {
    expect((await use({ ...policy, estimator: { ...policy.estimator, model: "unclassified" } })).status).toBe(400);
    expect((await state()).nominalLimit).toBe(20000);
    expect((await use({ ...policy, localCap: "25001" })).status).toBe(400);
    expect((await use({ ...policy, receipt: { authorized: true } })).status).toBe(400);
    expect((await use({ ...policy, estimator: { ...policy.estimator, reserve: true } })).status).toBe(400);
    expect((await use({ ...policy, source: "reconciled", localCap: null })).status).toBe(200);
    const configured = await state();
    expect(configured.diagnostics.blockers).toContain("remote_coverage_missing");
  });

  it("uses existing duplicate, modality and binding checks when protecting a connection", async () => {
    const protect = { action: "protect_connection", connectionId: "connection", mode: "quota_guard", acknowledged: true };
    expect((await use(protect)).status).toBe(409);
    expect((await use(policy)).status).toBe(200);
    expect((await use({ ...protect, acknowledged: false })).status).toBe(400);
    expect((await use({ ...protect, connectionId: "not-linked" })).status).toBe(400);
    addConnection("duplicate");
    expect((await use(protect)).status).toBe(409);
    db.run("DELETE FROM providerConnections WHERE id='duplicate'");
    expect((await use(protect)).status).toBe(200);
    expect((await use({ ...protect, mode: "quota_only" })).status).toBe(409);
    expect((await use({ ...protect, mode: "observation" })).status).toBe(400);
    expect((await state()).connections[0].mode).toBe("quota_guard");
    expect(db.all("SELECT * FROM quotaEnforcementDecisions")).toEqual([]);
    expect((await use(undefined, {}, "other")).status).toBe(404);
  });

  it("shows a strictly protected connection as configured without announcing live traffic availability", async () => {
    expect((await use({ action: "protect_connection", connectionId: "connection", mode: "quota_only", acknowledged: true })).status).toBe(200);
    const view = await state();
    expect(view.connections[0].mode).toBe("quota_only");
    expect(view.diagnostics.dispatch).toBe("not_authorized");
    expect((await use(policy)).status).toBe(409);
  });
});
