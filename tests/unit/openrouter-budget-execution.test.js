import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBudgetExecutionBindings } from "@/lib/budget/budgetSimulationBindings.js";
import { BUDGET_EXECUTION_RISK_VERSION, OPENROUTER_BUDGET_LIVE_EPOCH } from "@/lib/budget/budgetExecutionConstants.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { createOpenRouterBudgetProvider, createOpenRouterEvidenceStore } from "@/lib/openrouter/budgetProvider.js";
import { createOpenRouterResourceClient } from "@/lib/openrouter/client.js";
import { describeFreeDiscovery, readFreeExecutionObservation } from "@/lib/openrouter/freeDiscovery.js";
import { readOpenRouterFreeAdmin } from "@/lib/openrouter/freeDiscoveryAdmin.js";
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
  id: generationId = "gen-fixture-id" } = {}) {
  res.writeHead(status, { "content-type": "application/json" });
  const body = { id: generationId, model: returned, provider: providerName, choices: [{ finish_reason: "stop" }],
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

async function start({ variant = paid, approved = route, preferences = {}, cap = policy.dailyLimit, two = false, lookup, timeoutMs = 120 } = {}) {
  model = variant;
  repo.savePolicy({ ...policy, dailyLimit: cap });
  repo.saveTariff({ scopeId: policy.scopeId, model, provider: "openrouter", revision: "t1", currency: "USD", priceKind: "standard",
    rates: variant === free ? Object.fromEntries(Object.keys(rates).map(name => [name, "0"])) : rates });
  const members = two ? [id, alt] : [id];
  for (const connectionId of members) {
    const stamp = new Date(clock - 1000).toISOString();
    db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
      VALUES (?,'openrouter','apikey',1,?,?,?)`, [connectionId, JSON.stringify({ apiKey: credential(connectionId) }), stamp, stamp]);
    bindings.enable({ connectionId, scopeId: policy.scopeId, model, enabled: true, riskAccepted: true,
      acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION, profile, route: approved });
  }
  db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
    VALUES ('pilot',?,1,?,1,?,?)`, [key, new Date(clock).toISOString(), JSON.stringify(["openrouter/" + model]),
    JSON.stringify({ mode: "restricted", connectionIds: members })]);
  writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), strategy: "lowest_estimated_cost", allowMonetarySpend: true,
    allowedModes: ["budget_manager"], priorityOrder: members, ...preferences });
  const store = createOpenRouterEvidenceStore(db, { proofKey });
  evidence = await store.refresh(id, model, discovery(model, lookup), credential(id));
  if (two) await store.refresh(alt, model, discovery(model, lookup), credential(alt));
  provider = createOpenRouterBudgetProvider({ db, model, now, proofKey });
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
  expect(await stale.json()).toEqual({error:{code:"openrouter_route_or_pricing_unavailable"}});
  expect((await routeProtectedGatewayRequest(chat("/v1/responses"), () => runtime)).status).toBe(403);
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
