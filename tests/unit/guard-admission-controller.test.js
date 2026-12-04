import { createServer, request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createQuotaRepository } from "@/lib/db/repos/quotaRepo.js";
import { createQuotaEnforcementRepository } from "@/lib/db/repos/quotaEnforcementRepo.js";
import { createGuardAdmissionController } from "@/lib/quota/guardAdmissionController.js";
import { createGuardPilotListener } from "@/lib/quota/guardPilotListener.js";
import { markGuardPilotDirectory } from "@/lib/quota/guardPilotFiles.js";
import { recordOpenAiGuardIssuance, readOpenAiGuardBinding } from "@/lib/quota/openAiGuardBinding.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { QUOTA_GUARD_RISK_VERSION } from "@/lib/quota/quotaGuard.js";

const START = Date.UTC(2026, 1, 3);
const DAY = 86_400_000;
const model = "fixture-model";
const profile = { model, inputPaddingPercent: 160, maxBodyBytes: 1024, maxCompletionTokens: 16 };
const resource = { organizationId: "fixture-org", groupId: "fixture-group" };
const testApiKey = { id: "fixture-provider-key-id", object: "organization.project.service_account.api_key",
  created_at: (START - 60_000) / 1000, value: "fixture-issued-value" };
const identity = { connectionId: "fixture-connection", projectId: "fixture-project", apiKey: testApiKey };
const settings = { ...resource, source: "local_only", localCap: "1000", zeroAdditionalChargesRequired: false,
  maxCollectionAgeMs: 1000, maxObservationTailMs: 1000, maxReportingLagMs: 0 };
const body = JSON.stringify({ model: "openai/" + model, messages: [{ role: "user", content: "fixture text" }],
  n: 1, stream: false, max_completion_tokens: 4 });
let dir, file, db, clock, repo, upstream, responseFor, controller, ingress, upstreamCalls;
const now = () => clock;

function listen(server) {
  return new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
}

const reply = res => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 3 } }));
};

async function setup({ proof = true, singleSubmission = false } = {}) {
  if (proof) recordOpenAiGuardIssuance(db, { ...identity, at: clock });
  controller = openController({ singleSubmission });
  ingress = createGuardPilotListener(controller, profile);
  await listen(ingress);
}

function openController(options = {}) {
  return createGuardAdmissionController({ db, connectionId: identity.connectionId, model, profile, now, timeoutMs: 1000,
    loopbackOrigin: "http://127.0.0.1:" + upstream.address().port, ...options });
}

function call(path = "/v1/chat/completions", token = "fixture-local-token") {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port: ingress.address().port, path, method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token } }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function receiptCount() {
  return db.get("SELECT count(*) AS n FROM kv WHERE scope='quotaGuardAdmission'").n;
}

beforeEach(async () => {
  controller = null;
  ingress = null;
  clock = START - 10_000;
  upstreamCalls = [];
  responseFor = reply;
  dir = mkdtempSync(join(tmpdir(), "guard-admission-"));
  file = join(dir, "data.sqlite");
  markGuardPilotDirectory(file);
  db = await openQuotaPilotWriter(file, { manageSignals: false });
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  upstream = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      upstreamCalls.push(req.url);
      responseFor(res);
    });
  });
  await listen(upstream);
  const quota = createQuotaRepository(db, { now });
  repo = createQuotaEnforcementRepository(db, { now, mode: "quota_guard" });
  quota.putOrganization({ id: resource.organizationId, provider: "openai", externalId: "fixture-external",
    credentialRef: "ref:fixture", config: { groups: [{ id: resource.groupId, limit: 2000, models: [model] }] } });
  const timestamp = new Date(clock).toISOString();
  db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
    VALUES (?,'openai','apikey',1,?,?,?)`, [identity.connectionId, JSON.stringify({ apiKey: testApiKey.value }), timestamp, timestamp]);
  quota.bindConnection({ organizationId: resource.organizationId, connectionId: identity.connectionId,
    projectId: identity.projectId, apiKeyId: testApiKey.id, validFrom: clock });
  const revision = repo.setGuardPolicy(settings);
  repo.acceptGuardRisk({ ...resource, revision, accepted: true, version: QUOTA_GUARD_RISK_VERSION, externalUnknownAccepted: true });
  repo.protectConnection(identity.connectionId);
  db.run(`INSERT INTO apiKeys(id,key,createdAt,accessRestricted,accessAllow,connectionPolicy)
    VALUES ('fixture-client','fixture-local-token',?,1,?,?)`, [timestamp, JSON.stringify(["openai/" + model]),
    JSON.stringify({ mode: "restricted", connectionIds: [identity.connectionId] })]);
});

afterEach(async () => {
  await controller?.close();
  for (const server of [ingress, upstream]) if (server) {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it("only admits the protected JSON path after UTC renewal with a receipt issued by the controller", async () => {
  await setup();
  expect(receiptCount()).toBe(0);
  expect(await call()).toBe(503);
  expect(await controller.stage(START)).toEqual({ start: START, end: START + DAY });
  expect(receiptCount()).toBe(1);
  expect(await call()).toBe(503);
  clock = START + 1;
  expect(await call("/v1/responses")).toBe(404);
  expect(await call("/v1/chat/completions", "invalid-local-token")).toBe(401);
  expect(await call()).toBe(200);
  expect(upstreamCalls).toEqual(["/v1/chat/completions"]);
  expect(db.get("SELECT state,measured FROM quotaEnforcementDecisions")).toMatchObject({ state: "measured", measured: "5" });
});

it("closes pilot ingress after the first possible submission without counting unauthenticated requests", async () => {
  await setup({ singleSubmission: true });
  await controller.stage(START);
  clock = START + 1;
  expect(await call("/v1/chat/completions", "invalid-local-token")).toBe(401);
  expect(await call()).toBe(200);
  expect(await call()).toBe(503);
  expect(upstreamCalls).toHaveLength(1);
});

it("drains admitted work and blocks all new submissions during the transition", async () => {
  await setup();
  await controller.stage(START);
  clock = START + 1;
  let release;
  let entered;
  const observed = new Promise(resolve => { entered = resolve; });
  responseFor = res => { release = () => reply(res); entered(); };
  const inflight = call();
  await observed;
  const renewed = controller.stage(START + DAY);
  expect(await call()).toBe(503);
  expect(receiptCount()).toBe(1);
  release();
  expect(await inflight).toBe(200);
  await renewed;
  expect(receiptCount()).toBe(2);
  expect(await call()).toBe(503);
  clock = START + DAY + 1;
  responseFor = reply;
  expect(await call()).toBe(200);
  expect(upstreamCalls).toHaveLength(2);
});

it("refuses unverified issuance, wrong credential pairing, and does not store secrets in evidence", async () => {
  await setup({ proof: false });
  expect(() => recordOpenAiGuardIssuance(db, { ...identity, apiKey: { ...testApiKey, value: "wrong" }, at: clock }))
    .toThrow("openai_issuance_evidence_invalid");
  expect(readOpenAiGuardBinding(db, { connectionId: identity.connectionId, model, at: clock }).status).toBe("configured");
  await expect(controller.stage(START)).rejects.toThrow("admission_binding_unverified");
  expect(receiptCount()).toBe(0);
  recordOpenAiGuardIssuance(db, { ...identity, at: clock });
  expect(db.get("SELECT value FROM kv WHERE scope='quotaGuardOpenAiIssuance'").value).not.toContain(testApiKey.value);
  expect(upstreamCalls).toEqual([]);
});

it("does not issue a receipt if the credential expires at the UTC boundary", async () => {
  await setup({ proof: false });
  recordOpenAiGuardIssuance(db, { ...identity, at: clock, apiKey: { ...testApiKey, expires_at: START / 1000 } });
  await expect(controller.stage(START)).rejects.toThrow("admission_binding_expires_before_window");
  clock = START + 1;
  expect(await call()).toBe(503);
  expect(receiptCount()).toBe(0);
  expect(upstreamCalls).toEqual([]);
});

it("rejects competing owners and refuses to reuse a receipt after process restart", async () => {
  await setup();
  await controller.stage(START);
  expect(() => openController()).toThrow(/EEXIST/);
  await controller.close();
  db.close();
  db = await openQuotaPilotWriter(file, { manageSignals: false });
  controller = openController();
  clock = START + 1;
  await expect(controller.stage(START)).rejects.toThrow("admission_requires_next_utc_window");
  expect((await controller.handle(new Request("http://localhost/v1/chat/completions", { method: "POST" }))).status).toBe(503);
  expect(upstreamCalls).toEqual([]);
});

it.each(["inventory", "policy", "duplicate", "coverage", "utc"])("invalidates admission after %s changes", async cause => {
  await setup();
  await controller.stage(START);
  clock = START + 1;
  if (cause === "policy") repo.setGuardPolicy({ ...settings, localCap: "999" });
  if (cause === "inventory") db.run("UPDATE providerConnections SET updatedAt=? WHERE id=?",
    [new Date(clock).toISOString(), identity.connectionId]);
  if (cause === "duplicate") db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
    VALUES ('duplicate','openai-compatible-fixture','apikey',0,?,'fixture','fixture')`,
  [JSON.stringify({ apiKey: testApiKey.value })]);
  if (cause === "coverage") db.run("UPDATE inferenceCoverageEpochs SET gapAt=?,closedAt=?,gapReason='storage_failure'", [clock, clock]);
  if (cause === "utc") clock += DAY;
  expect(await call()).toBe(503);
  expect(upstreamCalls).toEqual([]);
});

it("emits no receipt when persistence fails and does not replay on redirect after admission", async () => {
  await setup();
  db.exec(`CREATE TRIGGER forbid_receipt BEFORE INSERT ON kv WHEN NEW.scope='quotaGuardAdmission'
    BEGIN SELECT raise(ABORT,'fixture-storage'); END`);
  await expect(controller.stage(START)).rejects.toThrow("fixture-storage");
  expect(receiptCount()).toBe(0);
  expect(db.get("SELECT count(*) AS n FROM inferenceCoverageEpochs").n).toBe(0);
  db.exec("DROP TRIGGER forbid_receipt");
  await controller.stage(START);
  clock = START + 1;
  responseFor = res => { res.writeHead(307, { location: "/forbidden" }); res.end(); };
  expect(await call()).toBe(502);
  expect(upstreamCalls).toEqual(["/v1/chat/completions"]);
  expect(db.get("SELECT state FROM quotaEnforcementDecisions").state).toBe("dispatch_possible");
  await expect(controller.stage(START + DAY)).rejects.toThrow("admission_previous_commitments_unresolved");
  expect(receiptCount()).toBe(1);
});
