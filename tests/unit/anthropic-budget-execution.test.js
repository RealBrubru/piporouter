import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ANTHROPIC_BUDGET_LIVE_EPOCH, ANTHROPIC_BUDGET_LOOPBACK_EPOCH, BUDGET_EXECUTION_RISK_VERSION } from "@/lib/budget/budgetExecutionConstants.js";
import { createBudgetExecutionBindings } from "@/lib/budget/budgetSimulationBindings.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { markGuardPilotDirectory } from "@/lib/quota/guardPilotFiles.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { ANTHROPIC_COUNTED_MODEL, ANTHROPIC_PILOT_PROMPT, anthropicPilotWire,
  anthropicReviewedRates, anthropicWireDigest } from "@/lib/anthropic/countedPilot.js";
import { isAnthropicAdminKey, isAnthropicDeveloperCredential } from "@/lib/anthropic/analyticsClient.js";
import { ANTHROPIC_PILOT_SCOPE, eligibleAnthropicPilotFollowup, reconcileAnthropicPilotRejection } from "@/lib/anthropic/rejectedPilot.js";
import { createAnthropicPilotVerifier } from "@/lib/anthropic/pilotVerifier.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { readSmartRouterPreferences, writeSmartRouterPreferences } from "@/lib/routing/smartRouterPreferences.js";

const connectionId = "10000000-0000-4000-8000-000000000001";
const organizationId = "00000000-0000-4000-8000-000000000002";
const workspaceId = "wrkspc_fixture";
let model;
const sonnet = "claude-sonnet-5-6";
const proofKey = Buffer.alloc(32, 12);
const localKey = "pr-protected-" + "a".repeat(64);
const developerKey = "opaque.fixture+developer/only";
const scopeId = ANTHROPIC_PILOT_SCOPE;
const route = { organizationId, workspaceId, revision: "r1" };
let rates;
const sonnetRates = { input: "2", cachedInput: "0.10", cacheWrite: "2.50", cacheWrite1h: "4", output: "10", reasoning: "10" };
const measured = { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 8, cache_creation_input_tokens: 5,
  cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 }, output_tokens_details: { thinking_tokens: 2 },
  inference_geo: "global", speed: "standard", service_tier: "standard" };
const reply = { id: "msg_fixture", model: sonnet, type: "message", role: "assistant", stop_reason: "end_turn",
  content: [{ type: "thinking", signature: "fixture-signature" }, { type: "text", text: "OK" }], usage: measured };

let folder, db, gateway, upstream, clock, received, result, status, stall, responseWorkspace, isolated;
const now = () => clock;
const request = (body = {}, signal) => new Request("http://127.0.0.1/v1/chat/completions", {
  method: "POST", signal, headers: { authorization: "Bearer " + localKey, "content-type": "application/json" },
  body: JSON.stringify({ model: "anthropic/" + model, messages: [{ role: "user", content: model === ANTHROPIC_COUNTED_MODEL ? ANTHROPIC_PILOT_PROMPT : "Return OK" }], max_completion_tokens: 32, ...body }),
});
const commitments = () => db.all("SELECT reserved, measured, state FROM budgetCommitments ORDER BY rowid");
const attempts = () => db.all("SELECT state, outcome, dispatchAt, provider FROM inferenceAttempts ORDER BY rowid");
let repo, bindings;

async function start({ verify, loopback = true, timeoutMs = 1000, daily = "8000640000", provisionOnly = false, ...flags } = {}) {
  const date = new Date(clock).toISOString();
  db.run("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES (?,'anthropic','apikey',1,?,?,?)",
    [connectionId, JSON.stringify({ apiKey: developerKey }), date, date]);
  db.run("INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy) VALUES ('pilot',?,1,?,1,?,?)",
    [localKey, date, JSON.stringify(["anthropic/" + model]), JSON.stringify({ mode: "restricted", connectionIds: [connectionId] })]);
  db.run("INSERT INTO kv(scope,key,value) VALUES ('budgetExecutionPilot','listener',?)",
    [JSON.stringify({ provider: "anthropic", model, connectionIds: [connectionId] })]);
  repo.savePolicy({ scopeId, revision: "p1", mode: "fixed_daily", dailyLimit: daily, monthlyLimit: "25000000000",
    currency: "USD", timeZone: "UTC", eligibleWeekdays: [0,1,2,3,4,5,6], zeroAdditionalChargesRequired: false });
  repo.saveTariff({ scopeId, provider: "anthropic", model, revision: "t1", currency: "USD", priceKind: "standard", rates });
  bindings.enable({ connectionId, scopeId, model, enabled: true, riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION,
    route, profile: { inputPaddingPercent: 100, maxBodyBytes: 4096, maxCompletionTokens: 32 } });
  writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), strategy: "priority_order",
    allowColdStart: true, allowedModes: ["budget_manager"], allowMonetarySpend: true, ...flags });
  if (!provisionOnly) await openTestGateway({ verify, loopback, timeoutMs });
}

async function openTestGateway({ verify, loopback = true, timeoutMs = 1000, anthropicFollowupAttemptId, anthropicManualPilot, conventionalCredentialInventory } = {}) {
  const current = () => ({ organizationId, workspaceId, model, rates, maxInputTokens: model === sonnet ? 1_000_000 : 200_000, maxOutputTokens: 128000,
    observedAt: clock, validUntil: clock + 60_000 });
  gateway = await createProtectedGateway({ db, conventionalDb: anthropicManualPilot ? undefined : isolated, anthropicManualPilot, conventionalCredentialInventory, mode: "budget_manager", expectedKeyId: "pilot",
    budgetProofKey: proofKey, now, timeoutMs, anthropicFollowupAttemptId, loopbackOrigin: loopback ? "http://127.0.0.1:" + upstream.address().port : undefined,
    verifyAnthropicConsole: async values => {
      expect(values.apiKey).toBe(developerKey);
      expect(values.route).toEqual(route);
      return verify ? verify(current(), values) : current();
    } });
}

beforeEach(async () => {
  gateway = null;
  model = sonnet;
  rates = sonnetRates;
  folder = await mkdtemp(join(tmpdir(), "anthropic-protected-"));
  const file = join(folder, "fixture.sqlite");
  markGuardPilotDirectory(file);
  db = await openQuotaPilotWriter(file, { manageSignals: false });
  for (const item of MIGRATIONS) db.transaction(() => item.up(db));
  isolated = { all: () => [] };
  clock = Date.UTC(2026, 11, 28, 18);
  repo = createBudgetReservationRepository(db, { now });
  bindings = createBudgetExecutionBindings(db, { provider: "anthropic", proofKey, now });
  received = [];
  result = reply;
  status = 200;
  stall = false;
  responseWorkspace = workspaceId;
  upstream = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    received.push({ path: req.url, method: req.method, headers: req.headers, body, ledger: commitments() });
    if (stall) return;
    res.writeHead(status, { "content-type": "application/json", "request-id": "req_fixture",
      "anthropic-organization-id": organizationId, "anthropic-workspace-id": responseWorkspace });
    res.end(JSON.stringify(result));
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
});

afterEach(async () => {
  await gateway?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  db.close();
  await rm(folder, { force: true, recursive: true });
});

it("writes the barrier before the single Messages POST and settles distinct cache TTLs and thinking in nano-USD", async () => {
  await start();
  const response = await gateway.handle(request());
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get("x-piporouter-protected-provider")).toBe("anthropic");
  expect(await response.json()).toMatchObject({ model, choices: [{ message: { content: "OK" } }],
    usage: { prompt_tokens: 25, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } });
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ path: "/v1/messages", method: "POST", ledger: [{ reserved: "4000320000", state: "dispatch_possible" }],
    headers: { "x-api-key": developerKey, "anthropic-version": "2026-10-21", "accept-encoding": "identity" },
    body: { model, max_tokens: 32, stream: false, service_tier: "standard_only", inference_geo: "global",
      thinking: { type: "adaptive", display: "omitted" }, output_config: { effort: "low" } } });
  expect(received[0].body.fallbacks).toBeUndefined();
  expect(received[0].headers.authorization).toBeUndefined();
  expect(commitments()).toEqual([{ reserved: "4000320000", measured: "81800", state: "measured" }]);
  expect(attempts()).toMatchObject([{ provider: "anthropic", state: "closed", outcome: "completed" }]);
  expect(db.all("SELECT details FROM inferenceAttemptEvents WHERE kind='acknowledge'").map(row => JSON.parse(row.details)))
    .toMatchObject([{ transportReceipt: { requestId: "req_fixture", messageId: "msg_fixture", organizationId, workspaceId } }]);
});

it("refuses when the published hard bound exceeds the daily budget", async () => {
  await start({ daily: "4000000000" });
  expect((await gateway.handle(request())).status).toBe(403);
  expect(received).toHaveLength(0);
  expect(commitments()).toHaveLength(0);
});

it.each([
  { max_completion_tokens: 33 }, { stream: true }, { tools: [] }, { fallbacks: [] },
  { messages: [{ role: "assistant", content: "unbound history" }, { role: "user", content: "OK" }] },
])("refuses unsupported shape %o before attempting transport", async body => {
  await start();
  expect((await gateway.handle(request(body))).status).toBe(403);
  expect(received).toHaveLength(0);
});

it.each(["expired", "scope", "tariff", "consent", "rotation", "model-limit"])("revalidates %s before any provider send", async change => {
  await start({ verify: evidence => {
    if (change === "expired") evidence.validUntil = clock;
    if (change === "scope") evidence.workspaceId = "wrkspc_other";
    if (change === "tariff") repo.saveTariff({ scopeId, provider: "anthropic", model, revision: "t2", currency: "USD", priceKind: "standard", rates });
    if (change === "consent") bindings.revoke(connectionId, model);
    if (change === "rotation") db.run("UPDATE providerConnections SET data=? WHERE id=?",
      [JSON.stringify({ apiKey: developerKey + "-rotated" }), connectionId]);
    if (change === "model-limit") evidence.maxOutputTokens = 31;
    return evidence;
  } });
  expect((await gateway.handle(request())).status).toBe(403);
  expect(received).toHaveLength(0);
  expect(commitments()).toHaveLength(0);
});

it.each(["timeout", "cancelled", "429", "redirect", "missing usage", "cache mismatch", "response scope"])(
  "keeps exposure for %s after possible send without retry or fallback", async condition => {
    await start({ timeoutMs: condition === "timeout" ? 70 : 1000 });
    const abort = new AbortController();
    if (["timeout", "cancelled"].includes(condition)) stall = true;
    if (condition === "cancelled") upstream.once("request", () => setTimeout(() => abort.abort(), 30));
    if (condition === "429") status = 429;
    if (condition === "redirect") status = 302;
    if (condition === "missing usage") result = { ...reply, usage: null };
    if (condition === "cache mismatch") result = { ...reply, usage: { ...measured, cache_creation_input_tokens: 9 } };
    if (condition === "response scope") responseWorkspace = "wrkspc_other";
    await gateway.handle(request({}, abort.signal));
    expect(received).toHaveLength(1);
    expect(commitments()).toMatchObject([{ measured: null, state: "dispatch_possible" }]);
    expect(attempts()[0].dispatchAt).not.toBeNull();
    if (stall) expect(attempts()[0]).toMatchObject({ state: "uncertain", outcome: condition });
    const next = await gateway.handle(request());
    expect(await next.json()).toMatchObject({ error: { code: "anthropic_commitment_unresolved" } });
    expect(received).toHaveLength(1);
  },
);

it("does not authorize a second concurrent send against one full reservation", async () => {
  await start({ daily: "4000320000", timeoutMs: 150 });
  stall = true;
  const entered = once(upstream, "request");
  const first = gateway.handle(request());
  await entered;
  expect((await gateway.handle(request())).status).toBe(403);
  await first;
  expect(received).toHaveLength(1);
});

it("does not settle two local attempts for the same provider receipt", async () => {
  await start();
  expect((await gateway.handle(request())).status).toBe(200);
  expect((await gateway.handle(request())).status).toBe(200);
  expect(received).toHaveLength(2);
  expect(commitments().map(item => item.state)).toEqual(["measured", "dispatch_possible"]);
});

it("fails closed when started without loopback", async () => {
  await expect(start({ loopback: false })).rejects.toThrow(/requires one isolated loopback connection/);
  expect(received).toHaveLength(0);
});

it("accounts a truncated response with usage higher than the output parameter without adding thinking twice", async () => {
  await start();
  result = { ...reply, stop_reason: "max_tokens", usage: { ...measured, output_tokens: 33 } };
  const response = await gateway.handle(request());
  expect(await response.json()).toMatchObject({ choices: [{ finish_reason: "length" }],
    usage: { completion_tokens: 33, completion_tokens_details: { reasoning_tokens: 2 } } });
  expect(commitments()).toEqual([{ reserved: "4000320000", measured: "371800", state: "measured" }]);
});

it("a cancelled client cannot reserve or send before dispatch", async () => {
  await start();
  const response = await gateway.handle(request({}, AbortSignal.abort()));
  expect(response.status).toBe(499);
  expect(received).toHaveLength(0);
  expect(attempts()).toHaveLength(0);
});

it.each(["evidence expiry", "policy change", "UTC rollover"])("releases only a provably unsent reservation on %s after reserve", async change => {
  await start();
  const run = db.run.bind(db);
  db.run = (sql, params) => {
    const result = run(sql, params);
    if (!sql.includes("INSERT INTO budgetCommitments")) return result;
    if (change === "evidence expiry") clock += 60_000;
    if (change === "UTC rollover") clock = Date.UTC(2026, 11, 29);
    if (change === "policy change") {
      const settings = { ...readSmartRouterPreferences(db), allowMonetarySpend: false,
        revision: "00000000-0000-4000-8000-000000000005" };
      run("UPDATE kv SET value=? WHERE scope='smartRouter' AND key='preferences'", [JSON.stringify(settings)]);
    }
    return result;
  };
  const response = await gateway.handle(request());
  expect(response.status, await response.clone().text()).toBe(403);
  expect(received).toHaveLength(0);
  expect(commitments()).toMatchObject([{ state: "released", measured: null }]);
  expect(attempts()).toMatchObject([{ state: "not_sent", dispatchAt: null }]);
});

function haikuReply() {
  model = ANTHROPIC_COUNTED_MODEL;
  rates = anthropicReviewedRates(model);
  result = { ...reply, model, content: [{ type: "text", text: "OK" }], usage: {
    ...measured, inference_geo: null, output_tokens_details: { thinking_tokens: 0 },
  } };
}
const countEvidence = (evidence, values, count = 9) => ({ ...evidence, inputTokenCount: count,
  wireDigest: anthropicWireDigest(values.wire) });

it("reserves and settles a counted Haiku request once over the protected gateway", async () => {
  haikuReply();
  await start({ daily: "1000000", verify: countEvidence });
  const response = await gateway.handle(request());
  expect(response.status, await response.clone().text()).toBe(200);
  expect(received[0].body).toEqual({
    model: ANTHROPIC_COUNTED_MODEL, messages: [{ role: "user", content: ANTHROPIC_PILOT_PROMPT }],
    max_tokens: 32, stream: false, service_tier: "standard_only", thinking: { type: "disabled" },
  });
  expect(received[0].ledger).toMatchObject([{ reserved: "672000", state: "dispatch_possible" }]);
  expect(commitments()).toEqual([{ reserved: "672000", measured: "41300", state: "measured" }]);
  const next = await gateway.handle(request());
  expect(await next.json()).toMatchObject({ error: { code: "anthropic_pilot_submission_used" } });
  expect(received).toHaveLength(1);
});

it("settles sparse no-cache Haiku usage independently of the pilot's exact text check", async () => {
  haikuReply();
  result.content = [{ type: "text", text: "OK." }];
  result.usage = { input_tokens: 11, output_tokens: 2, cache_read_input_tokens: null };
  await start({ daily: "1000000", verify: countEvidence });
  const response = await gateway.handle(request());
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.choices[0].message.content).toBe("OK.");
  expect(body.usage).toMatchObject({ prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 });
  expect(commitments()).toEqual([{ reserved: "672000", measured: "21000", state: "measured" }]);
  expect(JSON.parse(db.get("SELECT details FROM inferenceAttemptEvents WHERE kind='acknowledge'").details)
    .transportReceipt.usageCheck).toBe("complete");
});

it.each([
  ["missing usage", undefined, "missing_usage"],
  ["missing output", { input_tokens: 11 }, "incomplete_token_breakdown"],
  ["ambiguous cache", { input_tokens: 11, output_tokens: 2, cache_read_input_tokens: 4 }, "incomplete_token_breakdown"],
  ["different tier", { input_tokens: 11, output_tokens: 2, service_tier: "priority" }, "outside_reviewed_tariff"],
])("records %s without settling missing or conflicting usage", async (_, usage, usageCheck) => {
  haikuReply();
  result.usage = usage;
  await start({ daily: "1000000", verify: countEvidence });
  expect((await gateway.handle(request())).status).toBe(200);
  expect(JSON.parse(db.get("SELECT details FROM inferenceAttemptEvents WHERE kind='acknowledge'").details)
    .transportReceipt.usageCheck).toBe(usageCheck);
  expect(commitments()).toEqual([{ reserved: "672000", measured: null, state: "dispatch_possible" }]);
});

it.each(["thinking", "redacted_thinking"])("refuses counted Haiku %s even without a thinking token counter", async type => {
  haikuReply();
  result.content.unshift({ type });
  delete result.usage.output_tokens_details;
  await start({ daily: "1000000", verify: countEvidence });
  expect((await gateway.handle(request())).status).toBe(502);
  expect(JSON.parse(db.get("SELECT details FROM inferenceAttemptEvents WHERE kind='acknowledge'").details)
    .transportReceipt.usageCheck).toBe("unexpected_thinking");
  expect(db.get("SELECT count(*) n FROM inferenceAttemptEvents WHERE kind='usage'").n).toBe(0);
  expect(commitments()).toEqual([{ reserved: "672000", measured: null, state: "dispatch_possible" }]);
});

it.each(["missing", "malformed", "expired", "overlapping"])("refuses a native Haiku %s credential inventory", async kind => {
  haikuReply();
  await start({ provisionOnly: true });
  const inventory = { observedAt: clock, fingerprints: [] };
  if (kind === "malformed") inventory.fingerprints = ["not-a-digest"];
  if (kind === "expired") inventory.observedAt -= 60_000;
  if (kind === "overlapping") inventory.fingerprints = [createHash("sha256").update(developerKey).digest("hex")];
  await expect(openTestGateway({ loopback: false, anthropicManualPilot: true,
    conventionalCredentialInventory: kind === "missing" ? undefined : inventory })).rejects.toThrow(
    kind === "overlapping" ? "inventories overlap" : "requires a current conventional credential inventory");
});

it("closes native Haiku admission when the inventory expires after reservation without a conventional DB", async () => {
  haikuReply();
  await start({ provisionOnly: true, daily: "1000000" });
  await openTestGateway({ loopback: false, anthropicManualPilot: true, verify: countEvidence,
    conventionalCredentialInventory: { observedAt: clock - 1000, fingerprints: [] } });
  const run = db.run.bind(db);
  db.run = (sql, params) => {
    const result = run(sql, params);
    if (sql.includes("INSERT INTO budgetCommitments")) clock += 59_000;
    return result;
  };
  expect((await gateway.handle(request())).status).toBe(403);
  expect(attempts()).toMatchObject([{ state: "not_sent", dispatchAt: null }]);
  expect(commitments()).toMatchObject([{ state: "released" }]);
  expect(received).toHaveLength(0);
});

it("refuses native Sonnet even with a current isolated inventory", async () => {
  await start({ provisionOnly: true });
  await expect(openTestGateway({ loopback: false, anthropicManualPilot: true,
    conventionalCredentialInventory: { observedAt: clock, fingerprints: [] } })).rejects.toThrow("loopback");
});

it("keeps a rejected Haiku dispatch unresolved and records only allowlisted upstream diagnostics", async () => {
  haikuReply();
  status = 400;
  const privateText = "fixture private prompt and token";
  result = { type: "error", error: { type: "invalid_request_error",
    message: "This model does not support inference_geo. " + privateText, details: { debug: privateText } } };
  await start({ daily: "1000000", verify: countEvidence });
  const response = await gateway.handle(request());
  expect(response.status).toBe(400);
  const body = await response.text();
  expect(body).not.toContain(privateText);
  const info = { type: "invalid_request_error", reason: "unsupported_inference_geography" };
  expect(JSON.parse(body)).toMatchObject({ error: { code: "anthropic_upstream_error",
    upstream: { ...info, description: "This model does not support the inference_geo request field." } } });
  const { details } = db.get("SELECT details FROM inferenceAttemptEvents WHERE kind='acknowledge'");
  expect(details).not.toContain(privateText);
  expect(JSON.parse(details)).toMatchObject({ httpStatus: 400, transportReceipt: { requestId: "req_fixture", upstreamError: info } });
  expect(attempts()).toMatchObject([{ state: "closed", outcome: "provider_error" }]);
  expect(commitments()).toEqual([{ reserved: "672000", measured: null, state: "dispatch_possible" }]);
  const second = await gateway.handle(request());
  expect(await second.json()).toMatchObject({ error: { code: "anthropic_pilot_submission_used" } });
  expect(received).toHaveLength(1);
});

it("does not settle Haiku usage when the response reports a different inference geography", async () => {
  haikuReply();
  result.usage.inference_geo = "us";
  await start({ daily: "1000000", verify: countEvidence });
  const response = await gateway.handle(request());
  expect(response.status).toBe(200);
  expect((await response.json()).usage).toBeNull();
  expect(commitments()).toEqual([{ reserved: "672000", measured: null, state: "dispatch_possible" }]);
});

async function rejectedEvidence({ legacy = false } = {}) {
  haikuReply();
  status = 400;
  result = { type: "error", error: { type: "invalid_request_error", message: "fixture validation rejection" } };
  await start({ daily: "1000000", verify: countEvidence });
  repo.configureDailySubmissionLimit(scopeId, 1);
  expect((await gateway.handle(request())).status).toBe(400);
  await gateway.close();
  gateway = null;
  const { attemptId, estimateInput } = db.get("SELECT attemptId, estimateInput FROM budgetCommitments");
  const { priceEvidence } = JSON.parse(estimateInput);
  const { thinking, ...wire } = anthropicPilotWire();
  const wireDigest = anthropicWireDigest(JSON.stringify(legacy ? { ...wire, inference_geo: "global", thinking } : { ...wire, thinking }));
  if (legacy) db.run(`UPDATE inferenceAttemptEvents SET details=json_remove(details,'$.transportReceipt.upstreamError')
    WHERE attemptId=? AND kind='acknowledge'`, [attemptId]);
  const evidence = { attemptId, now,
    result: { wireDigest, status: 400, requestId: "req_fixture", responseWasOK: false, errorCode: "anthropic_upstream_error",
      selectedModel: model, tariffRevision: "t1", returnedModel: null, possibleSubmissions: 1, measuredUsage: null,
      creditsConsumed: null, providerBilledNanoUsd: null, commitment: { state: "dispatch_possible", reserved: "672000", measured: null } },
    preflight: { wireDigest, model, tariffRevision: "t1", expectedReservationNanoUsd: "672000", organizationId, workspaceId,
      observedAt: priceEvidence.observedAt, validUntil: priceEvidence.validUntil } };
  return evidence;
}

it("reconciles the original Haiku rejection idempotently and allows only one follow-up in a new UTC day on the same ledger", async () => {
  const evidence = await rejectedEvidence({ legacy: true });
  const events = db.all("SELECT * FROM inferenceAttemptEvents");
  expect(reconcileAnthropicPilotRejection(db, evidence).state).toBe("unresolved");
  db.run("UPDATE inferenceCoverageEpochs SET instrumentationVersion=?", [ANTHROPIC_BUDGET_LIVE_EPOCH]);
  const release = reconcileAnthropicPilotRejection(db, evidence);
  expect(release).toMatchObject({ state: "released", replay: false, audit: { releasedNanoUsd: "672000",
    basis: "documented_invalid_haiku_wire", measuredUsage: null, providerReportedCharge: null } });
  expect(reconcileAnthropicPilotRejection(db, evidence)).toEqual({ ...release, replay: true });
  expect(db.all("SELECT * FROM inferenceAttemptEvents")).toEqual(events);
  expect(db.get("SELECT count(*) AS n FROM kv WHERE scope='anthropicPilotRejections'").n).toBe(1);
  expect(commitments()).toEqual([{ reserved: "672000", measured: null, state: "provider_rejected" }]);
  expect(repo.inspect(scopeId).submissions).toMatchObject({ used: 1, limit: 1 });
  expect(eligibleAnthropicPilotFollowup(db, evidence.attemptId, clock)).toBe(false);
  clock = Date.UTC(2026, 11, 29);
  expect(eligibleAnthropicPilotFollowup(db, evidence.attemptId, clock)).toBe(true);
  db.run("UPDATE inferenceCoverageEpochs SET instrumentationVersion=?", [ANTHROPIC_BUDGET_LOOPBACK_EPOCH]);
  haikuReply();
  status = 200;
  await openTestGateway({ verify: countEvidence, anthropicFollowupAttemptId: evidence.attemptId });
  expect((await gateway.handle(request())).status).toBe(200);
  expect(commitments()).toEqual([{ reserved: "672000", measured: null, state: "provider_rejected" },
    { reserved: "672000", measured: "41300", state: "measured" }]);
  expect((await gateway.handle(request())).status).toBe(403);
  expect(received).toHaveLength(2);
});

it.each(["local error", "timeout", "ambiguous receipt", "possible charge", "different wire", "billing error"])(
  "keeps the monetary commitment for %s", async kind => {
    const evidence = await rejectedEvidence();
    db.run("UPDATE inferenceCoverageEpochs SET instrumentationVersion=?", [ANTHROPIC_BUDGET_LIVE_EPOCH]);
    if (kind === "local error") db.run("DELETE FROM inferenceAttemptEvents WHERE kind='acknowledge'");
    if (kind === "timeout") db.run("UPDATE inferenceAttempts SET state='uncertain',outcome='timeout'");
    if (kind === "ambiguous receipt") db.run(`UPDATE inferenceAttemptEvents
      SET details=json_remove(details,'$.transportReceipt.workspaceId') WHERE kind='acknowledge'`);
    if (kind === "possible charge") evidence.result.providerBilledNanoUsd = "1";
    if (kind === "different wire") evidence.preflight.wireDigest = "0".repeat(64);
    if (kind === "billing error") db.run(`UPDATE inferenceAttemptEvents
      SET details=json_set(details,'$.transportReceipt.upstreamError.type','billing_error') WHERE kind='acknowledge'`);
    expect(reconcileAnthropicPilotRejection(db, evidence).state).toBe("unresolved");
    expect(commitments()).toEqual([{ reserved: "672000", measured: null, state: "dispatch_possible" }]);
    expect(db.get("SELECT count(*) AS n FROM kv WHERE scope='anthropicPilotRejections'").n).toBe(0);
  },
);

it.each(["digest", "count", "body"])("refuses a mismatched %s before dispatching counted Haiku", async mismatch => {
  haikuReply();
  await start({ daily: "1000000", verify: (evidence, values) => ({
    ...countEvidence(evidence, values, mismatch === "count" ? 65 : 9),
    ...(mismatch === "digest" && { wireDigest: "unexpected" }),
  }) });
  const response = await gateway.handle(request(mismatch === "body" ? { messages: [{ role: "user", content: "Other" }] } : {}));
  expect(response.status).toBe(403);
  expect(received).toHaveLength(0);
});

it("checks opaque developer key transport safety without treating it as provider authentication", () => {
  expect(isAnthropicDeveloperCredential(developerKey)).toBe(true);
  expect(isAnthropicDeveloperCredential("sk-ant-api" + "_legacy_fixture")).toBe(true);
  expect(isAnthropicDeveloperCredential("x".repeat(4095))).toBe(true);
  const admin = "sk-ant-admin" + "_fixture_only_012345";
  expect(isAnthropicAdminKey(admin)).toBe(true);
  expect(isAnthropicAdminKey(developerKey)).toBe(false);
  for (const invalid of [null, "", "fixture key", "fixture\n", "fixture\x00", "fixtureé", "x".repeat(4096), admin]) {
    expect(isAnthropicDeveloperCredential(invalid)).toBe(false);
  }
});

it("verifies the developer scope and counts only the fixed body without calling Messages", async () => {
  const approval = { organizationId, workspaceId, billingMode: "prepaid", autoReload: false,
    balanceNanoUsd: "5000000000", confirmedAt: clock };
  const headers = { "anthropic-organization-id": organizationId, "anthropic-workspace-id": workspaceId };
  const observed = [];
  let countResponse;
  const verify = createAnthropicPilotVerifier({ approval, now, fetcher: async (url, options) => {
    const path = new URL(url).pathname;
    expect(new URL(url).origin).toBe("https://api.anthropic.com");
    expect(options.headers["x-api-key"]).toBe(developerKey);
    expect(options.redirect).toBe("error");
    observed.push([path, options.method]);
    if (path === "/v1/organizations/me") return Response.json({ type: "organization", id: organizationId });
    if (path === "/v1/models/" + ANTHROPIC_COUNTED_MODEL) return Response.json({ type: "model", id: ANTHROPIC_COUNTED_MODEL,
      lifecycle: "active", max_input_tokens: 200_000, max_tokens: 64000 }, { headers });
    expect(path).toBe("/v1/messages/count_tokens");
    expect(JSON.parse(options.body)).toEqual({ model: ANTHROPIC_COUNTED_MODEL, messages: anthropicPilotWire().messages,
      thinking: { type: "disabled" } });
    return countResponse ?? Response.json({ input_tokens: 11 }, { headers });
  } });
  const input = { apiKey: developerKey, model: ANTHROPIC_COUNTED_MODEL, route, wire: JSON.stringify(anthropicPilotWire()) };
  await expect(verify(input)).resolves.toMatchObject({ inputTokenCount: 11, wireDigest: anthropicWireDigest(input.wire) });
  expect(observed).toEqual([["/v1/organizations/me", "GET"], ["/v1/models/" + ANTHROPIC_COUNTED_MODEL, "GET"],
    ["/v1/messages/count_tokens", "POST"]]);
  observed.length = 0;
  await expect(verify({ ...input, apiKey: "sk-ant-admin" + "_fixture_only_012345" }))
    .rejects.toThrow("anthropic_preflight_invalid_developer_credential");
  expect(observed).toHaveLength(0);
  countResponse = Response.json({ error: "fixture provider denial" }, { status: 403 });
  await expect(verify(input)).rejects.toThrow("anthropic_preflight_credential_refused");
  countResponse = Response.json({ input_tokens: 11 }, { headers: { ...headers, "anthropic-workspace-id": "wrkspc_wrong" } });
  await expect(verify(input)).rejects.toThrow("anthropic_preflight_count_unverified");

  observed.length = 0;
  clock += 15 * 60_000;
  await expect(verify(input)).rejects.toThrow("anthropic_preflight_approval_required");
  expect(observed).toHaveLength(0);
});
