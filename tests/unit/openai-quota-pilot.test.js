import { createServer } from "node:http";
import { createOpenAiGuardNativePilot } from "@/lib/quota/openAiGuardNativePilot.js";
import { estimateOpenAiGuardSubmission } from "@/lib/quota/openAiGuardEstimate.js";
import { readOpenAiGuardBinding } from "@/lib/quota/openAiGuardBinding.js";
import { guardCoverageKey, GUARD_NATIVE_EPOCH, readGuardCoverageInventory } from "@/lib/quota/quotaGuardCoverage.js";
import { importDb } from "@/lib/db/index.js";
import { assertLegacyQuotaDispatch } from "@/lib/db/repos/quotaCredentialIdentity.js";
import { BaseExecutor } from "open-sse/executors/base.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBetterSqliteAdapter } from "@/lib/db/adapters/betterSqliteAdapter.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { getProviderConnections, getProviderConnectionById, createProviderConnection, updateProviderConnection } from "@/lib/db/repos/connectionsRepo.js";
import { createAttemptRegistryRepository } from "@/lib/db/repos/attemptRegistryRepo.js";
import { createQuotaEnforcementRepository } from "@/lib/db/repos/quotaEnforcementRepo.js";
import { createQuotaRepository } from "@/lib/db/repos/quotaRepo.js";
import { createOpenAiQuotaPilot, openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { QUOTA_GUARD_RISK_VERSION } from "@/lib/quota/quotaGuard.js";

const adapter = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: adapter.get }));

const WINDOW = Date.UTC(2026, 0, 3);
const DAY = 86400000;
const model = "fixture-model";
const canonical = "openai/" + model;
const data = { apiKey: "fixture-upstream-key" };
const body = { model: canonical, messages: [{ role: "user", content: "fixture prompt" }], max_completion_tokens: 4 };
let temp, path, db, quota, core, time, connections, send, prepareTransport, attestSubmission, attestUsage;
const now = () => time();

function organization(safetyMargin = 0) {
  return quota.putOrganization({ id: "fixture-org", provider: "openai", externalId: "external-fixture",
    credentialRef: "ref:fixture", config: { safetyMargin, groups: [{ id: "fixture-group", limit: 20, models: [model] }] } });
}

function evidence() {
  const scope = { organizationId: "fixture-org", groupId: "fixture-group" };
  core.publishEvidence({ ...scope, revision: 1, windowStart: WINDOW, evidenceId: randomUUID(),
    validUntil: WINDOW + DAY, status: "verified_bound", baseline: "0", untrackedUpperBound: "0",
    policyRevision: core.getPolicyRevision(scope) });
}

function connection(id, protect = true) {
  const apiKey = data.apiKey + id;
  db.run(`INSERT INTO providerConnections (id, provider, authType, isActive, data, createdAt, updatedAt)
    VALUES (?, 'openai', 'apikey', 1, ?, 'fixture', 'fixture')`, [id, JSON.stringify({ apiKey })]);
  const record = quota.bindConnection({ organizationId: "fixture-org", connectionId: id, apiKeyId: "key_" + id, validFrom: WINDOW });
  const binding = { organizationId: "fixture-org", apiKeyId: record.apiKeyId, validFrom: WINDOW,
    evidenceId: randomUUID(), credentialVersionId: randomUUID() };
  connections.set(id, { apiKey, binding });
  if (protect) core.protectConnection(id);
}

function client(key, ids, allow = [canonical], isActive = 1) {
  db.run(`INSERT INTO apiKeys(id, key, isActive, createdAt, accessRestricted, accessAllow, connectionPolicy)
    VALUES (?, ?, ?, 'fixture', 1, ?, ?)`, [key, key, isActive,
    JSON.stringify(allow), JSON.stringify({ mode: "restricted", connectionIds: ids })]);
}

function request(options = {}) {
  const { token = "fixture-client", path = "/v1/chat/completions", headers, input = body, signal } = options;
  return new Request("http://local.invalid" + path, { method: "POST",
    headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
    body: JSON.stringify(input), signal });
}

function pilot(options = {}) {
  return createOpenAiQuotaPilot({ db, connectionId: "c1", model, now, prepareTransport, attestSubmission, attestUsage, ...options });
}

function rows() {
  return db.all("SELECT * FROM quotaEnforcementDecisions ORDER BY rowid");
}

function response(usage = { prompt_tokens: 2, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 },
  completion_tokens_details: { reasoning_tokens: 3 } }) {
  return Response.json({ model, choices: [{ finish_reason: "stop", message: { content: "fixture response" } }], usage });
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "quota-pilot-"));
  path = join(temp, "sqlite.db");
  db = createBetterSqliteAdapter(path);
  db.exec("PRAGMA synchronous=FULL");
  adapter.get.mockResolvedValue(db);
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  time = () => WINDOW + 100;
  quota = createQuotaRepository(db, { now });
  core = createQuotaEnforcementRepository(db, { now });
  connections = new Map();
  organization();
  connection("c1");
  client("fixture-client", ["c1"]);
  evidence();
  send = vi.fn(async () => response());
  prepareTransport = vi.fn(async () => send);
  attestSubmission = vi.fn(({ connectionId, apiKey, submissionIdentity }) => {
    const source = connections.get(connectionId);
    if (source?.apiKey !== apiKey) return null;
    return { binding: source.binding, submissionIdentity, bound: { windowStart: WINDOW, tokens: "10", evidenceId: randomUUID() } };
  });
  attestUsage = vi.fn(({ expectedWindow }) => ({ windowStart: expectedWindow, evidenceId: randomUUID() }));
});

afterEach(() => {
  db.close();
  rmSync(temp, { recursive: true, force: true });
});

describe("Quota Only simulated integration", () => {
  it("opens a dedicated Node writer without changing another connection's durability", async () => {
    db.exec("PRAGMA synchronous=NORMAL");
    const writer = await openQuotaPilotWriter(path);
    try {
      expect(writer.driver).toBe("node:sqlite");
      expect(writer.get("PRAGMA synchronous").synchronous).toBe(2);
      expect(db.get("PRAGMA synchronous").synchronous).toBe(1);
      expect((await pilot({ db: writer })(request())).status).toBe(200);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      writer.close();
    }
  });

  it("sends exactly the attested final request once, settles actual usage, and denies replay", async () => {
    const result = await pilot()(request());
    expect(result.status).toBe(200);
    expect((await result.json()).usage.completion_tokens).toBe(3);
    expect(send).toHaveBeenCalledTimes(1);
    const outbound = send.mock.calls[0][0];
    const attested = attestSubmission.mock.calls[0][0];
    expect(outbound).toMatchObject({ url: "https://api.openai.com/v1/chat/completions", body: attested.body,
      redirect: "error", headers: { Authorization: "Bearer " + attested.apiKey } });
    expect(JSON.parse(outbound.body)).toMatchObject({ model, stream: false, n: 1, max_completion_tokens: 4 });
    expect(Object.isFrozen(outbound) && Object.isFrozen(outbound.headers)).toBe(true);
    expect(db.get("PRAGMA synchronous").synchronous).toBe(2);
    expect(db.get("PRAGMA journal_mode").journal_mode).toBe("wal");
    expect(db.get("PRAGMA foreign_keys").foreign_keys).toBe(1);
    const [saved] = rows();
    expect(saved).toMatchObject({ state: "measured", measured: "5" });
    expect(saved.submission).not.toMatch(/fixture-(?:prompt|response|upstream)/);
    expect(core.arm({ attemptId: saved.attemptId, eventId: randomUUID(),
      credentialVersionId: connections.get("c1").binding.credentialVersionId }).dispatch).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(db.all("SELECT kind FROM inferenceAttemptEvents ORDER BY sequence").map(row => row.kind))
      .toEqual(["prepare", "dispatch", "acknowledge", "usage", "finish"]);
  });

  it.each([
    ["anonymous", { token: null }, 401],
    ["unknown bearer", { token: "unknown" }, 401],
    ["CLI token", { headers: { "x-9r-cli-token": "fixture" } }, 401],
    ["alternative API key", { token: null, headers: { "x-api-key": "fixture-client" } }, 401],
    ["organization override", { headers: { "OpenAI-Organization": "different-org" } }, 401],
    ["query key", { path: "/v1/chat/completions?key=fixture-client" }, 401],
    ["alias", { input: { ...body, model: "alias" } }, 400],
    ["multiple choices", { input: { ...body, n: 2 } }, 400],
    ["tools", { input: { ...body, tools: [] } }, 400],
    ["stream", { input: { ...body, stream: true } }, 400],
    ["responses", { path: "/v1/responses" }, 403],
    ["auxiliary", { path: "/v1/embeddings" }, 403],
  ])("refuses %s without invoking transport or dispatcher", async (_label, options, status) => {
    expect((await pilot()(request(options))).status).toBe(status);
    expect(prepareTransport).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("requires both model and connection permission and excludes inactive keys", async () => {
    client("other-model", ["c1"], ["openai/other"]);
    client("other-connection", ["c2"]);
    client("inactive", ["c1"], [canonical], 0);
    for (const [token, status] of [["other-model", 403], ["other-connection", 403], ["inactive", 401]]) {
      expect((await pilot()(request({ token }))).status).toBe(status);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("blocks canonical names shadowed by a combo or alias and hides opted-in credentials from legacy paths", async () => {
    connection("observation", false);
    expect((await getProviderConnections()).map(item => item.id)).toEqual(["observation"]);
    expect(await getProviderConnectionById("c1")).toBeNull();
    expect(await getProviderConnectionById("observation")).toMatchObject({ id: "observation", apiKey: data.apiKey + "observation" });
    db.run("INSERT INTO combos(id,name,models,createdAt,updatedAt) VALUES ('combo',?, '[]','fixture','fixture')", [canonical]);
    expect((await pilot()(request())).status).toBe(403);
    db.run("DELETE FROM combos");
    db.run("INSERT INTO kv(scope,key,value) VALUES ('modelAliases',?,?)", [canonical, JSON.stringify("openai/another")]);
    expect((await pilot()(request())).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("requires the exact attested body and rejects a reused attestation for different bytes", async () => {
    let saved;
    const handle = pilot({ attestSubmission: async input => {
      saved ??= await attestSubmission(input);
      return saved;
    } });
    expect((await handle(request())).status).toBe(200);
    expect((await handle(request({ input: { ...body, max_completion_tokens: 8 } }))).status).toBe(403);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("preserves the ingress Eligibility snapshot when the administrator changes the key in flight", async () => {
    prepareTransport.mockImplementationOnce(async () => {
      db.run("UPDATE apiKeys SET connectionPolicy = ? WHERE id = 'fixture-client'",
        [JSON.stringify({ mode: "restricted", connectionIds: [] })]);
      return send;
    });
    const handle = pilot();
    expect((await handle(request())).status).toBe(200);
    expect((await handle(request())).status).toBe(403);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["credential", "configuration", "binding", "window", "alias"])("refuses a changed %s at arm", async change => {
    prepareTransport.mockImplementation(async () => {
      if (change === "credential") db.run("UPDATE providerConnections SET data = ? WHERE id='c1'", [JSON.stringify({ apiKey: "rotated-fixture" })]);
      if (change === "configuration") organization(0.1);
      if (change === "binding") quota.bindConnection({ organizationId: "fixture-org", connectionId: "c1",
        apiKeyId: "new_key", validFrom: now() });
      if (change === "window") time = () => WINDOW + DAY;
      if (change === "alias") db.run("INSERT INTO kv(scope,key,value) VALUES ('modelAliases',?,?)", [canonical, JSON.stringify("openai/other")]);
      return send;
    });
    expect((await pilot()(request())).status).toBe(403);
    expect(rows()[0].state).toBe("released");
    expect(send).not.toHaveBeenCalled();
  });

  it("serializes competing keys and connections on a shared quota while transport is pending", async () => {
    connection("c2");
    client("second-client", ["c2"]);
    const pending = [];
    send.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    const promises = [pilot()(request()), pilot({ connectionId: "c2" })(request({ token: "second-client" }))];
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(core.arm({ attemptId: rows()[0].attemptId, eventId: randomUUID(),
      credentialVersionId: connections.get("c1").binding.credentialVersionId }).dispatch).toBe(false);
    const denied = await pilot()(request());
    expect(denied.status).toBe(403);
    expect(send).toHaveBeenCalledTimes(2);
    pending.forEach(resolve => resolve(response()));
    expect((await Promise.all(promises)).map(r => r.status)).toEqual([200, 200]);
  });

  it.each(["reservation", "barrier"])("blocks when persisting the %s fails", async stage => {
    const trigger = stage === "reservation" ? "INSERT" : "UPDATE";
    db.exec(`CREATE TRIGGER fail_pilot BEFORE ${trigger} ON quotaEnforcementDecisions BEGIN SELECT raise(ABORT,'fixture'); END`);
    expect((await pilot()(request())).status).toBe(503);
    expect(send).not.toHaveBeenCalled();
    expect(db.get("SELECT COUNT(*) AS count FROM inferenceAttemptEvents WHERE kind='dispatch'").count).toBe(0);
  });

  it("blocks on a weak writer and on dispatcher setup failure", async () => {
    db.exec("PRAGMA synchronous=NORMAL");
    expect((await pilot()(request())).status).toBe(503);
    db.exec("PRAGMA synchronous=FULL");
    prepareTransport.mockRejectedValueOnce(new Error("fixture setup error"));
    expect((await pilot()(request())).status).toBe(503);
    expect(rows().map(row => row.state)).toEqual(["released"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the commitment if the lease closes between the barrier and transport", async () => {
    time = () => db.get("SELECT 1 FROM quotaEnforcementDecisions WHERE state='dispatch_possible'") ? WINDOW + DAY : WINDOW + 100;
    expect((await pilot()(request())).status).toBe(409);
    expect(send).not.toHaveBeenCalled();
    expect(rows()[0].state).toBe("dispatch_possible");
    expect(db.get("SELECT state FROM inferenceAttempts").state).toBe("uncertain");
  });

  it("releases on cancellation before arm and holds on cancellation after transport invocation", async () => {
    const before = new AbortController();
    prepareTransport.mockImplementationOnce(async () => {
      before.abort();
      return send;
    });
    expect((await pilot()(request({ signal: before.signal }))).status).toBe(499);
    expect(send).not.toHaveBeenCalled();
    expect(rows()[0].state).toBe("released");

    const after = new AbortController();
    send.mockImplementationOnce(async ({ signal }) => {
      after.abort();
      signal.throwIfAborted();
    });
    expect((await pilot()(request({ signal: after.signal }))).status).toBe(502);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows()[1].state).toBe("dispatch_possible");
    expect(db.get("SELECT outcome FROM inferenceAttempts WHERE id=?", [rows()[1].attemptId]).outcome).toBe("cancelled");
  });

  it.each([401, 429, 502, 307])("never resends after HTTP %s", async status => {
    send.mockResolvedValue(new Response('{"error":"fixture"}', { status }));
    await pilot()(request());
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows()[0].state).toBe("dispatch_possible");
  });

  it("retains the reservation for timeout, partial usage and unverified attribution", async () => {
    send.mockRejectedValueOnce(new DOMException("fixture", "TimeoutError"));
    const handle = pilot();
    expect((await handle(request())).status).toBe(502);
    expect(db.get("SELECT outcome FROM inferenceAttempts").outcome).toBe("timeout");
    send.mockResolvedValueOnce(response({ prompt_tokens: 2 }));
    expect((await handle(request())).status).toBe(200);
    expect(rows().map(row => row.state)).toEqual(["dispatch_possible", "dispatch_possible"]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("blocks new sends after overrun even while attribution is still unresolved", async () => {
    send.mockResolvedValueOnce(response({ prompt_tokens: 11, completion_tokens: 1 }));
    attestUsage.mockReturnValue(null);
    expect((await pilot()(request())).status).toBe(200);
    expect(rows()[0].state).toBe("dispatch_possible");
    const violation = db.get("SELECT value FROM kv WHERE scope='quotaEnforcementViolations'");
    expect(JSON.parse(violation.value)).toMatchObject({ attemptId: rows()[0].attemptId, reserved: "10", measured: "12" });
    expect((await pilot()(request())).status).toBe(403);
    expect(rows()[1].reason).toBe("bound_exceeded");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retains the measured overrun if writing its audit marker fails", async () => {
    db.exec(`CREATE TRIGGER fail_violation BEFORE INSERT ON kv
      WHEN NEW.scope='quotaEnforcementViolations' BEGIN SELECT raise(ABORT,'fixture'); END`);
    send.mockResolvedValueOnce(response({ prompt_tokens: 11, completion_tokens: 1 }));
    expect((await pilot()(request())).status).toBe(502);
    expect(db.get("SELECT 1 FROM inferenceAttemptEvents WHERE kind='usage'")).toBeTruthy();
    expect((await pilot()(request())).status).toBe(403);
    expect(rows()[1].reason).toBe("bound_exceeded");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("reopens a database with possible send and recovers without resubmission or release", async () => {
    const instanceId = randomUUID();
    db.exec(`CREATE TRIGGER fail_finish BEFORE INSERT ON inferenceAttemptEvents
      WHEN NEW.kind='finish' BEGIN SELECT raise(ABORT,'fixture crash'); END`);
    expect((await pilot({ instanceId })(request())).status).toBe(502);
    const [saved] = rows();
    db.close();
    db = createBetterSqliteAdapter(path);
    db.exec("PRAGMA synchronous=FULL; DROP TRIGGER fail_finish");
    const registry = createAttemptRegistryRepository(db, { now, verifyInactiveInstance: async () => true });
    await registry.recoverOpen({ instanceId, evidenceId: randomUUID(), evidenceKind: "confirmed_exit", occurredAt: now(), knownAt: now() });
    expect(db.get("SELECT state FROM inferenceAttempts WHERE id=?", [saved.attemptId]).state).toBe("uncertain");
    expect(rows()[0].state).toBe("dispatch_possible");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("Quota Guard sharing the protected transport and ledger", () => {
  const scope = { organizationId: "fixture-org", groupId: "fixture-group" };
  const config = { ...scope, source: "local_only", localCap: "20", zeroAdditionalChargesRequired: false,
    maxCollectionAgeMs: 200, maxObservationTailMs: 200, maxReportingLagMs: 0 };
  const readGuardInputs = (adapter, { scope: attached, window }) => {
    if (!adapter.raw.inTransaction) throw new Error("guard read outside writer");
    const row = adapter.get("SELECT value FROM kv WHERE scope='fixture' AND key='guard'");
    if (!row) return null;
    const source = JSON.parse(row.value);
    if (source.reported !== undefined) source.observations = [{
      id: "daily", revision: 1, source: "usage", scope: attached, resolution: "1d",
      usageScope: JSON.stringify(["1d", ["api_key_id", "model", "project_id", "service_tier"], {}]),
      bucketWindow: window, observedWindow: { start: window.start, end: source.collectedAt },
      collectedAt: source.collectedAt, knownAt: source.collectedAt, dataAsOf: source.collectedAt,
      status: "observed", populationCoverage: "complete",
      rows: [{ id: "reported", model, incentive: "incentivized", origin: "unknown", amount: source.reported }],
    }];
    source.attempts = (source.attempts ?? []).map(attempt => ({ ...attempt, scope: attached }));
    return source;
  };

  function putSource(overrides = {}) {
    db.run(`INSERT INTO kv(scope,key,value) VALUES ('fixture','guard',?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`,
      [JSON.stringify({ revision: randomUUID(), windowStart: Math.floor(now() / DAY) * DAY, validUntil: WINDOW + DAY,
        localCoverage: { status: "complete", knownAt: now() }, ...overrides })]);
  }

  const guard = () => createQuotaEnforcementRepository(db, { now, mode: "quota_guard", readGuardInputs });
  function accept(repository, revision, externalUnknownAccepted = true) {
    repository.acceptGuardRisk({ ...scope, revision, version: QUOTA_GUARD_RISK_VERSION, accepted: true, externalUnknownAccepted });
  }

  function enable(options = {}, consent = true) {
    db.run("DELETE FROM quotaEnforcementConnections WHERE connectionId='c1'");
    const repository = guard();
    const revision = repository.setGuardPolicy({ ...config, ...options });
    if (consent) accept(repository, revision);
    repository.protectConnection("c1");
    putSource();
    return { repository, revision };
  }

  function guardPilot(tokens = "10", options = {}) {
    return pilot({ mode: "quota_guard", readGuardInputs, attestSubmission: async input => {
      const { binding, submissionIdentity } = await attestSubmission(input);
      return { binding, submissionIdentity, estimate: { windowStart: WINDOW, tokens, evidenceId: randomUUID() } };
    }, ...options });
  }

  it("uses the persisted production reader by default and pauses without certified local coverage", async () => {
    enable();
    expect((await guardPilot("1", { readGuardInputs: undefined })(request())).status).toBe(403);
    expect(rows()[0].reason).toBe("local_coverage_partial");
    expect(send).not.toHaveBeenCalled();
  });

  it("commits an estimate, sends exactly once and does not reuse the permit", async () => {
    const { repository } = enable();
    expect((await guardPilot()(request())).status).toBe(200);
    const [row] = rows();
    expect(row).toMatchObject({ mode: "quota_guard", state: "measured", measured: "5", evidenceId: null });
    expect(JSON.parse(row.submission)).toHaveProperty("estimate.tokens", "10");
    expect(JSON.parse(row.submission)).not.toHaveProperty("bound");
    expect(repository.reserve({ attemptId: row.attemptId, ...JSON.parse(row.submission) }))
      .toMatchObject({ state: "measured", replay: true });
    const arm = { attemptId: row.attemptId, eventId: randomUUID(),
      credentialVersionId: connections.get("c1").binding.credentialVersionId };
    expect(repository.arm(arm).dispatch).toBe(false);
    expect(core.arm(arm).dispatch).toBe(false);
    expect((await pilot()(request())).status).toBe(403);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["missing", "revoked", "revised", "zero_charge"])("pauses for %s risk acceptance/policy", async state => {
    const { repository, revision } = enable(state === "zero_charge" ? { zeroAdditionalChargesRequired: true } : {},
      !["missing", "zero_charge"].includes(state));
    if (state === "revoked") repository.revokeGuardRisk({ ...scope, revision });
    if (state === "revised") repository.setGuardPolicy({ ...config, localCap: "19" });
    if (state === "zero_charge") expect(() => accept(repository, revision)).toThrow("risk_acceptance_required");
    expect((await guardPilot()(request())).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["evidence", "policy", "revocation_reaccepted"])("revalidates %s after reservation before transport", async change => {
    const { repository, revision } = enable();
    prepareTransport.mockImplementationOnce(async () => {
      if (change === "evidence") putSource();
      if (change === "policy") accept(repository, repository.setGuardPolicy({ ...config, localCap: "19" }));
      if (change === "revocation_reaccepted") accept(repository, repository.revokeGuardRisk({ ...scope, revision }));
      return send;
    });
    expect((await guardPilot()(request())).status).toBe(403);
    expect(rows()[0].state).toBe("released");
    expect(send).not.toHaveBeenCalled();
  });

  it.each([5, 10, 14])("settles %i and recalculates capacity rather than treating deviation as a strict violation", async measured => {
    enable();
    send.mockResolvedValueOnce(response({ prompt_tokens: measured, completion_tokens: 0 }));
    expect((await guardPilot()(request())).status).toBe(200);
    expect(rows()[0]).toMatchObject({ state: "measured", measured: String(measured) });
    expect(db.get("SELECT count(*) AS n FROM kv WHERE scope='quotaEnforcementViolations'").n).toBe(0);
    const deviation = db.get("SELECT value FROM kv WHERE scope='quotaGuardEstimateDeviations'");
    if (measured > 10) expect(JSON.parse(deviation.value)).toMatchObject({ reserved: "10", measured: String(measured) });
    else expect(deviation).toBeUndefined();
    expect((await guardPilot(String(21 - measured))(request())).status).toBe(403);
    expect((await guardPilot(String(20 - measured))(request())).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("counts the higher partial measurement while attribution and settlement are pending", async () => {
    enable();
    send.mockResolvedValueOnce(response({ prompt_tokens: 14 }));
    expect((await guardPilot()(request())).status).toBe(200);
    expect(rows()[0].state).toBe("dispatch_possible");
    expect((await guardPilot("7")(request())).status).toBe(403);
    expect((await guardPilot("6")(request())).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not double count a ledger attempt repeated by a trusted local source", async () => {
    enable();
    send.mockResolvedValueOnce(response({ prompt_tokens: 8, completion_tokens: 0 }));
    expect((await guardPilot()(request())).status).toBe(200);
    putSource({ attempts: [{ id: rows()[0].attemptId, model, state: "observed", amount: "8",
      knownAt: now(), window: { start: WINDOW + 1, end: now() } }] });
    expect((await guardPilot("12")(request())).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("shares pending commitments across different local keys and connections", async () => {
    const { repository } = enable();
    connection("c2", false);
    repository.protectConnection("c2");
    client("second-local", ["c2"]);
    const complete = [];
    send.mockImplementation(() => new Promise(resolve => complete.push(resolve)));
    const pending = [
      guardPilot()(request()),
      guardPilot("10", { connectionId: "c2" })(request({ token: "second-local" })),
    ];
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect((await guardPilot("1")(request())).status).toBe(403);
    expect(send).toHaveBeenCalledTimes(2);
    complete.forEach(resolve => resolve(response()));
    expect((await Promise.all(pending)).map(result => result.status)).toEqual([200, 200]);
  });

  it("uses the remote snapshot in reconciled mode, then pauses when it becomes stale", async () => {
    enable({ source: "reconciled", localCap: null });
    putSource({ reported: "9", collectedAt: now() });
    expect((await guardPilot()(request())).status).toBe(200);
    time = () => WINDOW + 400;
    expect((await guardPilot("1")(request())).status).toBe(403);
    expect(rows()[1].reason).toBe("remote_collection_not_recent");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not infer local coverage from the absence of events", async () => {
    enable();
    putSource({ localCoverage: { status: "partial", knownAt: now() } });
    expect((await guardPilot()(request())).status).toBe(403);
    expect(rows()[0].reason).toBe("local_coverage_partial");
    expect(send).not.toHaveBeenCalled();
  });

  it("does not reuse yesterday's local source as zero in a new window", async () => {
    enable();
    putSource({ validUntil: WINDOW + 2 * DAY });
    time = () => WINDOW + DAY + 100;
    const handle = guardPilot("1", { attestSubmission: ({ submissionIdentity }) => ({
      submissionIdentity, binding: connections.get("c1").binding,
      estimate: { windowStart: WINDOW + DAY, tokens: "1", evidenceId: randomUUID() },
    }) });
    expect((await handle(request())).status).toBe(403);
    expect(rows()[0].reason).toBe("guard_inputs_unavailable");
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects coexistence at configuration, connection opt-in and authorization after a late binding", async () => {
    expect(() => guard().setGuardPolicy(config)).toThrow("modality_conflict");
    enable();
    connection("strict-second", false);
    expect(() => core.protectConnection("strict-second")).toThrow("modality_conflict");
    expect(() => core.protectConnection("c1")).toThrow("modality_conflict");
    db.run("INSERT INTO quotaEnforcementConnections(connectionId,mode) VALUES ('strict-second','quota_only')");
    expect((await guardPilot()(request())).status).toBe(403);
    expect(rows()[0].reason).toBe("modality_conflict");
    expect(send).not.toHaveBeenCalled();
  });

  it("holds an uncertain send across reopen and the UTC renewal", async () => {
    enable();
    const instanceId = randomUUID();
    db.exec(`CREATE TRIGGER fail_guard_finish BEFORE INSERT ON inferenceAttemptEvents
      WHEN NEW.kind='finish' BEGIN SELECT raise(ABORT,'fixture'); END`);
    send.mockRejectedValueOnce(new DOMException("fixture", "TimeoutError"));
    expect((await guardPilot("10", { instanceId })(request())).status).toBe(502);
    db.close();
    db = createBetterSqliteAdapter(path);
    db.exec("PRAGMA synchronous=FULL; DROP TRIGGER fail_guard_finish");
    const registry = createAttemptRegistryRepository(db, { now, verifyInactiveInstance: async () => true });
    await registry.recoverOpen({ instanceId, evidenceId: randomUUID(), evidenceKind: "confirmed_exit", occurredAt: now(), knownAt: now() });
    expect(rows()[0]).toMatchObject({ state: "dispatch_possible" });
    time = () => WINDOW + DAY + 100;
    putSource({ validUntil: WINDOW + 2 * DAY });
    expect((await guardPilot("1", { attestSubmission: ({ submissionIdentity }) => ({
      submissionIdentity, binding: connections.get("c1").binding,
      estimate: { windowStart: WINDOW + DAY, tokens: "1", evidenceId: randomUUID() },
    }) })(request())).status).toBe(403);
    expect(rows()[1].reason).toBe("prior_window_unresolved");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not invoke transport if persisting the dispatch barrier fails", async () => {
    enable();
    db.exec(`CREATE TRIGGER guard_fail_barrier BEFORE UPDATE ON quotaEnforcementDecisions
      WHEN NEW.state='dispatch_possible' BEGIN SELECT raise(ABORT,'fixture'); END`);
    expect((await guardPilot()(request())).status).toBe(503);
    expect(db.get("SELECT count(*) AS n FROM inferenceAttemptEvents WHERE kind='dispatch'").n).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("protected OpenAI credential identity", () => {
  const protectedSecret = () => connections.get("c1").apiKey;
  const proposed = apiKey => ({ provider: "openai", authType: "apikey", name: "fixture-new", apiKey });

  it("rejects conflicting create, edit, destructive import and rotation without changing stored records", async () => {
    await expect(createProviderConnection(proposed(protectedSecret()))).rejects.toMatchObject({ code: "QUOTA_CREDENTIAL_CONFLICT" });
    const other = await createProviderConnection(proposed("fixture-distinct"));
    await expect(updateProviderConnection(other.id, { apiKey: protectedSecret() })).rejects.toMatchObject({ code: "QUOTA_CREDENTIAL_CONFLICT" });
    await expect(updateProviderConnection("c1", { apiKey: "fixture-new-protected-key" })).rejects.toMatchObject({ code: "QUOTA_CREDENTIAL_CONFLICT" });
    await expect(importDb({ providerConnections: [{ id: other.id, ...proposed(protectedSecret()) }] }))
      .rejects.toMatchObject({ code: "QUOTA_CREDENTIAL_CONFLICT" });
    await expect(importDb({ providerConnections: [
      { id: "c1", ...proposed(protectedSecret()) }, { id: other.id, ...proposed(protectedSecret()) },
    ] })).rejects.toMatchObject({ code: "QUOTA_CREDENTIAL_CONFLICT" });
    expect(JSON.parse(db.get("SELECT data FROM providerConnections WHERE id=?", [other.id]).data).apiKey).toBe("fixture-distinct");
    expect(JSON.parse(db.get("SELECT data FROM providerConnections WHERE id='c1'").data).apiKey).toBe(protectedSecret());
  });

  it("quarantines legacy rows and rejects the actual outbound bearer before simulated transport", async () => {
    const other = await createProviderConnection(proposed("fixture-distinct"));
    db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({ apiKey: protectedSecret() }), other.id]);
    expect(await getProviderConnectionById(other.id)).toBeNull();
    expect(await getProviderConnections({ provider: "openai" })).toEqual([]);
    expect(() => assertLegacyQuotaDispatch(db, other.id, { authorization: "Bearer " + protectedSecret() }))
      .toThrow("credencial está em conflito");
    db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({ apiKey: "fixture-distinct" }), other.id]);
    const executor = new BaseExecutor("openai", { baseUrl: "https://example.invalid" });
    executor.buildHeaders = () => ({ Authorization: "Bearer " + protectedSecret() });
    const sendLegacy = vi.fn();
    await expect(executor.execute({ model, body: {}, credentials: {}, stream: false, directFetch: sendLegacy,
      beforeUpstreamSend: headers => assertLegacyQuotaDispatch(db, other.id, headers) }))
      .rejects.toMatchObject({ code: "QUOTA_CREDENTIAL_CONFLICT" });
    expect(sendLegacy).not.toHaveBeenCalled();
  });

  it("denies a new conflict after reservation with zero simulated sends", async () => {
    const other = await createProviderConnection(proposed("fixture-distinct"));
    prepareTransport.mockImplementationOnce(async () => {
      db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({ accessToken: protectedSecret() }), other.id]);
      return send;
    });
    expect((await pilot()(request())).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
    expect(rows()[0].state).toBe("released");
  });

  it("rejects a matching administrative identity without exposing identifiers or values", async () => {
    expect((await pilot()(request())).status).toBe(200);
    const other = await createProviderConnection(proposed("fixture-distinct"));
    const { organizationId, apiKeyId } = connections.get("c1").binding;
    let conflict;
    try {
      quota.bindConnection({ organizationId, apiKeyId, connectionId: other.id, validFrom: WINDOW });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toMatchObject({ code: "QUOTA_CREDENTIAL_CONFLICT", identity: "administrative_observation" });
    expect(conflict.message).not.toContain(apiKeyId);
    expect(conflict.message).not.toContain(protectedSecret());
    expect(quota.getConnectionBinding(organizationId, other.id, now())).toBeNull();
  });
});

describe("Quota Guard native loopback candidate", () => {
  const scope = { organizationId: "fixture-org", groupId: "fixture-group", unit: "tokens" };
  const start = WINDOW + DAY;
  const profile = { model, inputPaddingPercent: 125, maxBodyBytes: 1024, maxCompletionTokens: 32 };
  let server, loopbackOrigin, received, reply;

  beforeEach(async () => {
    received = [];
    reply = (res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 3 } }));
    };
    server = createServer((req, res) => {
      const chunks = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        reply(res);
      });
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    loopbackOrigin = "http://127.0.0.1:" + server.address().port;
  });

  afterEach(async () => {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });

  async function admit({ receipt = true, historicalAttestation = true, cap = "10000", source = "local_only" } = {}) {
    db.run("UPDATE providerConnections SET updatedAt=? WHERE id='c1'", [new Date(WINDOW).toISOString()]);
    if (historicalAttestation) expect((await pilot()(request())).status).toBe(200);
    time = () => start + 100;
    db.run("DELETE FROM quotaEnforcementConnections WHERE connectionId='c1'");
    quota.putOrganization({ id: scope.organizationId, provider: "openai", externalId: "external-fixture",
      credentialRef: "ref:fixture", enabled: source === "reconciled", config: { safetyMargin: 0, groups: [{ id: scope.groupId, limit: 10000, models: [model] }] } });
    const repository = createQuotaEnforcementRepository(db, { now, mode: "quota_guard" });
    const { unit, ...resource } = scope;
    const revision = repository.setGuardPolicy({ ...resource, source, localCap: source === "local_only" ? cap : null,
      zeroAdditionalChargesRequired: false, maxCollectionAgeMs: 200, maxObservationTailMs: 200, maxReportingLagMs: 0 });
    repository.acceptGuardRisk({ ...resource, revision, version: QUOTA_GUARD_RISK_VERSION, accepted: true, externalUnknownAccepted: true });
    repository.protectConnection("c1");
    const epochId = randomUUID();
    const instanceId = randomUUID();
    const registry = createAttemptRegistryRepository(db, { now });
    registry.openEpoch({ id: epochId, instanceId, route: "chat_completions", operation: "chat", transport: "http",
      instrumentationVersion: GUARD_NATIVE_EPOCH, barrierCertified: true, openedAt: start });
    if (receipt) db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardAdmission',?,?)",
      [guardCoverageKey(scope, start), JSON.stringify({ kind: "exclusive-openai-json-admission-v1", policyRevision: revision,
        epochId, ownerId: instanceId, sealedAt: start, evidenceId: randomUUID(),
        inventoryRevision: readGuardCoverageInventory(db, scope.organizationId, start).revision })]);
    const handle = overrides => createOpenAiGuardNativePilot({ db, connectionId: "c1", model, profile, instanceId,
      epochId, timeoutMs: 2000, loopbackOrigin, now, ...overrides });
    return { registry, epochId, instanceId, handle };
  }

  it("estimates the exact final JSON with multibyte text and rejects missing output, other models and modalities", () => {
    const wire = { model, n: 1, stream: false, max_completion_tokens: 4, messages: [{ role: "user", content: "Olá \n🌎" }] };
    const serialized = JSON.stringify(wire);
    const result = estimateOpenAiGuardSubmission(serialized, profile, start);
    expect(result).toMatchObject({ method: "openai-json-utf8-v1", inputBytes: Buffer.byteLength(serialized),
      inputTokensEstimate: String(Math.ceil(Buffer.byteLength(serialized) * 1.25)), outputTokensEstimate: "4" });
    for (const patch of [{ max_completion_tokens: undefined }, { max_completion_tokens: 33 }, { stream: true },
      { n: 2 }, { tools: [] }, { model: "other" }, { messages: [{ role: "user", content: [] }] }]) {
      expect(estimateOpenAiGuardSubmission(JSON.stringify({ ...wire, ...patch }), profile, start)).toBeNull();
    }
  });

  it("reserves and persists one same-window measured send using only the local reader and a real loopback socket", async () => {
    const { handle } = await admit();
    const candidate = handle();
    expect((await candidate(request())).status).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ url: "/v1/chat/completions", headers: { authorization: "Bearer " + connections.get("c1").apiKey } });
    const saved = rows().at(-1);
    const { estimate } = JSON.parse(saved.submission);
    expect(estimate).toMatchObject({ method: "openai-json-utf8-v1", outputTokens: "4", inputPaddingPercent: 125 });
    expect(estimate.inputTokens).toBe(String(Math.ceil(Buffer.byteLength(received[0].body) * 1.25)));
    expect(saved).toMatchObject({ state: "measured", measured: "5" });
    expect(saved.submission).not.toContain("fixture prompt");
  });

  it("denies without a receipt or confirmed credential evidence", async () => {
    const { handle } = await admit({ receipt: false, historicalAttestation: false });
    expect(readOpenAiGuardBinding(db, { connectionId: "c1", model, at: now() })).toEqual({ status: "configured", groupId: scope.groupId });
    expect((await handle()(request())).status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("rejects an open epoch without its separately authorized admission receipt", async () => {
    const { handle } = await admit({ receipt: false });
    expect((await handle()(request())).status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("denies a new owner after SQLite reopen and preserves the old commitment", async () => {
    const { handle } = await admit();
    reply = res => res.destroy();
    expect((await handle()(request())).status).toBe(502);
    const pending = rows().at(-1).attemptId;
    db.close();
    db = createBetterSqliteAdapter(path);
    db.exec("PRAGMA synchronous=FULL");
    expect((await handle({ instanceId: randomUUID() })(request())).status).toBe(403);
    expect(rows().find(row => row.attemptId === pending).state).toBe("dispatch_possible");
    expect(received).toHaveLength(1);
  });

  it("denies a coverage interruption even with the same owner and policy", async () => {
    const { handle, registry, epochId } = await admit();
    registry.markCoverageGap({ id: epochId, occurredAt: now(), reason: "uninstrumented_dispatch" });
    expect((await handle()(request())).status).toBe(503);
    expect(received).toHaveLength(0);
  });

  it("blocks legacy rotation and invalidates the prior confirmation on a binding change", async () => {
    const { handle } = await admit();
    await expect(updateProviderConnection("c1", { apiKey: "fixture-rotated" })).rejects.toMatchObject({ code: "QUOTA_CREDENTIAL_CONFLICT" });
    expect(readOpenAiGuardBinding(db, { connectionId: "c1", model, at: now() }).status).toBe("confirmed");
    quota.bindConnection({ organizationId: scope.organizationId, connectionId: "c1", apiKeyId: "fixture-key-next", validFrom: now() });
    expect(readOpenAiGuardBinding(db, { connectionId: "c1", model, at: now() }).status).toBe("configured");
    expect((await handle()(request())).status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("enforces reconciled mode without individual proof and uses the conservative end of exposure", async () => {
    const { handle } = await admit({ source: "reconciled" });
    time = () => start + 2_000;
    const final = JSON.stringify({ ...body, model, stream: false, n: 1 });
    const remaining = Number(estimateOpenAiGuardSubmission(final, profile, now()).estimate.tokens);
    await quota.collect(scope.organizationId, { source: "usage", start: start / 1000, end: now() / 1000 }, {
      collect: async query => ({ query, startedAt: now(), collectedAt: now(), dataAsOf: null,
        buckets: [{ start: query.start, end: query.end, rows: [{ model, service_tier: "incentivized-tier",
          api_key_id: "key_c1", project_id: null, incentive: "incentivized", input_tokens: 10000 - remaining,
          output_tokens: 0, num_model_requests: 1 }] }] }),
    });
    const candidate = handle();
    expect((await candidate(request())).status).toBe(200);
    expect((await candidate(request())).status).toBe(403);
    expect(received).toHaveLength(1);
    expect(rows().at(-1).reason).toBe("quota_exhausted");
  });

  it("does not follow a redirect or reuse its authorization", async () => {
    reply = res => { res.writeHead(307, { location: loopbackOrigin + "/forbidden-replay" }); res.end(); };
    const { handle } = await admit();
    expect((await handle()(request())).status).toBe(502);
    expect(received.map(entry => entry.url)).toEqual(["/v1/chat/completions"]);
    expect(rows().at(-1).state).toBe("dispatch_possible");
  });

  it("competing real loopback requests reserve against one cap before entering transport", async () => {
    const { handle } = await admit({ cap: "220" });
    const candidate = handle();
    const results = await Promise.all([candidate(request()), candidate(request())]);
    expect(results.map(item => item.status).sort()).toEqual([200, 403]);
    expect(received).toHaveLength(1);
  });

  it("storage failure prevents sends and invalidates local coverage even if the gap write fails", async () => {
    const { handle } = await admit();
    db.exec(`CREATE TRIGGER forbid_dispatch BEFORE INSERT ON inferenceAttemptEvents WHEN NEW.kind='dispatch'
      BEGIN SELECT RAISE(ABORT,'fixture storage'); END;
      CREATE TRIGGER forbid_gap BEFORE UPDATE ON inferenceCoverageEpochs WHEN NEW.gapAt IS NOT NULL
      BEGIN SELECT RAISE(ABORT,'fixture storage'); END;`);
    expect((await handle()(request())).status).toBe(503);
    db.exec("DROP TRIGGER forbid_dispatch; DROP TRIGGER forbid_gap");
    expect((await handle()(request())).status).toBe(503);
    expect(received).toHaveLength(0);
  });

  it("keeps the commitment after an interrupted socket and denies a new window without a receipt", async () => {
    const { handle } = await admit();
    reply = res => res.destroy();
    expect((await handle()(request())).status).toBe(502);
    expect(received).toHaveLength(1);
    expect(rows().at(-1).state).toBe("dispatch_possible");
    time = () => start + DAY + 100;
    expect((await handle()(request())).status).toBe(403);
    expect(received).toHaveLength(1);
  });
});
