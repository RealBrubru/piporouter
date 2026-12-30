import indexedCompletion from "../fixtures/openrouter-indexed-tool-completion.json";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readProtectedOperations } from "@/lib/budget/protectedOperations.js";
import { createBudgetExecutionBindings } from "@/lib/budget/budgetSimulationBindings.js";
import { BUDGET_EXECUTION_RISK_VERSION, OPENROUTER_BUDGET_LIVE_EPOCH } from "@/lib/budget/budgetExecutionConstants.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { createOpenRouterBudgetProvider, createOpenRouterEvidenceStore } from "@/lib/openrouter/budgetProvider.js";
import { createOpenRouterResourceClient } from "@/lib/openrouter/client.js";
import { describeFreeDiscovery, readFreeExecutionObservation } from "@/lib/openrouter/freeDiscovery.js";
import { readOpenRouterFreeAdmin } from "@/lib/openrouter/freeDiscoveryAdmin.js";
import { describeToolPilotEnvelope } from "@/lib/openrouter/toolPilotDiagnostics.js";
import { reconcileOpenRouterGeneration } from "@/lib/openrouter/generationReconciliation.js";
import { exactOpenRouterModel, nanoUsd, normalizeOpenRouterEndpoints, openRouterTokenRates, parseOpenRouterJson } from "@/lib/modelCatalog/openRouterCatalog.js";
import { markGuardPilotDirectory } from "@/lib/quota/guardPilotFiles.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { routeProtectedGatewayRequest } from "@/lib/routing/protectedGatewayRuntime.js";
import { createBudgetManagerExecution } from "@/lib/routing/budgetManagerExecution.js";
import { readSmartRouterPreferences, writeSmartRouterPreferences } from "@/lib/routing/smartRouterPreferences.js";

const paid = "fixture/text";
const free = paid + ":free";
const tag = "fixture-provider/us";
const modelCatalog = [paid, free].map(id => ({ id, architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  context_length: 4096, pricing: { prompt: id === free ? "0" : "0.0000002", completion: id === free ? "0" : "0.00000125" } }));
const profile = { inputPaddingPercent: 150, maxBodyBytes: 2048, maxCompletionTokens: 32 };
const key = "fixture-local-restricted";
const proofKey = Buffer.alloc(32, 12);
const id = "10000000-0000-4000-8000-000000000001";
const alt = "10000000-0000-4000-8000-000000000002";
const credential = connectionId => "fixture-provider-key-" + connectionId;
const policy = { scopeId: "openrouter-fixture", revision: "p1", mode: "fixed_daily", dailyLimit: "500000", monthlyLimit: "1000000",
  currency: "USD", timeZone: "UTC", eligibleWeekdays: [0,1,2,3,4,5,6], zeroAdditionalChargesRequired: false };
const rates = { input: "0.2", cachedInput: "0.1", cacheWrite: "0.2", output: "1.25", reasoning: "1.25" };
const endpoint = (model, override = {}) => ({ model_id: model, tag, provider_name: "Fixture Provider", status: 0,
  context_length: 4096, max_prompt_tokens: 4000, max_completion_tokens: 512, supported_parameters: ["max_tokens"],
  pricing: { ...modelCatalog.find(row => row.id === model).pricing, request: "0", image: "0", input_cache_read: model === free ? "0" : "0.0000001" },
  ...override });
const route = { endpoint: tag, noByok: true, noPrivateRouting: true, revision: "r1" };
let folder, db, repo, bindings, upstream, runtime, clock, sent, reply, model, evidence, provider;
const now = () => clock;
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const records = () => db.all("SELECT * FROM budgetCommitments");
const dispatches = () => db.all("SELECT * FROM inferenceAttemptEvents WHERE kind='dispatch'");

function completion(res, { status = 200, byok = false, cost = "0.00001", returned = model, providerName = "Fixture Provider", usage = true,
  id: generationId = "gen-fixture-id", finishReason = "stop" } = {}) {
  res.writeHead(status, { "content-type": "application/json" });
  const body = { id: generationId, model: returned, provider: providerName, choices: [{ finish_reason: finishReason }],
    ...(usage ? { usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, is_byok: byok,
      prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 }, cost: "__COST__",
      cost_details: { upstream_inference_cost: 100 } } } : {}) };
  res.end(JSON.stringify(body).replace('"__COST__"', cost));
}

function discovery(variant, { endpoints = [endpoint(variant)], limit = "0.01", denied = false, catalog = modelCatalog } = {}) {
  return createOpenRouterResourceClient({ now, fetcher: async (url, options) => {
    expect(options.method).toBe("GET");
    expect(options.redirect).toBe("error");
    expect(new URL(url).origin).toBe("https://openrouter.ai");
    if (url.endsWith("/models") || url.endsWith("/models/user")) return json({ data: catalog });
    if (url.endsWith("/key")) return denied ? json({},403) : json({ data: { limit: 0.02, limit_remaining: limit, usage: 0.01 } });
    if (url.endsWith("/credits")) return json({ data: { total_credits: 12.25, total_usage: 3.75 } });
    if (url.includes("/generation?")) return new Response('{"data":{"id":"gen-fixture-id","model":"fixture/text","total_cost":1.239e-8,"upstream_inference_cost":1000,"is_byok":false}}',
      { headers: { "content-type": "application/json" } });
    expect(url).toContain("/endpoints");
    return json({ data: { id: variant, endpoints } });
  } });
}

async function start({ variant = paid, approved = route, preferences = {}, cap = policy.dailyLimit, two = false, lookup, timeoutMs = 120, toolDiagnostics, maxCompletionTokens = 32 } = {}) {
  model = variant;
  repo.savePolicy({ ...policy, dailyLimit: cap, monthlyLimit: BigInt(cap) > BigInt(policy.monthlyLimit) ? cap : policy.monthlyLimit });
  repo.saveTariff({ scopeId: policy.scopeId, model, provider: "openrouter", revision: "t1", currency: "USD", priceKind: "standard",
    rates: variant === free ? Object.fromEntries(Object.keys(rates).map(name => [name, "0"])) : rates });
  const members = two ? [id, alt] : [id];
  for (const connectionId of members) {
    const stamp = new Date(clock - 1000).toISOString();
    db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
      VALUES (?,'openrouter','apikey',1,?,?,?)`, [connectionId, JSON.stringify({ apiKey: credential(connectionId) }), stamp, stamp]);
    bindings.enable({ connectionId, scopeId: policy.scopeId, model, enabled: true, riskAccepted: true,
      acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION, profile: { ...profile, maxCompletionTokens }, route: approved });
  }
  db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
    VALUES ('pilot',?,1,?,1,?,?)`, [key, new Date(clock).toISOString(), JSON.stringify(["openrouter/" + model]),
    JSON.stringify({ mode: "restricted", connectionIds: members })]);
  writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), strategy: "lowest_estimated_cost", allowMonetarySpend: true,
    allowedModes: ["budget_manager"], priorityOrder: members, ...preferences });
  const store = createOpenRouterEvidenceStore(db, { proofKey });
  evidence = await store.refresh(id, model, discovery(model, lookup), credential(id));
  if (two) await store.refresh(alt, model, discovery(model, lookup), credential(alt));
  provider = createOpenRouterBudgetProvider({ db, model, now, proofKey, toolDiagnostics });
  runtime = createBudgetManagerExecution({ db, model, proofKey, expectedKeyId: "pilot", now, connectionIds: members,
    providerAdapter: provider, timeoutMs, loopbackOrigin: "http://127.0.0.1:" + upstream.address().port });
}

const invoke = (overrides = {}, signal) => runtime.handle(new Request("http://127.0.0.1/v1/chat/completions", { method:"POST",
  headers: { authorization: "Bearer " + key, "content-type": "application/json" }, signal,
  body: JSON.stringify({ model: "openrouter/" + model, messages:[{ role:"user", content:"fixture" }], max_completion_tokens:32, ...overrides }),
}));

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "openrouter-budget-"));
  const file = join(folder,"fixture.sqlite");
  markGuardPilotDirectory(file);
  db = await openQuotaPilotWriter(file, { manageSignals: false });
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  clock = Date.UTC(2026, 5, 1, 12);
  repo = createBudgetReservationRepository(db, { now });
  bindings = createBudgetExecutionBindings(db, { proofKey, now, provider: "openrouter" });
  sent = [];
  runtime = undefined;
  reply = completion;
  upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    sent.push({ path: req.url, credential: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    reply(res);
  });
  await new Promise(resolve => upstream.listen(0,"127.0.0.1",resolve));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.close();
  await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); });
  db.close();
  rmSync(folder,{recursive:true,force:true});
});

it("preserves catalog identities, scopes and exact generation cost without counting upstream components", async () => {
  const api = discovery(free);
  expect((await api.catalog()).map(row => [row.identity,row.freeVariant])).toEqual([["openrouter/" + paid,false],["openrouter/" + free,true]]);
  expect(await api.inspect({ model: free, apiKey: "fixture", creditsKey: "fixture-admin" })).toMatchObject({
    key: { limit: "0.02", remaining: "0.01", evidence: { scope: "api_key" } },
    credits: { total: "12.25", used: "3.75", remaining: "8.5", evidence: { scope: "account" } }, entitlement: "unknown",
  });
  expect(await api.generation("gen-fixture-id","fixture")).toMatchObject({ reportedCostUsd:"0.00000001239", byok:false });
  expect(nanoUsd(parseOpenRouterJson('{"cost":0.000000012390000000001}').cost)).toBe("13");
  expect(exactOpenRouterModel("openrouter/auto")).toBe(false);
  expect(exactOpenRouterModel("fixture/text:floor")).toBe(false);
});

it("accepts the sparse text-only pricing shape observed on an OpenRouter free route", async () => {
  const sparse = { prompt: "0", completion: "0", discount: 0 };
  const [normalized] = normalizeOpenRouterEndpoints({ data: {
    id: free, endpoints: [endpoint(free, { pricing: sparse, max_prompt_tokens: null, max_completion_tokens: 8192 })],
  } }, free, clock);
  expect(normalized).toMatchObject({ pricing: { prompt: "0", completion: "0" }, discount: 0, maxInput: null });
  expect(Object.keys(normalized.pricing)).toEqual(["prompt", "completion"]);
  expect(openRouterTokenRates(normalized)).toEqual({ input:"0", cachedInput:"0", cacheWrite:"0", output:"0", reasoning:"0" });
  await start({ variant: free, lookup: { endpoints: [endpoint(free, { pricing: sparse })] } });
  reply = res => completion(res, { cost: "0" });
  expect((await invoke()).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].body.provider).toMatchObject({
    only: [tag], order: [tag], require_parameters: true, allow_fallbacks: false,
    max_price: { prompt: 0, completion: 0, request: 0, image: 0 },
  });
  expect(records()).toMatchObject([{ reserved: "0", measured: "0", state: "measured" }]);
});

it("reports free and paid variants independently and distinguishes expired prices and endpoint unavailability", async () => {
  const api = discovery(free);
  const freeEvidence = await api.inspect({ model: free, apiKey: "fixture" });
  const paidEvidence = await discovery(paid).inspect({ model: paid, apiKey: "fixture" });
  expect(describeFreeDiscovery(free, freeEvidence, clock)).toMatchObject({
    freeAdvertised: true, credentialAvailability: "listed_for_credential", freeRequestCapacity: "indeterminate",
    routes: [{ pricing:"zero_verified", availability:"listed_active", maxOutputTokens:512 }], dispatch:"not_authorized",
  });
  expect(describeFreeDiscovery(paid, paidEvidence, clock)).toMatchObject({
    freeAdvertised:false, routes:[{ pricing:"nonzero" }], dispatch:"not_authorized",
  });
  expect(describeFreeDiscovery(free, freeEvidence, clock + 60_000)).toMatchObject({
    credentialAvailability:"expired", routes:[{ pricing:"expired" }],
  });
  expect(describeFreeDiscovery(free, { ...freeEvidence, model:{ ...freeEvidence.model, expirationDate:"2026-05-31" } }, clock))
    .toMatchObject({ lifecycle:"expiration_date_passed", expirationDate:"2026-05-31" });
  const changed = await discovery(free, { endpoints: [endpoint(free, { status:1,
    pricing:{ prompt:"0.0000001", completion:"0", discount:0 } })] }).inspect({ model:free, apiKey:"fixture" });
  expect(describeFreeDiscovery(free, changed, clock)).toMatchObject({
    freeAdvertised:true, routes:[{ pricing:"price_changed", availability:"endpoint_unavailable" }],
  });
});

it("refreshes, detects removal, and invalidates saved evidence after rotation without creating attempts", async () => {
  await start({ variant: free });
  const api = discovery(free);
  const request = { action:"refresh_openrouter_free", connectionId:id, model:free };
  const config = { proofKey, now, client:api };
  expect(await readOpenRouterFreeAdmin(db, { action:"list_openrouter_free", connectionId:id }, config))
    .toMatchObject({ models:[{ id:free }], dispatch:"not_authorized" });
  expect(await readOpenRouterFreeAdmin(db, request, config)).toMatchObject({
    freeDiscovery:{ routes:[{ pricing:"zero_verified" }] },
  });
  const rows = (await api.catalog()).filter(item => item.id === paid);
  const unlisted = { ...api, catalog: async apiKey => apiKey ? rows : api.catalog() };
  const absent = await readOpenRouterFreeAdmin(db, request, { ...config, client:unlisted });
  expect(absent.freeDiscovery.credentialAvailability).toBe("not_listed_for_credential");
  const removed = { ...api, catalog: async () => rows, inspect: vi.fn() };
  const result = await readOpenRouterFreeAdmin(db, request, { ...config, client:removed });
  expect(result.freeDiscovery.credentialAvailability).toBe("model_removed");
  expect(removed.inspect).not.toHaveBeenCalled();
  db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({ apiKey:"rotated-fixture" }), id]);
  expect(await readOpenRouterFreeAdmin(db, { ...request, action:"read_openrouter_free" }, config)).toMatchObject({
    freeDiscovery:{ credentialAvailability:"indeterminate", routes:[], dispatch:"not_authorized" },
  });
  expect(sent).toHaveLength(0);
  expect(records()).toHaveLength(0);
  expect(dispatches()).toHaveLength(0);
});

it.each([
  [200, "0", "zero_observed", "completed"],
  [200, null, "indeterminate", "completed"],
  [429, null, "indeterminate", "rate_limited"],
])("attributes live observations to the verified binding (%s, %s)", async (status, cost, pricing, outcome) => {
  await start({ variant:free });
  reply = res => completion(res, { status, ...(cost === null ? { usage:false } : { cost }) });
  await invoke();
  const binding = bindings.resolve(id, free, clock);
  const query = { connectionId:id, model:free, binding, at:clock };
  expect(readFreeExecutionObservation(db, query)).toBeNull();
  // Promote this synthetic epoch only in the fixture to exercise the live read filter.
  db.run("UPDATE inferenceCoverageEpochs SET instrumentationVersion=?", [OPENROUTER_BUDGET_LIVE_EPOCH]);
  expect(readFreeExecutionObservation(db, query)).toMatchObject({ pricing, reportedChargeUsd:cost,
    ...(outcome === "rate_limited" && { outcome }) });
  expect(describeFreeDiscovery(free, evidence, clock, readFreeExecutionObservation(db, query)).freeRequestCapacity)
    .toBe("indeterminate");
  expect(readFreeExecutionObservation(db, { ...query, binding:{ ...binding, revision:randomUUID() } })).toBeNull();
});

it.each([
  [{ discount: 0.2 }, true],
  [{ request: null }, false],
  [{ image: null }, false],
  [{ image: "0.01" }, false],
  [{ prompt: null }, false],
  [{ completion: null }, false],
  [{ other_fee: "0.01" }, false],
  [{ discount: -1 }, false],
])("separates listed token rates from omitted pricing and metadata: %j", (override, accepted) => {
  const [normalized] = normalizeOpenRouterEndpoints({ data: { id: paid, endpoints: [
    endpoint(paid, { pricing: { prompt: "0.0000002", completion: "0.00000125", ...override } }),
  ] } }, paid, clock);
  expect(openRouterTokenRates(normalized)).toEqual(accepted
    ? { input:"0.2", cachedInput:"0.2", cacheWrite:"0.2", output:"1.25", reasoning:"1.25" } : null);
});

it.each([paid, free])("reserves, dispatches once with explicit routing and settles %s", async variant => {
  await start({ variant });
  reply = res => completion(res,{cost:variant === free ? "0" : "0.00001000000000001"});
  expect((await invoke()).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ path: "/api/v1/chat/completions", credential: "Bearer " + credential(id),
    body: { model: variant, max_tokens: 32, stream: false, provider: { only:[tag], order:[tag], allow_fallbacks:false,
      require_parameters:true, max_price: { prompt: variant === free ? 0 : 0.2, completion: variant === free ? 0 : 1.25, request:0,image:0 } } } });
  expect(dispatches()).toHaveLength(1);
  expect(records()).toMatchObject([{ state:"measured", provider:"openrouter", model:variant, measured:variant === free ? "0" : "7200" }]);
  expect(repo.inspect(policy.scopeId).monthly.spent).toBe(variant === free ? "0" : "10001");
  const ack = db.get("SELECT details FROM inferenceAttemptEvents WHERE kind='acknowledge'");
  expect(JSON.parse(ack.details).providerReceipt).toMatchObject({ generationId:"gen-fixture-id", attributable:true, byok:false });
});

it("preserves the Hermes token cap and reasoning effort on a verified OpenRouter endpoint", async () => {
  await start({ variant:free, lookup:{ endpoints:[endpoint(free, { supported_parameters:["max_tokens","reasoning"] })] } });
  const result = await invoke({ max_completion_tokens:undefined, max_tokens:32, reasoning_effort:"low" });
  expect(result.status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({ max_tokens:32, reasoning:{ effort:"low" }, stream:false,
    provider:{ only:[tag], allow_fallbacks:false, require_parameters:true,
      max_price:{ prompt:0, completion:0, request:0, image:0 } } });
  expect(sent[0].body).not.toHaveProperty("reasoning_effort");
  expect(JSON.parse(records()[0].estimateInput).usage.output).toBe("32");
  expect(dispatches()).toHaveLength(1);
});

it("settles independent turns while estimating the complete history and counting reasoning once", async () => {
  await start();
  const messages = [{ role: "system", content: "fixture context" }, { role: "user", content: "first" }];
  reply = res => completion(res, { id: "gen-first" });
  expect((await invoke({ messages })).status).toBe(200);
  messages.push({ role: "assistant", content: "first answer" }, { role: "user", content: "second" });
  reply = res => completion(res, { id: "gen-second" });
  expect((await invoke({ messages })).status).toBe(200);
  expect(sent[1].body.messages).toEqual(messages);
  const estimates = records().map(row => JSON.parse(row.estimateInput).usage);
  expect(BigInt(estimates[1].input)).toBeGreaterThan(BigInt(estimates[0].input));
  expect(estimates[1]).toMatchObject({ output: "32", reasoning: "0" });
  expect(records()).toMatchObject([{ state: "measured", measured: "7200" }, { state: "measured", measured: "7200" }]);
  expect(new Set(records().map(row => row.attemptId)).size).toBe(2);
  expect(dispatches()).toHaveLength(2);
});

it.each([
  [{ reasoning_content: "synthetic" }, { reasoning_content: "synthetic" }],
  [{ reasoning: "synthetic" }, { reasoning: "synthetic" }],
  [{ reasoning: "synthetic", reasoning_content: "synthetic" }, { reasoning: "synthetic" }],
])("preserves OpenRouter assistant reasoning on wire for %j", async (metadata, wire) => {
  await start({ variant: free, lookup: { endpoints: [endpoint(free, { supported_parameters: ["max_tokens", "reasoning"] })] } });
  const messages = [{ role: "user", content: "first" }, { role: "assistant", content: "OK" },
    { role: "user", content: "next" }];
  reply = res => completion(res, { id: "gen-before-replay", cost: "0" });
  expect((await invoke({ messages, reasoning_effort: "low" })).status).toBe(200);
  Object.assign(messages[1], metadata);
  reply = res => completion(res, { id: "gen-after-replay", cost: "0" });
  expect((await invoke({ messages, reasoning_effort: "low" })).status).toBe(200);
  expect(sent[1].body.messages).toEqual([messages[0], { role: "assistant", content: "OK", ...wire }, messages[2]]);
  const estimates = records().map(row => BigInt(JSON.parse(row.estimateInput).usage.input));
  expect(estimates[1]).toBeGreaterThan(estimates[0]);
  expect(dispatches()).toHaveLength(2);
});

it("requires endpoint reasoning evidence even when only the history carries reasoning", async () => {
  await start({ variant: free });
  const messages = [{ role: "user", content: "first" },
    { role: "assistant", content: "OK", reasoning_content: "synthetic" }, { role: "user", content: "next" }];
  expect((await invoke({ messages })).status).toBe(403);
  expect(sent).toHaveLength(0);
  expect(records()).toHaveLength(0);
});

it.each([
  ["catalog context", { context_length: 8000 }],
  ["endpoint context", { context_length: 990 }],
  ["endpoint input", { max_prompt_tokens: 950 }],
])("rejects the second turn when it exceeds %s", async (bound, limits) => {
  const catalog = bound === "catalog context" ? modelCatalog.map(row => ({ ...row, context_length: 1700 })) : modelCatalog;
  await start({ variant: free, lookup: { endpoints: [endpoint(free, limits)], catalog } });
  reply = res => completion(res, { cost: "0" });
  expect((await invoke()).status).toBe(200);
  const historySize = bound === "catalog context" ? 1600 : 500;
  const messages = [{ role: "user", content: "first" },
    { role: "assistant", content: "a".repeat(historySize) }, { role: "user", content: "next" }];
  const response = await invoke({ messages });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "openrouter_context_unavailable" } });
  expect(sent).toHaveLength(1);
  expect(records()).toHaveLength(1);
});

it.each(["unavailable", "changed price", "expired", "exhausted", "error"])(
  "does not submit another turn after %s without a new valid admission", async state => {
    const isFree = state !== "exhausted";
    await start(isFree ? { variant: free } : {});
    reply = res => completion(res, { id: "gen-first", cost: isFree ? "0" : "0.000499999" });
    expect((await invoke()).status).toBe(200);
    if (state === "unavailable" || state === "changed price") {
      const next = state === "unavailable" ? { status: 1 } : { pricing: { prompt: "0.000001", completion: "0" } };
      await createOpenRouterEvidenceStore(db, { proofKey }).refresh(id, model,
        discovery(model, { endpoints: [endpoint(model, next)] }), credential(id));
    }
    if (state === "expired") clock += 60_001;
    if (state === "error") reply = res => completion(res, { id: "gen-error", status: 503, usage: false });
    const response = await invoke({ messages: [{ role: "user", content: "first" },
      { role: "assistant", content: "answer" }, { role: "user", content: "second" }] });
    if (state === "error") {
      expect(response.status).toBe(503);
      expect(sent).toHaveLength(2);
      expect(dispatches()).toHaveLength(2);
    } else {
      expect(response.status).toBe(403);
      expect(sent).toHaveLength(1);
      expect(records()).toHaveLength(1);
    }
  },
);

it.each([
  { max_tokens: 31 }, { max_tokens: 0 }, { max_completion_tokens: undefined, max_tokens: 257 },
  { reasoning_effort:"low" }, { reasoning_effort:"unknown" }, { reasoning_effort:null },
  { reasoning_effort:"low", reasoning:{ effort:"high" } }, { tools:[] }, { stream:true, stream_options:{ include_usage:false } },
  { response_format: { type: "json_schema" } },
  { messages: [{ role: "user", content: "first" }, { role: "assistant", content: "", tool_calls: [] },
    { role: "user", content: "next" }] },
  { messages: [{ role: "user", content: "first" }, { role: "assistant", content: "prefill" }] },
  { messages: [{ role: "tool", content: "result" }, { role: "user", content: "next" }] },
  { messages: [{ role: "user", content: "next", reasoning_content: "synthetic" }] },
  { messages: [{ role: "user", content: "first" }, { role: "assistant", content: "OK", reasoning: "a", reasoning_content: "b" },
    { role: "user", content: "next" }] },
])("fails closed for incompatible Hermes parameters %j", async extra => {
  await start({ variant:free });
  expect((await invoke(extra)).status).toBe(403);
  expect(sent).toHaveLength(0);
  expect(records()).toHaveLength(0);
});

it.each([
  ["expired", {}, () => { clock += 61_000; }],
  ["no key evidence", { lookup: { denied: true } }, () => {}],
  ["insufficient key cap", { lookup: { limit: "0.000000001" } }, () => {}],
  ["monthly/daily bound", { cap: "1" }, () => {}],
  ["no spend permission", { preferences: {allowMonetarySpend:false} }, () => {}],
  ["strict zero", { preferences: {zeroAdditionalChargesRequired:true} }, () => {}],
  ["unknown price", { lookup: { endpoints: [endpoint(paid,{pricing:{request:"0",image:"0"}})] } }, () => {}],
  ["request surcharge", { lookup: { endpoints: [endpoint(paid,{pricing:{...endpoint(paid).pricing,request:"0.01"}})] } }, () => {}],
  ["unverified parameter", { lookup: { endpoints: [endpoint(paid,{supported_parameters:[]})] } }, () => {}],
  ["ambiguous endpoint", { lookup: { endpoints: [endpoint(paid),endpoint(paid,{tag:tag+"/turbo"})] } }, () => {}],
])("blocks %s before any provider submission", async (_label, options, mutate) => {
  await start(options); mutate();
  expect((await invoke()).status).toBe(403);
  expect(sent).toEqual([]);
  expect(dispatches()).toEqual([]);
});

it.each([{ model: "openrouter/" + free },{ stream:"true" },{ models:[free] },{ provider:{ allow_fallbacks:true } },{ plugins:[{ id:"web" }] }])(
  "refuses model or request overrides %j", async overrides => {
    await start();
    expect((await invoke(overrides)).status).toBe(403);
    expect(sent).toEqual([]);
  });

it.each(["byok","missing cost","different model","different provider","incomplete usage","timeout","provider error"])(
  "retains unresolved exposure after %s without fallback", async scenario => {
    await start({two:true});
    reply = res => {
      if (scenario === "timeout") return;
      completion(res,{byok:scenario==="byok",cost:scenario==="missing cost"?"null":"0.00001",returned:scenario==="different model"?free:model,
        providerName:scenario==="different provider"?"Unexpected":"Fixture Provider",usage:scenario!=="incomplete usage",
        status:scenario==="provider error"?503:200});
    };
    await invoke();
    expect(sent).toHaveLength(1);
    expect(sent[0].credential).toBe("Bearer " + credential(id));
    expect(records()).toMatchObject([{state:"dispatch_possible",measured:null}]);
    expect(dispatches()).toHaveLength(1);
  });

it("shares an atomic daily budget under concurrency and deduplicates a reported generation", async () => {
  await start({cap:"210000",two:true});
  const responses = await Promise.all([invoke(),invoke(),invoke()]);
  expect(responses.filter(r => r.status===200).length).toBeGreaterThan(0);
  expect(sent.length).toBeLessThan(3);
  expect(records().filter(row=>row.state==="measured")).toHaveLength(1);
  expect(repo.inspect(policy.scopeId).monthly.spent).toBe("10000");
});

it.each(["price change","revocation","credential change"])("revalidates %s after reserve and before dispatch", async change => {
  await start();
  const exec = db.exec.bind(db);
  let changed = false;
  vi.spyOn(db,"exec").mockImplementation(sql => {
    if (!changed && sql === "BEGIN IMMEDIATE" && records().some(row=>row.state==="reserved")) {
      changed = true;
      if (change==="revocation") bindings.revoke(id,model);
      if (change==="credential change") db.run("UPDATE providerConnections SET data=? WHERE id=?", [JSON.stringify({apiKey:"fixture-rotated"}),id]);
      if (change==="price change") repo.saveTariff({ scopeId:policy.scopeId,model,provider:"openrouter",revision:"t2",currency:"USD",
        priceKind:"standard",rates:{...rates,input:"2"} });
    }
    return exec(sql);
  });
  expect((await invoke()).status).toBe(403);
  expect(records()).toMatchObject([{state:"released",barrierEventId:null}]);
  expect(sent).toEqual([]);
});

it("counts a reported generation once and keeps the second commitment indeterminate", async () => {
  await start();
  expect((await invoke()).status).toBe(200);
  expect((await invoke()).status).toBe(200);
  expect(sent).toHaveLength(2);
  expect(records().map(row=>row.state)).toEqual(["measured","dispatch_possible"]);
  expect(repo.inspect(policy.scopeId).monthly.spent).toBe("10000");
  expect(repo.inspect(policy.scopeId).reasons).toContain("unsettled_usage_evidence");
  expect((await invoke()).status).toBe(403);
  expect(sent).toHaveLength(2);
});

it("persists the authorized endpoint, quote freshness and route revision without credentials", async () => {
  await start();
  expect((await invoke()).status).toBe(200);
  const [row] = records();
  expect(JSON.parse(row.estimateInput).priceEvidence).toEqual({
    endpoint:tag, routeRevision:"r1", observedAt:clock, validUntil:clock+60_000,
  });
  expect(row.estimateInput).not.toContain(credential(id));
  expect(evidence.credits).toBeNull();
});

it("connects the explicit gateway budget mode using the protected OpenRouter store", async () => {
  await start();
  await runtime.close();
  runtime = null;
  const gatewayKey = "pr-protected-" + "a".repeat(64);
  db.run("UPDATE apiKeys SET key=? WHERE id='pilot'",[gatewayKey]);
  db.run("INSERT INTO kv(scope,key,value) VALUES ('budgetExecutionPilot','listener',?)",
    [JSON.stringify({ provider:"openrouter",model,connectionIds:[id] })]);
  runtime = await createProtectedGateway({ db,conventionalDb:{ all:()=>[] },mode:"budget_manager",expectedKeyId:"pilot",
    budgetProofKey:proofKey,now,timeoutMs:200,loopbackOrigin:"http://127.0.0.1:"+upstream.address().port });
  const chat = (path = "/v1/chat/completions") => new Request("http://127.0.0.1"+path,{method:"POST",
    headers:{authorization:"Bearer "+gatewayKey,"content-type":"application/json"},
    body:JSON.stringify({model:"openrouter/"+model,messages:[{role:"user",content:"fixture"}],max_completion_tokens:32})});
  const result = await routeProtectedGatewayRequest(chat(), () => runtime);
  expect(result.status).toBe(200);
  expect(result.headers.get("x-piporouter-protected-mode")).toBe("budget_manager");
  expect(result.headers.get("x-piporouter-protected-provider")).toBe("openrouter");
  expect(sent.map(row=>row.credential)).toEqual(["Bearer "+credential(id)]);
  expect(records()).toMatchObject([{state:"measured",provider:"openrouter"}]);
  clock += 60_000;
  const stale = await routeProtectedGatewayRequest(chat(), () => runtime);
  expect(stale.status).toBe(403);
  expect(await stale.json()).toEqual({error:{code:"openrouter_evidence_expired"}});
  expect((await routeProtectedGatewayRequest(chat("/v1/responses"), () => runtime)).status).toBe(403);
  expect(sent).toHaveLength(1);
});

it("closes only the opted-in OpenRouter scope while a zero-cost send is indeterminate", async () => {
  await start({ variant: free });
  await runtime.close();
  runtime = null;
  const localKey = "pr-protected-" + "b".repeat(64);
  db.run("UPDATE apiKeys SET key=? WHERE id='pilot'", [localKey]);
  db.run("INSERT INTO kv(scope,key,value) VALUES ('budgetExecutionPilot','listener',?)",
    [JSON.stringify({ provider: "openrouter", model, connectionIds: [id] })]);
  runtime = await createProtectedGateway({ db, conventionalDb: { all: () => [] }, mode: "budget_manager",
    expectedKeyId: "pilot", budgetProofKey: proofKey, now, budgetUnsettledScope: policy.scopeId,
    loopbackOrigin: "http://127.0.0.1:" + upstream.address().port });
  const request = () => new Request("http://127.0.0.1/v1/chat/completions", { method: "POST",
    headers: { authorization: "Bearer " + localKey, "content-type": "application/json" },
    body: JSON.stringify({ model: "openrouter/" + model, messages: [{ role: "user", content: "fixture" }], max_completion_tokens: 32 }) });
  reply = res => completion(res, { usage: false, cost: "0" });
  await runtime.handle(request());
  expect(records()).toMatchObject([{ state: "dispatch_possible", reserved: "0" }]);
  const second = await runtime.handle(request());
  expect(second.status).toBe(403);
  expect(await second.json()).toEqual({ error: { code: "unresolved_submission" } });
  expect(dispatches()).toHaveLength(1);
  expect(sent).toHaveLength(1);
});

it("refuses unavailable protected routing without handing off to conventional routing", async () => {
  const request = new Request("http://127.0.0.1/v1/chat/completions", { method:"POST",
    headers:{authorization:"Bearer pr-protected-"+"b".repeat(64)} });
  for (const getGateway of [() => null, () => ({ handle: () => null }), async () => { throw new Error("startup"); }]) {
    const response = await routeProtectedGatewayRequest(request, getGateway);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error:{code:"protected_gateway_unavailable"}});
  }
  expect(await routeProtectedGatewayRequest(new Request(request.url), () => { throw new Error("unexpected"); })).toBeNull();
});

const sseId = "gen-protected-sse";
const terminated = "data: [DONE]\n\n";
const event = value => `data: ${JSON.stringify(value)}\n\n`;
const streamFrame = (delta = {}, finish_reason = null, id = sseId) => ({
  id, object: "chat.completion.chunk", model, provider: "Fixture Provider",
  choices: [{ index: 0, delta, finish_reason }],
});
const streamUsage = (id = sseId) => ({ ...streamFrame({ content:"", role:"assistant" }, "stop", id),
  usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, is_byok: false, cost: 0,
    prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } } });
function streamHeaders(res, id = sseId, headers = {}) {
  res.writeHead(200, { "content-type": "text/event-stream", "x-generation-id": id, ...headers });
}
function completeStream(res, id = sseId) {
  streamHeaders(res, id);
  res.end(event(streamFrame({ content:"OK" }, "stop", id)) + event(streamUsage(id)) + terminated);
}
function streamAttempts() {
  return db.all("SELECT id,state,outcome FROM inferenceAttempts ORDER BY rowid");
}
const terminalReceipts = () => db.all("SELECT json_extract(details,'$.providerReceipt') AS receipt FROM inferenceAttemptEvents WHERE kind='finish'");

it("relays fragmented UTF-8, reasoning, comments and exact usage before completing the protected stream", async () => {
  await start({ variant: free, timeoutMs: 1000 });
  const first = ": keepalive\r\n\r\n" + event(streamFrame({ content:"Olá", reasoning:"fixture" })).replaceAll("\n","\r\n");
  const last = event(streamFrame({ content:"" }, "stop")) + event(streamUsage()) + terminated;
  let finishProvider;
  reply = res => {
    expect(records()[0]?.barrierEventId).toBeTruthy();
    streamHeaders(res);
    const bytes = Buffer.from(first);
    const split = bytes.indexOf(Buffer.from("á")) + 1;
    res.write(bytes.subarray(0, split));
    setTimeout(() => res.write(bytes.subarray(split)), 10);
    finishProvider = () => res.end(last);
  };
  const response = await invoke({ stream:true, stream_options:{ include_usage:true } });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-generation-id")).toBe(sseId);
  expect(records()).toMatchObject([{ state:"dispatch_possible" }]);
  expect(streamAttempts()).toMatchObject([{ state:"in_progress" }]);
  const reader = response.body.getReader();
  expect(Buffer.from((await reader.read()).value).toString()).toBe(": keepalive\r\n\r\n");
  expect(Buffer.from((await reader.read()).value).toString()).toContain('Olá');
  finishProvider();
  const chunks = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  expect(Buffer.concat(chunks).toString()).toBe(last);
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({ stream:true, provider:{ allow_fallbacks:false, only:[tag] } });
  expect(sent[0].body).not.toHaveProperty("stream_options");
  expect(records()).toMatchObject([{ state:"measured", measured:"0" }]);
  expect(streamAttempts()).toMatchObject([{ state:"closed", outcome:"completed" }]);
  expect(JSON.parse(terminalReceipts()[0].receipt)).toMatchObject({ generationId:sseId, reportedCostUsd:"0", attributable:true });
});

it("drains a started stream for a policy change without releasing its barrier or admitting new work", async () => {
  await start({ variant: free, timeoutMs: 1000 });
  let finish;
  reply = res => {
    streamHeaders(res);
    res.write(event(streamFrame({ content: "OK" })));
    finish = () => res.end(event(streamFrame({}, "stop")) + event(streamUsage()) + terminated);
  };
  const response = await invoke({ stream: true });
  const reader = response.body.getReader();
  expect((await reader.read()).done).toBe(false);
  const drained = runtime.close({ drain: true });
  expect((await invoke()).status).toBe(503);
  expect(records()).toMatchObject([{ state: "dispatch_possible", barrierEventId: expect.any(String) }]);
  finish();
  const tail = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    tail.push(next.value);
  }
  expect(Buffer.concat(tail).toString()).toContain(terminated);
  await drained;
  expect(sent).toHaveLength(1);
  expect(records()).toMatchObject([{ state: "measured", measured: "0" }]);
});

it.each([
  ["missing usage", res => res.end(event(streamFrame({ content:"OK" }, "stop")) + terminated), "closed", "completed"],
  ["truncated after usage", res => res.end(event(streamUsage())), "uncertain", "transport_error"],
  ["midstream provider error", res => res.end(event({ ...streamFrame({}, "error"), error:{ code:502 } })), "closed", "provider_error"],
  ["unexpected tool delta", res => res.end(event(streamFrame({ tool_calls:[{ index:0 }] })) + terminated),
    "uncertain", "transport_error"],
  ["inconsistent generation", res => res.end(event(streamFrame({ content:"OK" }, "stop")) +
    event(streamUsage("gen-different")) + terminated), "closed", "completed"],
])("retains protected exposure for %s", async (_name, tail, state, outcome) => {
  await start({ variant:free, timeoutMs:1000 });
  reply = res => { streamHeaders(res); res.write(event(streamFrame({ content:"O" }))); tail(res); };
  const response = await invoke({ stream:true });
  expect(response.status).toBe(200);
  if (state === "uncertain") await expect(response.text()).rejects.toThrow();
  else {
    const body = await response.text();
    if (outcome === "provider_error") expect(body).toContain('"finish_reason":"error"');
  }
  expect(sent).toHaveLength(1);
  expect(records()).toMatchObject([{ state:"dispatch_possible", measured:null }]);
  expect(streamAttempts()).toMatchObject([{ state, outcome }]);
});

it.each(["request", "body", "deadline", "owner"])("cancels one upstream connection via %s and retains the commitment", async way => {
  await start({ variant:free, timeoutMs:way === "deadline" ? 130 : 1000 });
  const abort = new AbortController();
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  reply = res => { streamHeaders(res); res.once("close", closed); res.write(event(streamFrame({ content:"partial" }))); };
  const response = await invoke({ stream:true }, abort.signal);
  const reader = response.body.getReader();
  expect((await reader.read()).done).toBe(false);
  if (way === "request") abort.abort();
  if (way === "owner") await runtime.close();
  if (way === "body") await reader.cancel();
  else await expect(reader.read()).rejects.toThrow();
  await disconnected;
  await vi.waitFor(() => expect(streamAttempts()).toMatchObject([{ state:"uncertain",
    outcome:way === "deadline" ? "timeout" : "cancelled" }]));
  expect(sent).toHaveLength(1);
  expect(records()).toMatchObject([{ state:"dispatch_possible", measured:null }]);
});

it("propagates HTTP client disconnect while exposing SSE through the isolated listener", async () => {
  await start({ variant:free, timeoutMs:1000 });
  const { createGuardPilotListener } = await import("@/lib/quota/guardPilotListener.js");
  const listener = createGuardPilotListener(runtime, { maxBodyBytes:2048 });
  await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
  const controller = new AbortController();
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  reply = res => { streamHeaders(res); res.once("close", closed); res.write(event(streamFrame({ content:"partial" }))); };
  try {
    const response = await fetch(`http://127.0.0.1:${listener.address().port}/v1/chat/completions`, {
      method:"POST", headers:{ authorization:"Bearer "+key,"content-type":"application/json" }, signal:controller.signal,
      body:JSON.stringify({ model:"openrouter/"+model, messages:[{ role:"user",content:"fixture" }],
        max_completion_tokens:32, stream:true }),
    });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect((await response.body.getReader().read()).done).toBe(false);
    controller.abort();
    await disconnected;
    await vi.waitFor(() => expect(streamAttempts()).toMatchObject([{ state:"uncertain", outcome:"cancelled" }]));
    expect(sent).toHaveLength(1);
    expect(records()).toMatchObject([{ state:"dispatch_possible", measured:null }]);
  } finally {
    controller.abort();
    await new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); });
  }
});

it("rejects an already disconnected stream before reservation and send", async () => {
  await start({ variant:free });
  expect((await invoke({ stream:true }, AbortSignal.abort())).status).toBe(499);
  expect(records()).toHaveLength(0);
  expect(sent).toHaveLength(0);
});

it.each([429, 503, 200])("handles pre-stream HTTP %d once without redirect, retry or fallback", async status => {
  await start({ variant:free, two:true });
  reply = res => {
    if (status === 200) {
      streamHeaders(res, sseId, { "content-encoding":"gzip" });
      res.end("not an identity response");
    } else {
      res.writeHead(status, { "content-type":"application/json" });
      res.end('{"error":{"code":"fixture"}}');
    }
  };
  const response = await invoke({ stream:true });
  expect(response.status).toBe(status === 200 ? 502 : status);
  expect(sent).toHaveLength(1);
  expect(records()).toMatchObject([{ state:"dispatch_possible", measured:null }]);
});

it("settles concurrent streams independently and counts a repeated generation only once", async () => {
  await start({ variant:free, timeoutMs:1000 });
  let submitted = 0;
  reply = res => completeStream(res, ++submitted === 1 ? sseId : "gen-protected-other");
  const results = await Promise.all([invoke({ stream:true }), invoke({ stream:true })]);
  const bodies = await Promise.all(results.map(response => response.text()));
  expect(new Set(bodies).size).toBe(2);
  expect(records()).toMatchObject([{ state:"measured" }, { state:"measured" }]);
  reply = res => completeStream(res);
  await (await invoke({ stream:true })).text();
  expect(records()).toMatchObject([{ state:"measured" }, { state:"measured" }, { state:"dispatch_possible" }]);
  expect(sent).toHaveLength(3);
});

it("compares the administrative result idempotently without a second usage or cost event", async () => {
  await start({ variant:free });
  reply = completeStream;
  await (await invoke({ stream:true })).text();
  const [record] = records();
  const readGeneration = vi.fn(async () => ({ generationId:sseId, reportedCostUsd:"0", model:free,
    nativeUsage:{ inputTokens:"12", outputTokens:"4" } }));
  const before = db.all("SELECT * FROM inferenceAttemptEvents");
  for (let i = 0; i < 2; i++) {
    expect(await reconcileOpenRouterGeneration(db, { attemptId:record.attemptId, readGeneration }))
      .toMatchObject({ settlement:"measured", comparison:{ reportedChargeMatches:true, inputMatches:true, outputMatches:true } });
  }
  expect(readGeneration).toHaveBeenCalledWith(expect.objectContaining({ generationId:sseId, connectionId:id }));
  expect(db.all("SELECT * FROM inferenceAttemptEvents")).toEqual(before);
  expect(records()).toEqual([record]);
});

const addTool = { type:"function", function:{ name:"fixture_sum", description:"Add two integers",
  parameters:{ type:"object", properties:{ a:{type:"integer"},b:{type:"integer"} }, required:["a","b"], additionalProperties:false } } };
const fixtureCall = { id:"call:test-sum.1", type:"function", function:{ name:"fixture_sum", arguments:'{ "b": 5, "a": 2 }' } };
const toolUser = { role:"user", content:"Add 2 and 5" };
const namedChoice = { type:"function", function:{ name:"fixture_sum" } };
const toolRequest = { tools:[addTool], tool_choice:namedChoice, messages:[toolUser] };
const toolResult = (call = fixtureCall, content = '{"sum":7}') => ({ role:"tool", tool_call_id:call.id, content });
const assistantCalls = (...calls) => ({ role:"assistant", content:null, tool_calls:calls });
const toolFollowUp = (...messages) => ({ tools:[addTool], tool_choice:"none", messages:[toolUser,...messages] });
const toolParams = ["max_tokens","tools","tool_choice","parallel_tool_calls","reasoning"];

const toolLookup = (variant, options = {}) => ({
  catalog: modelCatalog.map(row => ({...row, supported_parameters:options.catalogParameters ?? toolParams})),
  endpoints:[endpoint(variant, { supported_parameters:options.endpointParameters ?? toolParams, ...options.endpoint })],
});

function toolReply(res, { choice = assistantCalls(fixtureCall), finish = "tool_calls", generation = "gen-tool-first",
  cost = "0", status = 200, choiceIndex = { index:0 } } = {}) {
  res.writeHead(status, {"content-type":"application/json"});
  res.end(JSON.stringify({ id:generation, model, provider:"Fixture Provider",
    choices:[{ ...choiceIndex, message:choice, finish_reason:finish }],
    usage:{ prompt_tokens:20, completion_tokens:4, total_tokens:24, is_byok:false,
      prompt_tokens_details:{cached_tokens:0}, completion_tokens_details:{reasoning_tokens:0}, cost:"__COST__" },
  }).replace('"__COST__"', cost));
}

it("forwards tool arguments and results unchanged with two independently settled JSON generations", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  reply = res => {
    expect(records()[0]?.barrierEventId).toBeTruthy();
    toolReply(res,{choiceIndex:{}});
  };
  const first = await invoke(toolRequest);
  expect(first.status).toBe(200);
  const message = (await first.json()).choices[0].message;
  expect(message).toEqual(assistantCalls(fixtureCall));
  expect(records()).toMatchObject([{state:"measured",measured:"0"}]);
  const followUp = toolFollowUp(message,toolResult());
  reply = res => {
    expect(records().filter(record => record.barrierEventId)).toHaveLength(2);
    toolReply(res,{ choice:{role:"assistant",content:"7"},finish:"stop",generation:"gen-tool-second" });
  };
  expect((await (await invoke(followUp)).json()).choices[0].message.content).toBe("7");
  expect(sent).toHaveLength(2);
  expect(sent[0].body).toMatchObject({tools:[addTool],tool_choice:namedChoice,stream:false,
    provider:{only:[tag],require_parameters:true,allow_fallbacks:false}});
  expect(sent[1].body.messages).toEqual(followUp.messages);
  const [firstQuote, secondQuote] = records().map(record => JSON.parse(record.estimateInput));
  expect(BigInt(secondQuote.usage.input)).toBeGreaterThan(BigInt(firstQuote.usage.input));
  expect(records()).toMatchObject([{state:"measured",measured:"0"},{state:"measured",measured:"0"}]);
  expect(dispatches()).toHaveLength(2);
});

it("supports explicitly evidenced parallel functions and accepts their results in either order", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  const another = {...fixtureCall,id:"call_second"};
  reply = res => toolReply(res,{choice:assistantCalls(fixtureCall,another)});
  const request = {...toolRequest,tool_choice:"required",parallel_tool_calls:true};
  const initial = await invoke(request);
  expect(initial.status).toBe(200);
  expect((await initial.json()).choices[0].message.tool_calls).toEqual([fixtureCall,another]);
  expect(sent[0].body.parallel_tool_calls).toBe(true);
  reply = res => toolReply(res,{choice:{role:"assistant",content:"7 and 7"},finish:"stop",generation:"gen-tool-second"});
  const followUp = toolFollowUp(assistantCalls(fixtureCall,another),toolResult(another),toolResult());
  expect((await invoke(followUp)).status).toBe(200);
  expect(sent[1].body.messages).toEqual(followUp.messages);
  expect(records().every(item => item.state === "measured")).toBe(true);
});

it.each([
  ["unknown result ID",toolFollowUp(assistantCalls(fixtureCall),toolResult({...fixtureCall,id:"call_unknown"}))],
  ["duplicate result",toolFollowUp(assistantCalls(fixtureCall),toolResult(),toolResult())],
  ["duplicate call",toolFollowUp(assistantCalls(fixtureCall,fixtureCall),toolResult())],
  ["missing result",toolFollowUp(assistantCalls(fixtureCall),{role:"user",content:"continue"})],
  ["inconsistent tool position in history",toolFollowUp(assistantCalls({...fixtureCall,index:1}),toolResult())],
  ["undeclared function",{...toolRequest,tool_choice:{type:"function",function:{name:"unknown"}}}],
  ["invalid argument",toolFollowUp(assistantCalls({...fixtureCall,function:{...fixtureCall.function,arguments:"[1,2]"}}),toolResult())],
  ["server tool",{...toolRequest,tools:[{type:"openrouter:web_search"}]}],
  ["SSE tools",{...toolRequest,stream:true}],
])("rejects %s before reservation and dispatch", async (_label, request) => {
  await start({variant:free,lookup:toolLookup(free)});
  expect((await invoke(request)).status).toBe(403);
  expect(sent).toHaveLength(0);
  expect(records()).toHaveLength(0);
  expect(dispatches()).toHaveLength(0);
});

it.each([
  ["no tools on endpoint", {endpointParameters:["max_tokens"]}, toolRequest],
  ["no tools on model", {catalogParameters:["max_tokens"]}, toolRequest],
  ["no explicit parallel endpoint support", {endpointParameters:["max_tokens","tools","tool_choice"]},
    {...toolRequest,parallel_tool_calls:true}],
])("denies %s with no dispatch", async (_label, evidence, request) => {
  await start({variant:free,lookup:toolLookup(free,evidence)});
  expect((await invoke(request)).status).toBe(403);
  expect(sent).toHaveLength(0);
  expect(records()).toHaveLength(0);
});

it.each(["result","definition","tariff change","budget exhausted","upstream error"])(
  "revalidates %s before a separate tool follow-up", async scenario => {
    const variant = scenario === "budget exhausted" ? paid : free;
    const lookup = toolLookup(variant);
    await start({variant,lookup});
    reply = res => toolReply(res,{cost:variant === paid ? "0.000499999" : "0"});
    expect((await invoke(toolRequest)).status).toBe(200);
    const followUp = toolFollowUp(assistantCalls(fixtureCall),toolResult(fixtureCall,scenario === "result" ? "a".repeat(1900) : "7"));
    if (scenario === "definition") followUp.tools = [{...addTool,function:{...addTool.function,description:"a".repeat(1900)}}];
    if (scenario === "tariff change") {
      const changed = toolLookup(variant,{endpoint:{pricing:{prompt:"0.000001",completion:"0"}}});
      await createOpenRouterEvidenceStore(db,{proofKey}).refresh(id,variant,discovery(variant,changed),credential(id));
    }
    if (scenario === "upstream error") reply = res => toolReply(res,{status:503,generation:"gen-tool-error"});
    const result = await invoke(followUp);
    expect(result.status).toBe(scenario === "upstream error" ? 503 : 403);
    if (scenario === "result" || scenario === "definition") {
      expect((await result.json()).error.code).toBe("openrouter_context_unavailable");
    }
    expect(sent).toHaveLength(scenario === "upstream error" ? 2 : 1);
    expect(dispatches()).toHaveLength(scenario === "upstream error" ? 2 : 1);
    expect(records().filter(row => row.state === "measured")).toHaveLength(1);
  });

it.each([
  ["unexpected tool call for a text request",{},assistantCalls(fixtureCall)],
  ["unadvertised tool",toolRequest,assistantCalls({...fixtureCall,function:{...fixtureCall.function,name:"unknown"}})],
  ["parallel calls without explicit opt-in",toolRequest,assistantCalls(fixtureCall,{...fixtureCall,id:"call_second"})],
  ["inconsistent call IDs",toolRequest,assistantCalls(fixtureCall,fixtureCall)],
  ["invalid arguments",toolRequest,assistantCalls({...fixtureCall,function:{...fixtureCall.function,arguments:"broken"}})],
  ["conflicting tool position",toolRequest,assistantCalls({...fixtureCall,index:1})],
])("rejects %s while settling an independently valid receipt", async (_label, request, choice) => {
  await start({variant:free,lookup:toolLookup(free)});
  reply = res => toolReply(res,{choice});
  const result = await invoke(request);
  expect(result.status).toBe(502);
  expect(await result.json()).toMatchObject({error:{code:"budget_manager_unsupported_tool_response"}});
  expect(records()).toMatchObject([{state:"measured",measured:"0"}]);
  expect(sent).toHaveLength(1);
});

const structuredReasoning = [
  { type:"reasoning.text", id:null, index:0, text:null, signature:"synthetic signature", format:null },
  { type:"reasoning.encrypted", id:"fixture-block", index:1, data:"synthetic opaque payload" },
];

it("accepts the observed indexed tool response and replays documented reasoning intact", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  const indexedCall = {...fixtureCall,index:0};
  const assistant = {...assistantCalls(indexedCall), reasoning_details:structuredReasoning, reasoning:null, refusal:null};
  reply = res => toolReply(res,{choice:assistant,choiceIndex:{}});
  const first = await invoke(toolRequest);
  expect(first.status).toBe(200);
  expect((await first.json()).choices[0].message).toEqual(assistant);
  reply = res => toolReply(res,{choice:{role:"assistant",content:"7"},finish:"stop",generation:"gen-tool-followup"});
  expect((await invoke(toolFollowUp(assistant,toolResult()))).status).toBe(200);
  expect(sent[1].body.messages[1]).toEqual(assistant);
  expect(records()).toMatchObject([{state:"measured"},{state:"measured"}]);
});

it.each([
  ["unrecognized structures", toolParams, [{type:"fixture.unknown",data:"invalid"}]],
  ["missing endpoint support", toolParams.filter(param => param !== "reasoning"), structuredReasoning],
])("refuses structured reasoning with %s before submission", async (_reason,endpointParameters,details) => {
  await start({variant:free,lookup:toolLookup(free,{endpointParameters})});
  const assistant = {...assistantCalls(fixtureCall),reasoning_details:details};
  expect((await invoke(toolFollowUp(assistant,toolResult()))).status).toBe(403);
  expect(sent).toHaveLength(0);
  expect(records()).toHaveLength(0);
});

it("captures only bounded structural diagnostics before rejecting an upstream envelope", async () => {
  let shape, captured;
  await start({variant:free,lookup:toolLookup(free),toolDiagnostics:(body,wire,status) => {
    shape = describeToolPilotEnvelope(body,wire,status);
    captured = db.all("SELECT kind,details FROM inferenceAttemptEvents WHERE kind IN ('acknowledge','usage','finish') ORDER BY version");
    // Failure of the isolated sink must not change the protected outcome.
    throw new Error("synthetic sink failure");
  }});
  const call = {...fixtureCall,id:"fixture-confidential-id",extra_content:{fixturePrivateField:"fixture-private-value"},
    function:{...fixtureCall.function,arguments:'{"secret":"fixture-private-argument"}'}};
  reply = res => toolReply(res,{choice:{...assistantCalls(call),reasoning_details:structuredReasoning}});
  const result = await invoke(toolRequest);
  expect(result.status).toBe(502);
  expect(shape).toMatchObject({status:200,finish:"tool_calls",choiceCount:1,callCount:1,reasoningDetailCount:2,
    message:{content:"null"},calls:[{fields:{extra_content:"object"},argumentsShape:"json_object",matchesChoice:true}]});
  expect(JSON.stringify(shape)).not.toMatch(/fixture|synthetic|secret/i);
  expect(captured.map(row => row.kind)).toEqual(["acknowledge","usage"]);
  const receipt = JSON.parse(captured[0].details).providerReceipt;
  expect(receipt).toMatchObject({generationId:"gen-tool-first",attributable:true,byok:false,reportedCostUsd:"0",
    scope:{model:free,endpoint:tag,providerName:"Fixture Provider",bindingRevision:expect.any(String)}});
  expect(JSON.stringify(captured)).not.toMatch(/private-argument|confidential-id|synthetic reasoning|fixture-provider-key/i);
  expect(records()).toMatchObject([{state:"measured",measured:"0"}]);
  expect(sent).toHaveLength(1);
});

const administrativeReceipt = {
  generationId:indexedCompletion.id, model:free, providerName:"Fixture Provider", byok:false, cancelled:false,
  reportedCostUsd:"0", finishReason:"tool_calls", nativeUsage:{inputTokens:"20",outputTokens:"4",cachedInputTokens:"0",reasoningTokens:"1"},
};
const settleAttempt = (readGeneration, apply = true) => reconcileOpenRouterGeneration(db,
  { attemptId:records()[0].attemptId, readGeneration, apply, now });

function replyWithoutCharge(res, change = {}, headerId) {
  res.writeHead(200, {"content-type":"application/json", ...(headerId ? {"x-generation-id":headerId} : {})});
  const {cost: _cost, ...usage} = indexedCompletion.usage;
  res.end(JSON.stringify({...indexedCompletion,usage,...change}));
}

it("delivers the response fixture over the protected gateway and settles each call independently", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  await runtime.close();
  const gatewayKey = "pr-protected-" + "a".repeat(64);
  db.run("UPDATE apiKeys SET key=? WHERE id='pilot'",[gatewayKey]);
  db.run("INSERT INTO kv(scope,key,value) VALUES ('budgetExecutionPilot','listener',?)",
    [JSON.stringify({ provider:"openrouter",model,connectionIds:[id] })]);
  const chat = overrides => routeProtectedGatewayRequest(new Request("http://127.0.0.1/v1/chat/completions", {
    method:"POST", headers:{authorization:"Bearer "+gatewayKey,"content-type":"application/json"},
    body:JSON.stringify({model:"openrouter/"+model,max_completion_tokens:32,...overrides}),
  }), () => runtime);
  runtime = await createProtectedGateway({ db, conventionalDb:{all:()=>[]}, mode:"budget_manager", expectedKeyId:"pilot",
    budgetProofKey:proofKey, now, loopbackOrigin:"http://127.0.0.1:" + upstream.address().port });
  reply = res => {
    res.writeHead(200, {"content-type":"application/json","x-generation-id":indexedCompletion.id});
    res.end(JSON.stringify(indexedCompletion));
  };
  const first = await chat(toolRequest);
  expect(first.status).toBe(200);
  const {message} = (await first.json()).choices[0];
  expect(message).toEqual(indexedCompletion.choices[0].message);
  reply = res => toolReply(res,{choice:{role:"assistant",content:"7"},finish:"stop",generation:"gen-fixture-final"});
  const second = await chat(toolFollowUp(message,toolResult(message.tool_calls[0])));
  expect((await second.json()).choices[0].message.content).toBe("7");
  expect(records()).toMatchObject([{state:"measured",measured:"0"},{state:"measured",measured:"0"}]);
  expect(dispatches()).toHaveLength(2);
});

it("reconciles a credential-scoped generation once without changing the functional outcome", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  const response = structuredClone(indexedCompletion.choices);
  response[0].message.tool_calls[0].index = 1;
  reply = res => replyWithoutCharge(res,{choices:response});
  expect((await invoke(toolRequest)).status).toBe(502);
  expect(records()[0].state).toBe("dispatch_possible");
  const lookup = vi.fn(async () => administrativeReceipt);
  expect(await settleAttempt(lookup,false)).toMatchObject({state:"compared", settlement:"dispatch_possible",
    local:{ usage:{completeness:"complete"}, receipt:{attributable:false, measuredUsageComplete:true, reportedCostUsd:null} }});
  expect(await settleAttempt(lookup)).toMatchObject({state:"reconciled", settlement:"measured",
    local:{functionalOutcome:"provider_error"}, accounting:{providerReportedCharge:"0"}});
  expect(await settleAttempt(lookup)).toMatchObject({state:"already_settled", settlement:"measured"});
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup).toHaveBeenCalledWith(expect.objectContaining({generationId:indexedCompletion.id,connectionId:id,endpoint:tag}));
  expect(db.all("SELECT * FROM inferenceAttemptEvents WHERE kind='usage'")).toHaveLength(2);
  expect(records()).toMatchObject([{state:"measured",measured:"0"}]);
  expect(dispatches()).toHaveLength(1);
});

it.each([
  ["a different snapshot", {model:"fixture/text-2026:free"}, "generation_scope_unverified"],
  ["a different provider", {providerName:"Other"}, "generation_scope_unverified"],
  ["BYOK", {byok:true}, "generation_scope_unverified"],
  ["nonterminal lifecycle", {finishReason:null}, "generation_scope_unverified"],
  ["missing native counts", {nativeUsage:{inputTokens:"20"}}, "generation_usage_or_cost_incomplete"],
  ["conflicting counts", {nativeUsage:{inputTokens:"20",outputTokens:"5"}}, "generation_evidence_conflict"],
])("preserves the commitment on %s in the generation lookup", async (_label, change, reason) => {
  await start({variant:free,lookup:toolLookup(free)});
  reply = res => replyWithoutCharge(res);
  expect((await invoke(toolRequest)).status).toBe(200);
  expect(await settleAttempt(async () => ({...administrativeReceipt,...change}))).toMatchObject({
    state:"indeterminate", settlement:"dispatch_possible", reason });
  expect(db.all("SELECT * FROM inferenceAttemptEvents WHERE kind='usage'")).toHaveLength(1);
});

it("does not restore attribution to an old receipt without trusted route scope", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  reply = res => replyWithoutCharge(res,{model:"fixture/unknown:free"});
  expect((await invoke(toolRequest)).status).toBe(200);
  expect(await settleAttempt(async () => administrativeReceipt)).toMatchObject({
    state:"indeterminate", reason:"receipt_scope_unavailable" });
  expect(records()[0].state).toBe("dispatch_possible");
});

it("preserves conflicting header and body generation identities as indeterminate", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  reply = res => replyWithoutCharge(res,{},"gen-different-header");
  expect((await invoke(toolRequest)).status).toBe(200);
  const lookup = vi.fn();
  expect(await settleAttempt(lookup)).toMatchObject({state:"generation_unknown"});
  expect(lookup).not.toHaveBeenCalled();
  expect(records()[0].state).toBe("dispatch_possible");
});

it("does not settle the same generation on a second attempt by administrative lookup", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  reply = res => {
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify(indexedCompletion));
  };
  expect((await invoke(toolRequest)).status).toBe(200);
  reply = res => replyWithoutCharge(res);
  expect((await invoke(toolRequest)).status).toBe(200);
  const second = records().find(row => row.state === "dispatch_possible");
  expect(await reconcileOpenRouterGeneration(db,{attemptId:second.attemptId, now, apply:true,
    readGeneration:async () => administrativeReceipt})).toMatchObject({
    state:"indeterminate", reason:"generation_already_linked",
  });
  expect(records().filter(row => row.state === "measured")).toHaveLength(1);
});

it("does not move an administrative settlement into the dispatch day after the response crosses UTC midnight", async () => {
  clock = Date.UTC(2026,5,1,23,59,59,900);
  await start({variant:free,lookup:toolLookup(free)});
  reply = res => {
    clock += 200;
    replyWithoutCharge(res);
  };
  expect((await invoke(toolRequest)).status).toBe(200);
  expect(await settleAttempt(async () => administrativeReceipt)).toMatchObject({
    state:"indeterminate", reason:"generation_window_unverified",
  });
});

const assistantReasoningHistory = {
  role: "assistant", content: "OK", reasoning: "Fixture text reasoning", reasoning_content: "Fixture text reasoning",
  reasoning_details: structuredReasoning,
};
const secondTextTurn = assistant => ({ messages: [toolUser, assistant, {role:"user",content:"Continue"}] });

it("replays a Hermes text answer with structured reasoning on the next protected JSON turn", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  reply = res => toolReply(res, {choice:assistantReasoningHistory,finish:"stop",generation:"gen-hermes-text-first"});
  const first = await invoke({tools:[addTool],reasoning_effort:"low",messages:[toolUser]});
  expect(first.status).toBe(200);
  const prior = (await first.json()).choices[0].message;
  reply = res => toolReply(res, {choice:{role:"assistant",content:"SECOND OK"},finish:"stop",generation:"gen-hermes-text-second"});

  const second = await invoke({tools:[addTool],reasoning_effort:"low",...secondTextTurn(prior)});
  expect(second.status).toBe(200);
  expect((await second.json()).choices[0].message.content).toBe("SECOND OK");
  const {reasoning_content: _alias, ...expected} = assistantReasoningHistory;
  expect(sent[1].body.messages[1]).toEqual(expected);
  expect(sent[1].body.provider).toMatchObject({only:[tag],allow_fallbacks:false,require_parameters:true});
  expect(records()).toMatchObject([{state:"measured",measured:"0"},{state:"measured",measured:"0"}]);
  expect(dispatches()).toHaveLength(2);
});

it.each([
  ["a provider-internal reasoning detail", {reasoning_details:[{type:"provider.native_assistant",data:"opaque"}]}, {}, {}, 403],
  ["reasoning details on a user message", {role:"user"}, {}, {}, 403],
  ["conflicting plaintext aliases", {reasoning_content:"Different fixture"}, {}, {}, 403],
  ["a streaming request", {}, {stream:true}, {}, 403],
  ["an endpoint without reasoning capability", {}, {}, {endpointParameters:["max_tokens"]}, 403],
])("continues to reject %s before protected dispatch", async (_label, patch, body, evidence, status) => {
  await start({variant:free,lookup:toolLookup(free,evidence)});
  expect((await invoke({...secondTextTurn({...assistantReasoningHistory,...patch}),...body})).status).toBe(status);
  expect(sent).toHaveLength(0);
  expect(records()).toHaveLength(0);
});

it("counts structured reasoning on a plain assistant message against the context and body limit", async () => {
  await start({variant:free,lookup:toolLookup(free)});
  const prior = {...assistantReasoningHistory,
    reasoning_details:[{type:"reasoning.text",text:"x".repeat(1900)}]};
  const result = await invoke(secondTextTurn(prior));
  expect(result.status).toBe(403);
  expect((await result.json()).error.code).toBe("openrouter_context_unavailable");
  expect(records()).toHaveLength(0);
  expect(dispatches()).toHaveLength(0);
});

it("reserves the approved 1024 output tokens including reasoning and tool arguments", async () => {
  await start({ maxCompletionTokens: 1024, cap: "2000000", lookup: toolLookup(paid, { endpoint: { max_completion_tokens: 1024 } }) });
  reply = res => toolReply(res, { choice: { role: "assistant", content: "7" }, finish: "stop", cost: "0.00001" });
  const body = { reasoning_effort: "low", tools: [{ type: "function", function: {
    name: "sum", parameters: { type: "object", properties: { a: { type: "integer" } } },
  } }], tool_choice: "auto" };
  const denied = await invoke({ ...body, max_completion_tokens: 1025 });
  expect(await denied.json()).toEqual({ error: { code: "openrouter_output_limit_exceeded" } });
  expect(dispatches()).toHaveLength(0);
  const allowed = await invoke({ ...body, max_completion_tokens: 1024 });
  expect(allowed.status, await allowed.clone().text()).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({ max_tokens: 1024, reasoning: { effort: "low" }, tools: body.tools });
  expect(records()[0].state).toBe("measured");
  expect(BigInt(records()[0].reserved)).toBeGreaterThanOrEqual(1280000n);
});

it("limits concurrent zero-price submissions at the persistent UTC barrier", async () => {
  await start({ variant: free });
  reply = res => completion(res, { cost: "0" });
  repo.configureDailySubmissionLimit(policy.scopeId, 1);
  const results = await Promise.all([invoke(), invoke(), invoke()]);
  expect(results.map(result => result.status).sort()).toEqual([200, 429, 429]);
  for (const result of results.filter(item => item.status === 429)) {
    expect(await result.json()).toEqual({ error: { code: "daily_submission_limit_reached" } });
  }
  expect(sent).toHaveLength(1);
  expect(dispatches()).toHaveLength(1);
  expect(records()[0]).toMatchObject({ state: "measured", reserved: "0", measured: "0" });
  clock += 86_400_000;
  await createOpenRouterEvidenceStore(db, { proofKey }).refresh(id, model, discovery(model), credential(id));
  reply = res => completion(res, { cost: "0", id: "gen-fixture-next-day" });
  expect((await invoke()).status).toBe(200);
  expect(dispatches()).toHaveLength(2);
});

it.each([
  ["rate_limited", "openrouter_rate_limited", 429],
  ["upstream_unavailable", "openrouter_evidence_refresh_failed", 403],
])("distinguishes a failed refresh with %s from active evidence", async (code, reason, status) => {
  await start();
  clock += 61_000;
  const store = createOpenRouterEvidenceStore(db, { proofKey });
  await expect(store.refresh(id, model, { inspect: async () => {
    throw Object.assign(new Error("fixture"), { code });
  } }, credential(id))).rejects.toThrow("fixture");
  const response = await invoke();
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error: { code: reason } });
  expect(sent).toHaveLength(0);
});

it.each([
  ["endpoint", "openrouter_endpoint_unavailable"],
  ["price", "openrouter_tariff_changed"],
  ["approval", "openrouter_route_not_approved"],
])("reports a withheld route for %s without submitting", async (scenario, reason) => {
  const lookup = scenario === "endpoint"
    ? { endpoints: [endpoint(free, { status: 1 })] }
    : scenario === "price"
      ? { endpoints: [endpoint(free, { pricing: { prompt: "0.000001", completion: "0" } })] }
      : undefined;
  await start({ variant: free, lookup });
  if (scenario === "approval") bindings.revoke(id, model);
  const response = await invoke();
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: { code: reason } });
  expect(dispatches()).toHaveLength(0);
  expect(sent).toHaveLength(0);
});

it("reads protected operations with exact zero, withheld dispatch and daily renewal kept separate", async () => {
  await start({ variant: free });
  db.run("INSERT INTO kv(scope,key,value) VALUES ('budgetExecutionPilot','listener',?)",
    [JSON.stringify({ provider: "openrouter", model, connectionIds: [id] })]);
  repo.configureDailySubmissionLimit(policy.scopeId, 1);
  reply = res => completion(res, { cost: "0", finishReason: "length" });
  expect((await invoke()).status).toBe(200);
  expect((await invoke()).status).toBe(429);
  const operations = readProtectedOperations(db, { now: clock, proofKey });
  expect(operations).toMatchObject({
    submissions: { day: "2026-06-01", used: 1, limit: 1, remaining: 0, renewsAt: Date.UTC(2026, 5, 2) },
    pending: 0, route: { model: free, endpoint: tag, pricing: "zero_verified", freshness: "current", freeAdvertised: true, maxOutputTokens: 32 },
    attempts: [{ endpoint: tag, inputTokens: "12", outputTokens: "4", reasoningTokens: "1",
      settlement: "measured", finishReason: "length", estimateNanoUsd: "0", calculatedNanoUsd: "0", reportedUsd: "0" }],
    refusals: [{ at: clock, status: 429, code: "daily_submission_limit_reached" }],
  });
  expect(JSON.stringify(operations)).not.toContain(credential(id));
  expect(JSON.stringify(operations)).not.toContain(key);
  expect(dispatches()).toHaveLength(1);
});
