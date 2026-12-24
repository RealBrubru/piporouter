import liveMetadata from "../fixtures/gemini-live-metadata.json";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BUDGET_EXECUTION_RISK_VERSION } from "@/lib/budget/budgetExecutionConstants.js";
import { createBudgetExecutionBindings } from "@/lib/budget/budgetSimulationBindings.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { createOpenRouterEvidenceStore } from "@/lib/openrouter/budgetProvider.js";
import { createGeminiBudgetProvider } from "@/lib/gemini/budgetProvider.js";
import { createGeminiProjectVerifier, lookupGeminiKey } from "@/lib/gemini/projectVerifier.js";
import { createGeminiProjectResources } from "@/lib/gemini/projectResources.js";
import { createGuardPilotListener } from "@/lib/quota/guardPilotListener.js";
import { markGuardPilotDirectory } from "@/lib/quota/guardPilotFiles.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { routeProtectedGatewayRequest } from "@/lib/routing/protectedGatewayRuntime.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { readSmartRouterPreferences, writeSmartRouterPreferences } from "@/lib/routing/smartRouterPreferences.js";

const model = "gemini-fixture-001";
const projectNumber = "12345678901";
const parent = "projects/" + projectNumber;
const name = parent + "/locations/global/keys/fixture";
const projectId = "fixture-private-project";
const id = "10000000-0000-4000-8000-000000000001";
const apiKey = "fixture-gemini-placeholder";
const localKey = "pr-protected-" + "a".repeat(64);
const proofKey = Buffer.alloc(32, 12);
const scopeId = "gemini-test";
const rates = { input: "0", output: "0", reasoning: "0", cacheWrite: "0", cachedInput: "0" };
const policy = { scopeId, revision: "p1", mode: "fixed_daily", dailyLimit: "1000000", monthlyLimit: "10000000", currency: "USD",
  timeZone: "UTC", eligibleWeekdays: [0,1,2,3,4,5,6], zeroAdditionalChargesRequired: false };
const listing = { name: "models/" + model, supportedGenerationMethods: ["generateContent"], inputTokenLimit: 8192, outputTokenLimit: 256 };
const usageMetadata = { promptTokenCount: 12, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 18 };
const good = { modelVersion: model, usageMetadata,
  candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "OK" }] } }] };
const req = body => new Request("http://127.0.0.1/v1/chat/completions", { method: "POST",
  headers: { authorization: "Bearer " + localKey, "content-type": "application/json" },
  body: JSON.stringify({ model: "gemini/" + model, messages: [{ role: "user", content: "Return OK" }], max_completion_tokens: 32, ...body }) });
let folder, db, conventional, gateway, upstream, clock, response, status, sent, repo, resources, bindings, syntheticReply;
const now = () => clock;
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

function verifier({ billingEnabled = false, billingAccountName, alias = parent, serviceAccountEmail, advance = 0,
  billingCode = 200, serviceAccount = liveMetadata.account, listed = listing, targets = [{ service: "generativelanguage.googleapis.com" }] } = {}) {
  return createGeminiProjectVerifier({ now,
    readToken: () => "fixture-oauth-bearer",
    lookup: async (key, token) => {
      expect(key).toBe(apiKey);
      expect(token).toBe("fixture-oauth-bearer");
      return { parent: alias, name };
    },
    fetcher: async (url, init) => {
      expect(url).not.toContain(apiKey);
      expect(init.redirect).toBe("error");
      if (url.includes("generativelanguage")) {
        expect(init.headers["x-goog-api-key"]).toBe(apiKey);
        expect(init.headers.authorization).toBeUndefined();
        return Response.json(listed);
      }
      expect(init.headers.authorization).toBe("Bearer fixture-oauth-bearer");
      if (url.includes("cloudresourcemanager")) return Response.json({ name: parent, state: "ACTIVE", projectId });
      if (url.includes("apikeys")) return Response.json({ name, serviceAccountEmail, restrictions: { apiTargets: targets } });
      if (url.startsWith("https://iam.googleapis.com/")) {
        expect(decodeURIComponent(url)).toBe("https://iam.googleapis.com/v1/projects/" + projectId + "/serviceAccounts/" + serviceAccountEmail);
        return Response.json(serviceAccount);
      }
      clock += advance;
      return Response.json({ name: "projects/" + projectId + "/billingInfo", projectId, billingEnabled, billingAccountName }, { status: billingCode });
    },
  });
}

async function start({ verify = verifier(), modelDeclaration = {}, period = 60000, allowColdStart = true, consent = true, limit = 2, provisionOnly = false, conversation = false } = {}) {
  const date = new Date(clock).toISOString();
  db.run("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES (?,'gemini','apikey',1,?,?,?)",
    [id, JSON.stringify({ apiKey }), date, date]);
  db.run("INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy) VALUES ('pilot',?,1,?,1,?,?)",
    [localKey, date, JSON.stringify(["gemini/" + model]), JSON.stringify({ mode: "restricted", connectionIds: [id] })]);
  db.run("INSERT INTO kv(scope,key,value) VALUES ('budgetExecutionPilot','listener',?)",
    [JSON.stringify({ provider: "gemini", model, connectionIds: [id] })]);
  repo.savePolicy(policy);
  repo.saveTariff({ scopeId, provider: "gemini", model, revision: "t1", currency: "USD", priceKind: "standard", rates });
  repo.configureDailySubmissionLimit(scopeId, limit);
  resources.bind(id, projectNumber, null);
  const { revision } = resources.declare(id, { expectedRevision: null, tier: "free", billingMode: "none", validUntil: clock + period,
    models: [{ model, freeTier: true, nominalLimits: { rpd: 20 }, projectLimits: null, earliestShutdown: null, providerDaily: null,
      tariff: { input: "0", output: "0", cachedInput: null, maxInputTokens: conversation ? 32768 : 8192 }, ...modelDeclaration }] });
  bindings.enable({ connectionId: id, scopeId, model, enabled: true, riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION,
    route: { projectNumber, projectRevision: revision, revision: "r1", ...(conversation && { conversation: true, toolCalling: true, thinkingLevels: ["medium"] }) },
    profile: { inputPaddingPercent: 150, maxBodyBytes: conversation ? 16000 : 2048, maxCompletionTokens: conversation ? 1024 : 32 } });
  if (!consent) bindings.revoke(id, model);
  writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), priorityOrder: [id], strategy: "priority_order",
    allowColdStart, allowedModes: ["budget_manager"], allowMonetarySpend: true });
  if (provisionOnly) return;
  gateway = await createProtectedGateway({ db, conventionalDb: conventional, mode: "budget_manager", expectedKeyId: "pilot",
    budgetProofKey: proofKey, now, verifyGeminiProject: verify, loopbackOrigin: "http://127.0.0.1:" + upstream.address().port });
}

beforeEach(async () => {
  gateway = null;
  folder = mkdtempSync(join(tmpdir(), "gemini-verified-"));
  const file = join(folder, "fixture.sqlite");
  markGuardPilotDirectory(file);
  db = await openQuotaPilotWriter(file, { manageSignals: false });
  conventional = { all: () => [] };
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  clock = Date.UTC(2026, 11, 23, 12);
  repo = createBudgetReservationRepository(db, { now });
  resources = createGeminiProjectResources(db, { proofKey, now });
  bindings = createBudgetExecutionBindings(db, { proofKey, now, provider: "gemini" });
  sent = [];
  response = good;
  status = 200;
  syntheticReply = null;
  upstream = createServer(async (request, res) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    sent.push({ path: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks)) });
    if (status === 0) { res.destroy(); return; }
    let message;
    try {
      message = syntheticReply ? syntheticReply(sent.at(-1)) : request.url === "/api/v1/chat/completions" && response === good
      ? { id: "gen-fixture-zero", model: openRouterModel, provider: "Fixture Provider",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, is_byok: false, cost: 0 } } : response;
    } catch (error) {
      console.error(error.message);
      res.writeHead(500).end();
      return;
    }
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(message));
  });
  await listen(upstream);
});
afterEach(async () => {
  await gateway?.close();
  await new Promise(resolve => upstream.close(resolve));
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

it("uses the official gRPC lookup path without putting the inference key in a URL or header", async () => {
  const frame = data => { const prefix = Buffer.alloc(5); prefix.writeUInt32BE(data.length, 1); return Buffer.concat([prefix, data]); };
  const rpc = createHttp2Server();
  rpc.on("stream", async (stream, headers) => {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(headers[":path"]).toBe("/google.api.apikeys.v2.ApiKeys/LookupKey");
    expect(JSON.stringify(headers)).not.toContain(apiKey);
    expect(Buffer.concat(chunks)).toEqual(frame(Buffer.concat([Buffer.from([10, apiKey.length]), Buffer.from(apiKey)])));
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    stream.end(frame(Buffer.concat([Buffer.from([10, parent.length]), Buffer.from(parent), Buffer.from([18, name.length]), Buffer.from(name)])));
  });
  await listen(rpc);
  try {
    await expect(lookupGeminiKey(apiKey, "fixture-oauth", undefined, { origin: "http://127.0.0.1:" + rpc.address().port }))
      .resolves.toEqual({ parent, name });
  } finally { await new Promise(resolve => rpc.close(resolve)); }
});

it("settles measured text and reasoning at the approved zero tariff while leaving provider charges unknown", async () => {
  await start({ verify: verifier({ serviceAccountEmail: liveMetadata.account.email }) });
  let protectedProvider;
  const listener = createGuardPilotListener({ async handle(request) {
    const response = await routeProtectedGatewayRequest(request, async () => gateway);
    protectedProvider = response.headers.get("x-piporouter-protected-provider");
    return response;
  } }, { maxBodyBytes: 8192 });
  await listen(listener);
  let payload;
  try {
    const request = req();
    const result = await fetch("http://127.0.0.1:" + listener.address().port + "/v1/chat/completions", {
      method: request.method, headers: Object.fromEntries(request.headers), body: await request.text(),
    });
    expect(result.status).toBe(200);
    expect(protectedProvider).toBe("gemini");
    payload = await result.json();
  } finally {
    await new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); });
  }
  expect(payload).toMatchObject({ choices: [{ message: { content: "OK" } }],
    usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18, completion_tokens_details: { reasoning_tokens: 2 } } });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ path: "/v1beta/models/" + model + ":generateContent",
    headers: { "x-goog-api-key": apiKey }, body: { contents: [{ role: "user", parts: [{ text: "Return OK" }] }],
      generationConfig: { maxOutputTokens: 32, candidateCount: 1 } } });
  expect(sent[0].headers.authorization).toBeUndefined();
  expect(db.get("SELECT state,measured,reserved FROM budgetCommitments")).toEqual({ state: "measured", measured: "0", reserved: "0" });
  expect(db.all("SELECT id FROM inferenceAttempts WHERE dispatchAt IS NOT NULL")).toHaveLength(1);
  expect(db.all("SELECT details FROM inferenceAttemptEvents").map(row => row.details).join("")).not.toContain(apiKey);
});

it.each([
  [{ alias: "projects/98765432100" }, "gemini_project_mismatch"],
  [{ billingEnabled: true }, "gemini_billing_enabled"],
  [{ billingEnabled: null }, "gemini_billing_unknown"],
  [{ billingAccountName: "billingAccounts/fixture" }, "gemini_billing_linked"],
  [{ serviceAccountEmail: "fixture@different-project.iam.gserviceaccount.com" }, "gemini_credential_scope_incompatible"],
  [{ serviceAccountEmail: liveMetadata.account.email, serviceAccount: { ...liveMetadata.account, projectId: "another-project" } }, "gemini_credential_scope_incompatible"],
  [{ serviceAccountEmail: liveMetadata.account.email, serviceAccount: { ...liveMetadata.account, disabled: true } }, "gemini_credential_scope_incompatible"],
  [{ serviceAccountEmail: liveMetadata.account.email, serviceAccount: { ...liveMetadata.account, uniqueId: null } }, "gemini_credential_scope_incompatible"],
  [{ listed: { ...listing, supportedGenerationMethods: undefined } }, "gemini_model_unverified"],
  [{ advance: 20_000 }, "gemini_verified_evidence_unavailable"],
  [{ billingCode: 429 }, "gemini_verification_rate_limited"],
])("refuses unverified or changed provider evidence %j", async (options, reason) => {
  await start({ verify: verifier(options) });
  const result = await gateway.handle(req());
  expect(await result.json()).toEqual({ error: { code: reason } });
  expect(sent).toHaveLength(0);
  expect(db.all("SELECT id FROM inferenceAttempts")).toHaveLength(0);
});

it("uses a local cap even when provider capacity and monetary charge are unknown", async () => {
  await start({ limit: 1 });
  expect((await gateway.handle(req())).status).toBe(200);
  const next = await gateway.handle(req());
  expect(next.status).toBe(429);
  expect(await next.json()).toEqual({ error: { code: "daily_submission_limit_reached" } });
  expect(sent).toHaveLength(1);
});

it("refuses nominal exhaustion, expired declarations, and requests without cold-start or consent", async () => {
  await start({ modelDeclaration: { projectLimits: { rpd: 0 } } });
  const result = await gateway.handle(req());
  expect(await result.json()).toEqual({ error: { code: "gemini_quota_exhausted" } });
  clock += 60_000;
  expect(await (await gateway.handle(req())).json()).toEqual({ error: { code: "gemini_free_route_unapproved" } });
  bindings.revoke(id, model);
  expect(await (await gateway.handle(req())).json()).toEqual({ error: { code: "budget_execution_acceptance_required" } });
  writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), allowColdStart: false });
  expect(await (await gateway.handle(req())).json()).toEqual({ error: { code: "gemini_quota_availability_unknown" } });
  expect(sent).toHaveLength(0);
});

it("rechecks the project declaration after obtaining provider evidence", async () => {
  const control = verifier();
  await start({ verify: async input => {
    const result = await control(input);
    resources.declare(id, { expectedRevision: resources.status(id).project.revision, tier: "paid", billingMode: "prepay",
      validUntil: now() + 60_000, models: [] });
    return result;
  } });
  expect((await gateway.handle(req())).status).toBe(403);
  expect(sent).toHaveLength(0);
});

it("keeps the provider 429 and exposure, with no retry or fallback", async () => {
  await start();
  status = 429;
  response = { error: { message: "fixture private upstream detail" } };
  const result = await gateway.handle(req());
  expect(result.status).toBe(429);
  expect(await result.json()).toEqual({ error: { code: "gemini_provider_rate_limited" } });
  expect(sent).toHaveLength(1);
  expect(db.get("SELECT state FROM budgetCommitments").state).toBe("dispatch_possible");
});

it.each([{ ...good, usageMetadata: undefined }, { ...good, modelVersion: model + "-other" }])(
  "keeps exposure on incomplete usage or a different returned version", async envelope => {
    await start();
    response = envelope;
    await gateway.handle(req());
    expect(sent).toHaveLength(1);
    expect(db.get("SELECT state FROM budgetCommitments").state).toBe("dispatch_possible");
  });

it("does not duplicate submissions under concurrency and keeps the live pilot closed after a possible send", async () => {
  const verify = verifier();
  await start({ verify, limit: 1 });
  const responses = await Promise.all([gateway.handle(req()), gateway.handle(req()), gateway.handle(req())]);
  expect(responses.filter(response => response.status === 200)).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expect(db.all("SELECT id FROM inferenceAttempts WHERE dispatchAt IS NOT NULL")).toHaveLength(1);
  const live = createGeminiBudgetProvider({ db, proofKey, now, model, verify });
  expect(await live.read(req(), readSmartRouterPreferences(db), "pilot")).toEqual({
    snapshot: null, reason: "gemini_pilot_submission_used",
  });
});

const openRouterModel = "fixture/text:free";
const openRouterId = "10000000-0000-4000-8000-000000000002";
const openRouterScope = "openrouter-fixture";
const logical = "piporouter/free-text";
const mixedReq = values => req({ model: logical, ...values });

async function mixed({ geminiFirst = false, verify, free = true, openRouterLimit = 2, shared = false,
  evidence = "current", openRouterMaxOutput = 256, conversation = false, geminiLimit = 6, trialProvider, timeoutMs, trialDiagnostic } = {}) {
  await start({ provisionOnly: true, verify, conversation, limit: geminiLimit });
  const approvedModel = openRouterModel;
  const opening = new Date(now()).toISOString();
  db.run("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES (?,'openrouter','apikey',1,?,?,?)",
    [openRouterId, JSON.stringify({ apiKey: "fixture-openrouter-placeholder" }), opening, opening]);
  const otherScope = shared ? scopeId : openRouterScope;
  if (!shared) repo.savePolicy({ ...policy, scopeId: otherScope });
  const tariff = { ...rates, input: free ? "0" : "1" };
  repo.saveTariff({ scopeId: otherScope, provider: "openrouter", model: approvedModel, revision: "t1",
    currency: "USD", priceKind: "standard", rates: tariff });
  repo.configureDailySubmissionLimit(otherScope, openRouterLimit);
  createBudgetExecutionBindings(db, { proofKey, now, provider: "openrouter" }).enable({
    connectionId: openRouterId, scopeId: otherScope, model: approvedModel, enabled: true, riskAccepted: true,
    acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION, profile: { inputPaddingPercent: 150, maxBodyBytes: conversation ? 16000 : 2048, maxCompletionTokens: conversation ? 1024 : 32 },
    route: { endpoint: "fixture-provider/us", noByok: true, noPrivateRouting: true, revision: "r1" },
  });
  const ends = { observedAt: now() - (evidence === "expired" ? 60_000 : 0),
    validUntil: now() + (evidence === "expired" ? 0 : 60_000) };
  const key = { remaining: "0", evidence: ends };
  const modelRow = { id: approvedModel, exactSelection: true, textOnly: true, contextLength: conversation ? 32768 : 8192,
    parameters: ["max_tokens", ...(conversation ? ["tools", "tool_choice", "parallel_tool_calls", "reasoning"] : [])], provenance: { scope: "credential_catalog", ...ends } };
  const endpoint = { tag: "fixture-provider/us", providerName: "Fixture Provider", status: evidence === "unavailable" ? 1 : 0,
    contextLength: conversation ? 32768 : 8192, maxInput: conversation ? 32768 : 8192, maxOutput: openRouterMaxOutput,
    parameters: ["max_tokens", ...(conversation ? ["tools", "tool_choice", "parallel_tool_calls", "reasoning"] : [])],
    pricing: { prompt: evidence === "changed" ? "0.000001" : "0", completion: "0", request: "0",
      image: "0", input_cache_read: "0" }, provenance: { scope: approvedModel, ...ends } };
  await createOpenRouterEvidenceStore(db, { proofKey }).refresh(openRouterId, approvedModel, { async inspect() {
    return { key, model: modelRow, endpoints: [endpoint] };
  } }, "fixture-openrouter-placeholder");
  db.run("UPDATE apiKeys SET accessAllow=?,connectionPolicy=? WHERE id='pilot'",
    [JSON.stringify([logical, "gemini/" + model, "openrouter/" + approvedModel]),
      JSON.stringify({ mode: "restricted", connectionIds: [id, openRouterId] })]);
  db.run("UPDATE kv SET value=? WHERE scope='budgetExecutionPilot' AND key='listener'",
    [JSON.stringify({ provider: "multiple", logicalModel: logical, conversations: conversation, ...(trialProvider && { liveValidation: true }), routes: [
      { provider: "gemini", model, connectionId: id }, { provider: "openrouter", model: approvedModel, connectionId: openRouterId },
    ] })]);
  writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), priorityOrder: geminiFirst ? [id,openRouterId] : [openRouterId,id] });
  const origin = "http://127.0.0.1:" + upstream.address().port;
  gateway = await createProtectedGateway({ db, conventionalDb: conventional, mode: "multi_provider", expectedKeyId: "pilot",
    budgetProofKey: proofKey, now, verifyGeminiProject: verify ?? verifier(), trialProvider, trialDiagnostic, timeoutMs, loopbackOrigins: { gemini: origin, openrouter: origin } });
}

it.each([false, true])("selects the configured provider for the logical model (Gemini first: %s)", async geminiFirst => {
  await mixed({ geminiFirst });
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(db.get("SELECT requestedModel FROM inferenceRequests").requestedModel).toBe(logical);
  expect(db.get("SELECT provider,scopeId,state,measured FROM budgetCommitments")).toEqual({
    provider: geminiFirst ? "gemini" : "openrouter", scopeId: geminiFirst ? scopeId : openRouterScope, state: "measured", measured: "0",
  });
  const diagnostic = JSON.parse(db.get("SELECT value FROM kv WHERE scope='multiProviderDiagnostics'").value);
  expect(diagnostic.considered.filter(item => item.eligible)).toHaveLength(2);
  expect(diagnostic.selected).toBe(geminiFirst ? "gemini" : "openrouter");
});

it.each(["unavailable", "changed", "expired", "incompatible"])("excludes OpenRouter before dispatch when %s", async evidence => {
  await mixed({ evidence, openRouterMaxOutput: evidence === "incompatible" ? 16 : 256 });
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].path).toContain(":generateContent");
});

it("excludes Gemini when billing changes and preserves an explicitly requested Gemini model", async () => {
  await mixed({ geminiFirst: true, verify: verifier({ billingEnabled: true }) });
  expect((await gateway.handle(mixedReq({ model: "gemini/" + model }))).status).toBe(403);
  expect(sent).toHaveLength(0);
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].path).toBe("/api/v1/chat/completions");
});

it("uses the Gemini lifetime cap and the independent OpenRouter daily cap", async () => {
  await mixed({ openRouterLimit: 1, geminiFirst: true });
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  expect(sent).toHaveLength(2);
  expect(db.all("SELECT scopeId,state FROM budgetCommitments ORDER BY scopeId")).toEqual([
    { scopeId, state: "measured" }, { scopeId: openRouterScope, state: "measured" },
  ]);
});

it("refuses a common budget scope", async () => {
  await mixed({ shared: true });
  expect(await (await gateway.handle(mixedReq())).json()).toEqual({ error: { code: "multi_provider_shared_scope" } });
  expect(sent).toHaveLength(0);
});

it("does not fall back to an approved positive tariff", async () => {
  await mixed({ free: false, verify: verifier({ billingEnabled: true }) });
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  expect(sent).toHaveLength(0);
});

it("does not switch providers after receiving an upstream error", async () => {
  await mixed({ geminiFirst: true });
  status = 429;
  response = { error: { message: "fixture" } };
  expect((await gateway.handle(mixedReq())).status).toBe(429);
  expect(sent).toHaveLength(1);
  expect(db.get("SELECT state FROM budgetCommitments").state).toBe("dispatch_possible");
});

it("only switches after a durable no-send event and release", async () => {
  await mixed({ geminiFirst: true });
  const run = db.run.bind(db);
  db.run = (sql, params) => {
    const result = run(sql, params);
    if (sql.includes("INSERT INTO budgetCommitments") && params[5] === "gemini") {
      run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({ apiKey: "fixture-rotated-placeholder" }), id]);
    }
    return result;
  };
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].path).toBe("/api/v1/chat/completions");
  expect(db.all("SELECT provider,state FROM budgetCommitments ORDER BY provider")).toEqual([
    { provider: "gemini", state: "released" }, { provider: "openrouter", state: "measured" },
  ]);
  const before = db.get("SELECT requestId,id FROM inferenceAttempts WHERE provider='gemini'");
  expect(db.get("SELECT requestId,previousAttemptId FROM inferenceAttempts WHERE provider='openrouter'"))
    .toEqual({ requestId: before.requestId, previousAttemptId: before.id });
});


it("excludes a Gemini connection with observed unavailability", async () => {
  await mixed({ geminiFirst: true });
  const first = db.get("SELECT data FROM providerConnections WHERE id=?", [id]);
  db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({ ...JSON.parse(first.data), testStatus: "unavailable" }), id]);
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].path).toBe("/api/v1/chat/completions");
});

it("blocks both estimated paths under a strict zero-additional-charge policy", async () => {
  await mixed();
  writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), zeroAdditionalChargesRequired: true, allowMonetarySpend: false });
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  expect(sent).toHaveLength(0);
});

it("stops after a lost response even when the alternate is eligible", async () => {
  await mixed();
  status = 0;
  expect((await gateway.handle(mixedReq())).status).toBe(502);
  expect(sent).toHaveLength(1);
  expect(db.get("SELECT state FROM budgetCommitments").state).toBe("dispatch_possible");
});

const sum = { type: "function", function: { name: "local_sum", parameters: { type: "object",
  properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] } } };
const signedParts = [{ text: "fixture thought", thought: true, thoughtSignature: "Zmlyc3Q=" },
  { functionCall: { name: "local_sum", id: "native-1", args: { a: 17, b: 25 } }, thoughtSignature: "c2Vjb25k" }];
const resultUsage = { promptTokenCount: 34, candidatesTokenCount: 4, thoughtsTokenCount: 0, toolUsePromptTokenCount: 3, totalTokenCount: 41 };
const completionWith = parts => ({ modelVersion: model, usageMetadata: resultUsage,
  candidates: [{ finishReason: "STOP", content: { role: "model", parts } }] });

it("replays ordered Gemini parts across a tool turn with separate settled submissions", async () => {
  await mixed({ geminiFirst: true, conversation: true, verify: verifier({ listed: { ...listing, inputTokenLimit: 32768, outputTokenLimit: 1024 } }) });
  response = completionWith(signedParts);
  const messages = [{ role: "system", content: "Use local tools only." }, { role: "user", content: "Add 17 and 25." }];
  const first = await gateway.handle(mixedReq({ messages, tools: [sum], max_completion_tokens: 1024, reasoning_effort: "medium" }));
  expect(first.status).toBe(200);
  const initial = await first.json();
  expect(initial.usage).toMatchObject({ prompt_tokens: 37, completion_tokens: 4, total_tokens: 41 });
  const call = initial.choices[0];
  expect(call.finish_reason).toBe("tool_calls");
  expect(call.message.tool_calls[0].function.arguments).toBe('{"a":17,"b":25}');
  expect(sent[0].body.systemInstruction).toEqual({ parts: [{ text: "Use local tools only." }] });
  expect(sent[0].body.generationConfig).toMatchObject({ maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: "MEDIUM" } });
  response = completionWith([{ text: "42" }]);
  const second = await gateway.handle(mixedReq({ messages: [...messages, call.message,
    { role: "tool", tool_call_id: call.message.tool_calls[0].id, content: '{"sum":42}' }], tools: [sum] }));
  expect((await second.json()).choices[0].message.content).toBe("42");
  expect(sent).toHaveLength(2);
  expect(sent[1].body.contents[1].parts).toEqual(signedParts);
  expect(sent[1].body.contents[2].parts).toEqual([{ functionResponse: { name: "local_sum", id: "native-1", response: { output: '{"sum":42}' } } }]);
  expect(db.all("SELECT provider,state FROM budgetCommitments")).toEqual([
    { provider: "gemini", state: "measured" }, { provider: "gemini", state: "measured" },
  ]);
  expect(db.all("SELECT details FROM inferenceAttemptEvents").map(row => row.details).join("")).not.toContain("c2Vjb25k");
});

it.each([
  ["waiting for headers", "transport_deadline", "response_headers", null],
  ["waiting for body", "transport_deadline", "response_body", 200],
  ["connection reset", "transport_failure", "response_headers", null],
])("keeps the second tool turn indeterminate when %s", async (fault, category, phase, upstreamStatus) => {
  const diagnostics = [];
  await mixed({ geminiFirst: true, conversation: true, trialProvider: "gemini", timeoutMs: 250,
    trialDiagnostic: value => diagnostics.push(value) });
  const user = { role: "user", content: "Remember the fixture value and reply OK." };
  const first = await gateway.handle(mixedReq({ messages: [user], tools: [sum] }));
  expect(first.status).toBe(200);
  const assistant = (await first.json()).choices[0].message;
  const secondTurn = [{ role: "system", content: "Use local tools only." }, user, assistant,
    { role: "user", content: "Use local_sum to add 17 and 25." }];
  upstream.removeAllListeners("request");
  const submissions = [];
  upstream.on("request", async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    submissions.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks)) });
    if (fault === "waiting for body") {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{");
    }
    if (fault === "connection reset") response.destroy();
  });

  const second = await gateway.handle(mixedReq({ messages: secondTurn, tools: [sum] }));
  expect(second.status).toBe(502);
  expect(await second.json()).toEqual({ error: { code: "budget_manager_unavailable", category } });
  expect(submissions).toHaveLength(1);
  expect(submissions[0].url).toContain(":generateContent");
  expect(submissions[0].body.contents.map(item => item.role)).toEqual(["user", "model", "user"]);
  expect(submissions[0].body.tools[0].functionDeclarations[0].name).toBe("local_sum");
  expect(diagnostics).toEqual([expect.objectContaining({ provider: "gemini", category, phase, upstreamStatus,
    attemptId: expect.any(String), elapsedMs: expect.any(Number) })]);
  expect(JSON.stringify(diagnostics)).not.toContain("local_sum");
  expect(db.all("SELECT state,outcome FROM inferenceAttempts ORDER BY rowid")).toEqual([
    { state: "closed", outcome: "completed" },
    { state: "uncertain", outcome: fault === "connection reset" ? "transport_error" : "timeout" },
  ]);
  expect(db.get("SELECT COUNT(*) AS n FROM inferenceAttemptEvents WHERE kind='acknowledge'").n).toBe(1);
  expect(db.all("SELECT state FROM budgetCommitments ORDER BY rowid")).toEqual([{state: "measured"}, {state: "dispatch_possible"}]);
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  expect(submissions).toHaveLength(1);
});

it("distinguishes received envelope failures from accounting failures", async () => {
  const diagnostics = [];
  await mixed({ geminiFirst: true, conversation: true, trialProvider: "gemini",
    trialDiagnostic: value => diagnostics.push(value) });
  response = { modelVersion: model, candidates: [{ finishReason: "STOP", content: { role: "invalid", parts: [{ text: "fixture" }] } }] };
  const refused = await gateway.handle(mixedReq());
  expect(refused.status).toBe(502);
  expect(diagnostics[0]).toMatchObject({ category: "response_envelope", phase: "response_validation", upstreamStatus: 200 });
  expect(sent).toHaveLength(1);
  expect(db.get("SELECT outcome FROM inferenceAttempts").outcome).toBe("provider_error");
});

it("reports a settlement storage failure after an acknowledged response", async () => {
  const diagnostics = [];
  await mixed({ geminiFirst: true, conversation: true, trialProvider: "gemini",
    trialDiagnostic: value => diagnostics.push(value) });
  db.exec(`CREATE TRIGGER fail_fixture_settlement BEFORE UPDATE OF state ON budgetCommitments
    WHEN NEW.state='measured' BEGIN SELECT RAISE(ABORT, 'fixture-private-error'); END`);
  const result = await gateway.handle(mixedReq());
  expect(result.status).toBe(502);
  expect(await result.json()).toEqual({ error: { code: "budget_manager_unavailable", category: "accounting_failure" } });
  expect(diagnostics).toEqual([expect.objectContaining({ category: "accounting_failure", phase: "accounting", upstreamStatus: 200 })]);
  expect(JSON.stringify(diagnostics)).not.toContain("fixture-private-error");
  expect(db.get("SELECT COUNT(*) AS n FROM inferenceAttemptEvents WHERE kind='acknowledge'").n).toBe(1);
  expect(db.get("SELECT state FROM budgetCommitments").state).toBe("dispatch_possible");
  expect(sent).toHaveLength(1);
});

it("refuses missing or altered Gemini context and excludes OpenRouter even during Gemini billing changes", async () => {
  let paid = false;
  await mixed({ geminiFirst: true, conversation: true, verify: input => verifier({ billingEnabled: paid })(input) });
  response = completionWith(signedParts);
  const user = { role: "user", content: "Add 17 and 25." };
  const upstream = await gateway.handle(mixedReq({ messages: [user], tools: [sum] }));
  const assistant = (await upstream.json()).choices[0].message;
  const tool = { role: "tool", tool_call_id: assistant.tool_calls[0].id, content: "42" };
  const altered = structuredClone(assistant);
  altered.reasoning_details[0].data = "A" + altered.reasoning_details[0].data.slice(1);
  for (const item of [altered, { role: "assistant", content: null, tool_calls: assistant.tool_calls }]) {
    expect((await gateway.handle(mixedReq({ messages: [user, item, tool], tools: [sum] }))).status).toBe(403);
  }
  paid = true;
  expect((await gateway.handle(mixedReq({ messages: [user, assistant, tool], tools: [sum] }))).status).toBe(403);
  expect(sent).toHaveLength(1);
});

it("ports plain text history between available routes without altering text", async () => {
  await mixed({ conversation: true, geminiFirst: true, geminiLimit: 1 });
  const messages = [{ role: "system", content: "Keep prior turns." }, { role: "user", content: "Remember blue." }];
  expect((await gateway.handle(mixedReq({ messages }))).status).toBe(200);
  messages.push({ role: "assistant", content: "OK" }, { role: "user", content: "Which color?" });
  expect((await gateway.handle(mixedReq({ messages }))).status).toBe(200);
  expect(sent[1].path).toBe("/api/v1/chat/completions");
  expect(sent[1].body.messages).toEqual(messages);
});

it("holds Gemini after possible send and keeps OpenRouter out of that request", async () => {
  await mixed({ conversation: true, geminiFirst: true });
  status = 429;
  response = { error: { message: "fixture" } };
  expect((await gateway.handle(mixedReq())).status).toBe(429);
  expect(sent).toHaveLength(1);
  expect(db.get("SELECT state FROM budgetCommitments").state).toBe("dispatch_possible");
  expect(db.get("SELECT value FROM kv WHERE scope='geminiProtectedCooldown'")).toBeTruthy();
  expect((await gateway.handle(mixedReq({ model: "gemini/" + model }))).status).toBe(403);
  expect(sent).toHaveLength(1);
});


it.runIf(Boolean(process.env.PIPOROUTER_HERMES_FIXTURE))("serves the isolated Hermes loopback probe", async () => {
  const directory = process.env.PIPOROUTER_HERMES_FIXTURE;
  const trialProvider = process.env.PIPOROUTER_MANUAL_TRIAL;
  const geminiFirst = (trialProvider ?? process.env.PIPOROUTER_FIXTURE_PRIORITY) !== "openrouter";
  const expected = trialProvider === "openrouter" ? 1 : 3;
  await mixed({ geminiFirst, trialProvider, conversation: true, openRouterMaxOutput: 1024, openRouterLimit: 6,
    verify: verifier({ listed: { ...listing, inputTokenLimit: 32768, outputTokenLimit: 1024 } }) });
  syntheticReply = request => {
    const gemini = request.path.includes(":generateContent");
    expect(gemini).toBe(geminiFirst);
    const round = sent.length;
    if (gemini) {
      if (round > 1) expect(JSON.stringify(request.body.contents)).toContain("BYFRANGOS-42");
      if (round === 3) {
        expect(request.body.contents.at(-2).parts).toEqual(signedParts);
        expect(request.body.contents.at(-1).parts[0].functionResponse.response.output).toContain("42");
      }
      return completionWith(round === 2 ? signedParts : [{ text: round === 1 ? "OK" : "42" }]);
    }
    if (trialProvider === "openrouter") expect(request.body.tools).toBeUndefined();
    if (round > 1) expect(JSON.stringify(request.body.messages)).toContain("BYFRANGOS-42");
    const message = { role: "assistant", content: round === 1 ? "OK" : round === 2 ? null : "42" };
    if (round === 2) message.tool_calls = [{ id: "call-fixture", type: "function",
      function: { name: "local_sum", arguments: '{"a":17,"b":25}' } }];
    if (round === 3) expect(request.body.messages.at(-1).content).toContain("42");
    return { id: "gen-hermes-" + round, model: openRouterModel, provider: "Fixture Provider",
      choices: [{ index: 0, finish_reason: round === 2 ? "tool_calls" : "stop", message }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, is_byok: false, cost: 0 } };
  };
  const listener = createGuardPilotListener({ async handle(request) {
    const outcome = await gateway.handle(request.clone());
    if (!outcome.ok) {
      const input = await request.json();
      const plan = JSON.parse(db.get("SELECT value FROM kv WHERE scope='multiProviderDiagnostics'")?.value ?? "null");
      console.log(JSON.stringify({ status: outcome.status, fields: Object.keys(input),
        roles: input.messages?.map(item => [item.role, Object.keys(item), item.content?.length]),
        output: input.max_tokens ?? input.max_completion_tokens, parallel: input.parallel_tool_calls,
        effort: input.reasoning_effort, tools: input.tools?.map(item => Object.keys(item.function)), plan }));
    }
    return outcome;
  } }, { maxBodyBytes: 65536 });
  const socket = join(directory, "gateway.sock");
  await new Promise((resolve, reject) => listener.once("error", reject).listen(socket, resolve));
  chmodSync(socket, 0o666);
  writeFileSync(join(directory, "ready"), "");
  try {
    const deadline = Date.now() + 180000;
    while (!existsSync(join(directory, "done")) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(join(directory, "done"))).toBe(true);
    expect(sent).toHaveLength(expected);
    expect(db.all("SELECT provider,state FROM budgetCommitments")).toEqual(
      Array.from({ length: expected }, () => ({ provider: geminiFirst ? "gemini" : "openrouter", state: "measured" })));
  } finally { await new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); }); }
}, 190000);

it("keeps preflight out of the trial store and reports provisioning state without credentials", () => {
  const directory = mkdtempSync(join(tmpdir(), "trial-cli-"));
  const store = join(directory, "store");
  const script = fileURLToPath(new URL("../../scripts/multi-provider-live-trial.mjs", import.meta.url));
  const run = command => spawnSync(process.execPath, [script, command, directory], { encoding: "utf8" });
  try {
    const empty = run("status");
    expect(empty.status).toBe(0);
    expect(JSON.parse(empty.stdout)).toMatchObject({ state: "uninitialized", possibleSubmissions: 0 });

    for (const [file, value] of Object.entries({
      "project.json": JSON.stringify({ projectNumber }), "gemini-key": "fixture-key", "gemini-verifier-token": "",
    })) writeFileSync(join(directory, file), value, { mode: 0o600 });
    const preflight = run("preflight");
    expect(preflight.status).toBe(1);
    expect(JSON.parse(preflight.stdout)).toMatchObject({ gemini: { state: "closed" }, openrouter: { state: "closed" } });
    expect(existsSync(store)).toBe(false);

    mkdirSync(store, { mode: 0o700 });
    const partial = run("status");
    expect(JSON.parse(partial.stdout)).toMatchObject({ state: "incomplete", possibleSubmissions: 0 });
    const refused = run("init");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('{"command":"init","stage":"prepare_storage","reason":"store_already_exists"}');
    expect(refused.stderr).not.toContain("fixture-key");
    expect(existsSync(store)).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("enforces the isolated trial's lifetime cap and fixed provider at the dispatch barrier", async () => {
  await mixed({ conversation: true, trialProvider: "gemini", geminiLimit: 10 });
  expect((await gateway.handle(mixedReq({ model: "openrouter/" + openRouterModel }))).status).toBe(403);
  for (let turn = 0; turn < 3; turn++) expect((await gateway.handle(mixedReq())).status).toBe(200);
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  clock += 86_400_000;
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  expect(sent).toHaveLength(3);
  expect(sent.every(row => row.path.endsWith(":generateContent"))).toBe(true);
});

it("closes the trial on expired or revoked verifier evidence and accepts an atomic token replacement", async () => {
  const { renameSync, readFileSync } = await import("node:fs");
  const tokenFile = join(folder, "verifier");
  writeFileSync(tokenFile, "fixture-token-live", { mode: 0o600 });
  const base = verifier();
  let allowed = "fixture-token-live", billingEnabled = false, permissionGranted = true;
  const verify = async input => {
    const token = readFileSync(tokenFile, "utf8");
    if (token !== allowed || !permissionGranted) return { reason: "gemini_verification_failed" };
    return (billingEnabled ? verifier({ billingEnabled }) : base)(input);
  };
  await mixed({ conversation: true, trialProvider: "gemini", verify });
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  allowed = "fixture-token-replacement";
  // Expiry and permission loss both deny the next submission.
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  expect(readFileSync(tokenFile, "utf8")).toBe("fixture-token-live");
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  writeFileSync(tokenFile + ".new", allowed, { mode: 0o600 });
  renameSync(tokenFile + ".new", tokenFile);
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  permissionGranted = false;
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  permissionGranted = true;
  billingEnabled = true;
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  expect(sent).toHaveLength(2);
});

it("allows only one OpenRouter trial dispatch even with spare daily capacity", async () => {
  await mixed({ conversation: true, trialProvider: "openrouter", openRouterLimit: 9 });
  expect((await gateway.handle(mixedReq())).status).toBe(200);
  expect((await gateway.handle(mixedReq())).status).toBe(403);
  expect(sent).toHaveLength(1);
  expect(sent[0].path).toBe("/api/v1/chat/completions");
});
