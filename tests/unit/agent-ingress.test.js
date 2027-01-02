import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adaptAgentRequest, AGENT_PATH, createAgentIngress } from "@/lib/routing/agentIngress.js";
import { markDispatchPossible } from "@/lib/routing/dispatchScope.js";
import { createOperationalGateway, createRetryingLane } from "@/lib/routing/operationalGateway.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { protectedGatewayFile } from "@/lib/routing/protectedGatewayStore.js";
import { createGuardPilotListener } from "@/lib/quota/guardPilotListener.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { createOpenRouterEvidenceStore } from "@/lib/openrouter/budgetProvider.js";
import { createOpenRouterResourceClient } from "@/lib/openrouter/client.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { createControl, startControl } from "../../scripts/hermes-dogfood-control.mjs";
import { applyChange, describeChange } from "../../scripts/hermes-dogfood-changes.mjs";
import { automaticResourceRevision } from "../../scripts/hermes-dogfood-automatic-policy.mjs";
import { setAgentAccess } from "../../scripts/hermes-dogfood-agent.mjs";

// Real stores, ledgers and planning. Only the two provider hosts are replaced by a local server.
const upstream = vi.hoisted(() => ({ origin: null }));
vi.mock("node:https", async () => {
  const { request } = await import("node:http");
  const https = (url, options, callback) => {
    if (!["api.openai.com", "openrouter.ai"].includes(url.hostname)) throw new Error("unexpected destination");
    return request(new URL(url.pathname, upstream.origin), options, callback);
  };
  return { request: https, default: { request: https } };
});
vi.setConfig({ testTimeout: 40_000, hookTimeout: 60_000 });

const free = "nvidia/nemotron-3.5-lightning:free", luna = "gpt-5.6-luna", inventoryStore = "a".repeat(64);
const MODELS = { openrouter: "openrouter/" + free, openai: "openai/" + luna, "openai-credits": "openai-credits/" + luna };
const LABELS = JSON.parse(readFileSync(resolve("..", "src/lib/routing/modelLabels.json"), "utf8"));
const STORES = { openrouter: "protected", openai: "openai", "openai-credits": "openai-credits" };
const KEYS = { openrouter: "budget-pilot-local", openai: "pilot-local", "openai-credits": "budget-pilot-local" };
const localKey = "pr-protected-" + randomBytes(32).toString("hex");
const digest = value => createHash("sha256").update(value).digest("hex");
const settings = { discoveryMinutes: 15, bodyBytes: 24576, maxCompletionTokens: 1024, dailyNanoUsd: "1000000", monthlyNanoUsd: "10000000", dailySubmissionLimit: 100,
  openai: { model: MODELS.openai, maxCompletionTokens: 1024, bodyBytes: 65536, localCap: 5_000_000, safetyMargin: 0.2 },
  openaiCredits: { model: MODELS["openai-credits"], maxCompletionTokens: 1024, bodyBytes: 65536, dailyNanoUsd: "1000000000", monthlyNanoUsd: "5000000000" } };
const tool = name => ({ type: "function", function: { name, description: "Fixture.", parameters: { type: "object", properties: {} } } });
const call = (id, name = "todo") => ({ id, type: "function", function: { name, arguments: "{}" } });
let template, state, peer, bodies, respond, dbs, lanes, listener, port, conversations, dedicated;

const init = (script, store, args, input) => execFileSync(process.execPath, [resolve("..", "scripts", script), "init", store, ...args],
  { input: JSON.stringify(input), stdio: ["pipe", "ignore", "pipe"] });
const saved = () => JSON.parse(readFileSync(join(state, "settings.json"), "utf8"));

beforeAll(async () => {
  peer = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk)).on("end", () => { const body = JSON.parse(Buffer.concat(chunks)); bodies.push(body); respond(res, body); });
  });
  await new Promise(done => peer.listen(0, "127.0.0.1", done));
  upstream.origin = `http://127.0.0.1:${peer.address().port}`;
  template = mkdtempSync(join(tmpdir(), "agent-ingress-"));
  const now = Date.now(), today = now - now % 86_400_000, policy = { mode: "fixed_daily", timeZone: "UTC", currency: "USD", eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6], zeroAdditionalChargesRequired: false };
  const base = { localApiKey: localKey, allowColdStart: true, strategy: "priority_order" }, spend = { acceptLiveSpend: true, acceptanceVersion: "estimated-spend-live-v1" };
  init("budget-manager-pilot.mjs", join(template, "protected"), [], { ...base, provider: "openrouter", model: free,
    policy: { ...policy, name: "Fixture", scopeId: "hermes-dogfood", revision: "v1", dailyLimit: settings.dailyNanoUsd, monthlyLimit: settings.monthlyNanoUsd },
    tariff: { revision: "zero-v1", currency: "USD", priceKind: "standard", rates: { input: "0", cachedInput: "0", cacheWrite: "0", output: "0", reasoning: "0" } },
    connections: [{ ...spend, providerApiKey: "sk-or-v1-fixture-only", profile: { inputPaddingPercent: 120, maxBodyBytes: 24576, maxCompletionTokens: 1024 },
      route: { endpoint: "nvidia/nvfp4", noByok: true, noPrivateRouting: true, revision: "fixture-route-v1" } }] });
  init("quota-guard-pilot.mjs", join(template, "openai"), ["--smart-router-multi"], { ...base, model: luna, inputPaddingPercent: 150, maxBodyBytes: 65536,
    maxCompletionTokens: 1024, conversation: true, reasoningEffort: "low", resumeAfterIdle: true, sameDayAdmission: true,
    previousUsage: { windowStart: today, tokens: "0" }, credentialInventory: { storeDigests: [inventoryStore] },
    connections: [{ openAiOrganizationId: "org_fixture", projectId: "proj_fixture", nominalTokens: 10_000_000, localCap: settings.openai.localCap, safetyMargin: 0.2, acceptResidualRisk: true, acceptUnknownExternalUse: true,
      scopeCheck: { method: "openai-project-key-metadata-v1", organizationId: "org_fixture", projectId: "proj_fixture", serviceAccountId: "svc_fixture", checkedAt: now },
      issuance: { object: "organization.project.service_account", api_key: { object: "organization.project.service_account.api_key", id: "key_fixture", value: "fixture-personal-credential", created_at: Math.floor(now / 1000) - 60 } } }] });
  const { dailyNanoUsd, monthlyNanoUsd } = settings.openaiCredits;
  init("budget-manager-pilot.mjs", join(template, "openai-credits"), [], { ...base, provider: "openai", model: luna,
    policy: { ...policy, scopeId: "openai-credits", revision: "credits-1", dailyLimit: dailyNanoUsd, monthlyLimit: monthlyNanoUsd },
    tariff: { revision: "credits-1", currency: "USD", priceKind: "standard", rates: { input: "0.25", cachedInput: "0.25", cacheWrite: "0.25", output: "1.20", reasoning: "1.20" } },
    connections: [{ ...spend, providerApiKey: "fixture-second-credential", profile: { conversation: true, reasoningEffort: "low", inputPaddingPercent: 150, maxBodyBytes: 65536, maxCompletionTokens: 1024 } }],
    credits: { credentialInventory: { storeDigests: [inventoryStore] },
      authorization: { source: "local_budget", budgetStartsAt: now, limitNanoUsd: monthlyNanoUsd, policyRevision: "credits-1", tariffRevision: "credits-1", approvedRates: { input: "0.25", output: "1.20" },
        approvedDailyNanoUsd: dailyNanoUsd, approvedMonthlyNanoUsd: monthlyNanoUsd, acceptedAt: now, validUntil: now + 5 * 86_400_000, riskAccepted: true },
      identity: { method: "openai-project-service-account-issuance-v1", organizationId: "org_second", projectId: "proj_second", apiKeyId: "key_second",
        serviceAccountId: "svc_second", model: luna, credentialExpiresAt: null, checkedAt: now } } });
  const db = await openQuotaPilotWriter(protectedGatewayFile(join(template, "protected")), { manageSignals: false });
  createBudgetReservationRepository(db).configureDailySubmissionLimit("hermes-dogfood", 100);
  db.close();
  writeFileSync(join(template, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
});
afterAll(async () => { rmSync(template, { recursive: true, force: true }); peer.closeAllConnections(); await new Promise(done => peer.close(done)); });

const answer = (res, body, message = { role: "assistant", content: "fine" }) => {
  const router = body.model === free;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: router ? "gen-fixture-" + bodies.length : "chatcmpl-fixture", object: "chat.completion", created: 1, model: body.model, ...(router ? { provider: "Nvidia" } : { service_tier: "default" }),
    choices: [{ index: 0, finish_reason: message.tool_calls ? "tool_calls" : "stop", message }],
    usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, ...(router ? { is_byok: false, cost: 0 } : {}) } }));
};

async function open() {
  const at = Date.now(), inventory = () => ({ observedAt: Date.now(), complete: true, stores: 1, storeDigests: [inventoryStore], fingerprints: [],
    usage: [{ organizationDigest: digest("org_fixture"), windowStart: at - at % 86_400_000, observedAt: Date.now() - 1000, counts: { [digest("other")]: "0", ...(dedicated ? { [digest(JSON.stringify(["proj_fixture", "key_fixture"]))]: dedicated } : {}) } }] });
  writeFileSync(join(state, "conventional-inventory.json"), JSON.stringify(inventory()));
  const { agent, ...current } = saved();
  const openGateway = async (name, store) => {
    const db = dbs[name] = await openQuotaPilotWriter(protectedGatewayFile(join(state, store)), { manageSignals: false });
    const budget = name !== "openai", proofKey = budget ? readFileSync(join(state, store, "proof-key")) : undefined;
    if (name === "openrouter") {
      const row = { id: free, architecture: { input_modalities: ["text"], output_modalities: ["text"] }, context_length: 1_000_000, pricing: { prompt: "0", completion: "0" },
        supported_parameters: ["max_tokens", "reasoning", "tools", "tool_choice"] };
      const client = createOpenRouterResourceClient({ fetcher: async url => Response.json({ data: url.endsWith("/key") ? { limit: null, limit_remaining: null, usage: 0 }
        : url.includes("/endpoints") ? { id: free, endpoints: [{ model_id: free, tag: "nvidia/nvfp4", provider_name: "Nvidia", status: 0, context_length: 1_000_000, max_prompt_tokens: null,
          max_completion_tokens: 65536, supported_parameters: row.supported_parameters, pricing: { prompt: "0", completion: "0" } }] } : [row] }) });
      await createOpenRouterEvidenceStore(db, { proofKey }).refresh(db.get("SELECT id FROM providerConnections").id, free, client, "sk-or-v1-fixture-only");
    }
    const gateway = await createProtectedGateway({ db, mode: budget ? "budget_manager" : "quota_guard", expectedKeyId: KEYS[name], budgetProofKey: proofKey, timeoutMs: 5000,
      ...(name === "openrouter" ? { conventionalDb: { all: () => [] }, budgetUnsettledScope: "hermes-dogfood", agent: Boolean(agent) } : { conventionalCredentialInventory: inventory }) });
    return { ...gateway, async close(options) { await gateway.close(options); db.close(); } };
  };
  // The same lanes as the gateway process, each with its own store, owner and suspension.
  for (const [name, store] of Object.entries(STORES)) {
    const lane = createRetryingLane({ closedCode: "lane_closed", intervalMs: 3_600_000, open: () => openGateway(name, store) });
    await lane.start();
    if (lane.reason() !== null) throw new Error(name + ": " + lane.reason());
    const section = { openrouter: current, openai: current.openai, "openai-credits": current.openaiCredits }[name];
    lanes[name] = { ...lane, model: MODELS[name], label: LABELS[MODELS[name]], maxBodyBytes: section.bodyBytes, maxCompletionTokens: section.maxCompletionTokens, ...(name === "openai-credits" ? { forwardAs: "openai" } : {}) };
  }
  const operational = createOperationalGateway(lanes, "openrouter", { readAutomatic: () => saved().automatic ?? null, readRevision: name => automaticResourceRevision(state, name, saved()) });
  const ingress = createAgentIngress(operational, lanes, { conversations, isApproved: () => Boolean(saved().agent) });
  listener = createGuardPilotListener({ handle: request => new URL(request.url).pathname === AGENT_PATH ? ingress.handle(request) : operational.handle(request) },
    { paths: ["/v1/chat/completions", AGENT_PATH], maxBodyBytes: Math.max(...Object.values(lanes).map(lane => lane.maxBodyBytes)) });
  await new Promise(done => listener.listen(port ?? 0, "127.0.0.1", done));
  port = listener.address().port;
}
async function shut() {
  if (listener) await new Promise(done => { listener.close(done); listener.closeAllConnections(); });
  for (const lane of Object.values(lanes)) await lane.close();
  listener = undefined; lanes = {}; dbs = {};
}
beforeEach(async () => {
  state = mkdtempSync(join(tmpdir(), "agent-state-"));
  execFileSync("cp", ["-a", template + "/.", state]);
  bodies = []; respond = answer; dbs = {}; lanes = {}; port = undefined; conversations = new Map(); dedicated = null;
});
afterEach(async () => { await shut(); rmSync(state, { recursive: true, force: true }); });

const approveAutomatic = async order => { const change = { type: "automatic", order }; await applyChange(state, change, (await describeChange(state, change)).basis); };
const enabled = async order => { await setAgentAccess(state, true); if (order) await approveAutomatic(order); await open(); };
async function send(body, { conversation = "conversation-1", path = AGENT_PATH, signal, key = localKey } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", signal, body: JSON.stringify(body),
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...(conversation ? { "x-piporouter-conversation": conversation } : {}) } });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, json: text.startsWith("{") ? JSON.parse(text) : null };
}
// The shape that Hermes v1.1.2 sends, measured against a local server.
const turn = (model, extra = {}) => ({ model, messages: [{ role: "developer", content: "x".repeat(9000) }, { role: "user", content: "hello" }],
  tools: [tool("todo"), tool("terminal")], reasoning_effort: "medium", stream: true, stream_options: { include_usage: true }, ...extra });
const spent = name => dbs[name].all(name === "openai" ? "SELECT state FROM quotaEnforcementDecisions" : "SELECT state FROM budgetCommitments").map(row => row.state);

describe("a full agent on the protected resources", () => {
  it.each(Object.keys(MODELS))("runs a tool loop on %s and settles each step in its own ledger", async name => {
    await enabled();
    respond = (res, body) => answer(res, body, bodies.length === 1 ? { role: "assistant", content: null, tool_calls: [call("call_a"), call("call_b", "terminal")] } : undefined);
    const first = await send(turn(MODELS[name]));
    expect(first.status, first.text).toBe(200);
    expect(first.headers.get("content-type")).toBe("text/event-stream");
    const chunks = first.text.trim().split("\n\n").map(line => line.slice(6));
    expect(chunks.pop()).toBe("[DONE]");
    const [start, end, usage] = chunks.map(line => JSON.parse(line));
    expect(start.choices[0].delta.tool_calls.map(item => [item.index, item.id])).toEqual([[0, "call_a"], [1, "call_b"]]);
    expect([end.choices[0].finish_reason, usage.choices, usage.usage.total_tokens, start.model]).toEqual(["tool_calls", [], 1100, MODELS[name]]);
    const openAi = name !== "openrouter";
    expect(first.headers.get("x-piporouter-adjusted")).toBe("max_completion_tokens" + (openAi ? ",reasoning_effort" : ""));
    expect(bodies[0]).toMatchObject({ stream: false, tools: [tool("todo"), tool("terminal")], ...(openAi ? { reasoning_effort: "none", max_completion_tokens: 4096 } : { reasoning: { effort: "medium" }, max_tokens: 4096 }) });
    const history = [...turn("").messages, { role: "assistant", content: "", tool_calls: [call("call_a"), call("call_b", "terminal")], reasoning_content: "thought" },
      { role: "tool", tool_call_id: "call_a", content: "[]" }, { role: "tool", tool_call_id: "call_b", content: "y".repeat(120_000) }];
    const second = await send({ ...turn(MODELS[name], { messages: history }), stream: false });
    expect(second.json.choices[0].message.content).toBe("fine");
    expect(second.headers.get("x-piporouter-adjusted")).toBe("max_completion_tokens" + (openAi ? ",reasoning_effort,reasoning_history" : ""));
    expect(spent(name)).toEqual(["measured", "measured"]);
    for (const other of Object.keys(MODELS).filter(item => item !== name)) expect(spent(other)).toEqual([]);
  });

  it("changes nothing until the owner approves, and returns to the text limits when turned off", async () => {
    await open();
    expect((await send(turn(MODELS.openai))).json.error).toMatchObject({ code: "agent_access_not_approved", message: expect.stringContaining("Nothing was sent") });
    expect((await send({ ...turn(MODELS.openai), stream: false }, { path: "/v1/chat/completions" })).status).toBe(400);
    await shut();
    expect(await setAgentAccess(state, true)).toEqual(Object.keys(MODELS));
    expect(await setAgentAccess(state, true)).toEqual(Object.keys(MODELS)); // safe to repeat
    expect(saved()).toMatchObject({ dailySubmissionLimit: 100, dailyNanoUsd: "1000000", openai: { localCap: 5_000_000, bodyBytes: 262_144 }, openaiCredits: { dailyNanoUsd: "1000000000" } });
    await setAgentAccess(state, false);
    expect(saved()).toEqual(settings);
    await open();
    const text = { model: MODELS.openai, messages: [{ role: "user", content: "hello" }], max_completion_tokens: 1024 };
    expect((await send(text, { path: "/v1/chat/completions" })).status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].reasoning_effort).toBe("low");
  });

  it("returns each resource to its own earlier limits, after repeated or interrupted activations", async () => {
    // Limits that differ from the defaults and from each other.
    const own = { openrouter: 700, openai: 500, "openai-credits": 300 };
    await applyChange(state, { type: "openrouter_limits", maxCompletionTokens: own.openrouter }, (await describeChange(state, { type: "openrouter_limits", maxCompletionTokens: own.openrouter })).basis);
    const limitsIn = async () => {
      const rows = {};
      for (const [name, store] of Object.entries(STORES)) {
        const db = await openQuotaPilotWriter(protectedGatewayFile(join(state, store)), { manageSignals: false });
        const profile = name === "openai" ? JSON.parse(db.get("SELECT settings FROM quotaGuardPolicies").settings).estimator
          : JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionBindings'").value).profile;
        rows[name] = [profile.maxBodyBytes, profile.maxCompletionTokens, profile.tools];
        db.close();
      }
      return rows;
    };
    const smaller = settingsNow => ({ ...settingsNow, openai: { ...settingsNow.openai, maxCompletionTokens: own.openai, bodyBytes: 40_000 }, openaiCredits: { ...settingsNow.openaiCredits, maxCompletionTokens: own["openai-credits"], bodyBytes: 50_000 } });
    writeFileSync(join(state, "settings.json"), JSON.stringify(smaller(saved())));
    const before = saved();
    const original = { openrouter: [24576, 700, undefined], openai: [40_000, 500, undefined], "openai-credits": [50_000, 300, undefined] };
    await setAgentAccess(state, true);
    expect(await limitsIn()).toEqual({ openrouter: [262_144, 4096, undefined], openai: [262_144, 4096, true], "openai-credits": [262_144, 4096, true] });
    // The owner lowers one limit meanwhile. Another activation keeps it and the earlier values.
    const lower = { type: "openrouter_limits", maxCompletionTokens: 2000 };
    await applyChange(state, lower, (await describeChange(state, lower)).basis);
    await setAgentAccess(state, true);
    expect((await limitsIn()).openrouter).toEqual([262_144, 2000, undefined]);
    // Interrupted after a store was written and before its settings were.
    const raised = saved();
    await setAgentAccess(state, false);
    expect(saved()).toEqual(before);
    expect(await limitsIn()).toEqual(original);
    writeFileSync(join(state, "settings.json"), JSON.stringify(raised));
    await setAgentAccess(state, false);
    await setAgentAccess(state, true);
    writeFileSync(join(state, "settings.json"), JSON.stringify(before));
    await setAgentAccess(state, true);
    await setAgentAccess(state, false);
    await setAgentAccess(state, false);
    expect(saved()).toEqual(before);
    expect(await limitsIn()).toEqual(original);
  });

  it("leaves the model's own tool mistakes to the agent", async () => {
    await enabled();
    const wrong = { ...call("call_a", "unknown_tool"), function: { name: "unknown_tool", arguments: "{broken" } };
    for (const name of ["openrouter", "openai"]) {
      respond = (res, body) => answer(res, body, { role: "assistant", content: null, tool_calls: [wrong] });
      expect((await send({ ...turn(MODELS[name]), stream: false })).json.choices[0].message.tool_calls).toEqual([wrong]);
      respond = answer;
      const steps = [1, 2].flatMap(() => [{ role: "assistant", content: "", tool_calls: [wrong] }, { role: "tool", tool_call_id: "call_a", content: "Unknown tool." }]);
      expect((await send(turn(MODELS[name], { messages: [{ role: "user", content: "hello" }, ...steps] }))).status).toBe(200);
      expect((await send(turn(MODELS[name], { messages: [{ role: "user", content: "hello" }, steps[1]] }))).status).toBe(400);
      expect(spent(name)).toEqual(["measured", "measured"]);
    }
  });

  it("finishes and measures an answer that the client stopped waiting for", async () => {
    await enabled();
    let reached;
    const dispatched = new Promise(done => { reached = done; });
    respond = (res, body) => { reached(); setTimeout(() => answer(res, body), 300); };
    const stop = new AbortController(), first = send(turn(MODELS.openai), { signal: stop.signal }).catch(error => error.name);
    await dispatched;
    stop.abort();
    expect(await first).toBe("AbortError");
    // The next turn waits for the earlier one instead of finding it unresolved.
    expect((await send(turn(MODELS.openai))).status).toBe(200);
    expect(spent("openai")).toEqual(["measured", "measured"]);
  });

  it("queues simultaneous requests of one resource, and drops one whose client left before its turn", async () => {
    await enabled();
    let active = 0, most = 0;
    respond = (res, body) => { most = Math.max(most, ++active); setTimeout(() => { active--; answer(res, body); }, 100); };
    const stop = new AbortController();
    const all = [send(turn(MODELS.openai)), send(turn(MODELS.openai)), send(turn(MODELS.openai), { signal: stop.signal }).catch(() => "left")];
    setTimeout(() => stop.abort(), 50);
    const [one, two, three] = await Promise.all(all);
    expect([one.status, two.status, three, most]).toEqual([200, 200, "left", 1]);
    await send(turn(MODELS.openai));
    expect(bodies).toHaveLength(3);
  });

  it("explains a refusal, and never invites a repeat after a possible dispatch", async () => {
    await enabled();
    const image = { role: "user", content: [{ type: "image_url", image_url: { url: "data:," } }] };
    expect((await send(turn(MODELS.openai, { messages: [image] }))).json.error).toMatchObject({ code: "agent_content_unsupported" });
    expect((await send(turn(MODELS.openai, { response_format: {} }))).json.error).toMatchObject({ code: "agent_field_unsupported", param: "response_format" });
    expect((await send(turn("openai/other"))).status).toBe(404);
    expect((await send(turn(MODELS.openai), { key: "pr-protected-" + "0".repeat(64) })).status).toBe(401);
    expect((await send(turn(MODELS.openai, { messages: [{ role: "user", content: "z".repeat(261_000) }] }))).status).toBe(200);
    const long = await send(turn(MODELS.openai, { messages: [{ role: "user", content: "é".repeat(131_000) }] }));
    expect([long.status, long.json?.error.message]).toEqual([413, expect.stringMatching(/too large.*Nothing was sent/)]);
    expect(bodies).toHaveLength(1);
    respond = res => { res.writeHead(500, { "content-type": "application/json" }); res.end('{"error":{"message":"private detail"}}'); };
    const failed = await send(turn(MODELS.openai));
    expect(failed).toMatchObject({ status: 400, json: { error: { code: "submission_not_repeated", message: expect.stringContaining("answered HTTP 500") } } });
    expect(failed.headers.get("x-should-retry")).toBe("false");
    expect(failed.text).not.toContain("private detail");
    respond = answer;
    expect((await send(turn(MODELS.openai))).json.error.message).toContain("Nothing was sent");
    expect((await send(turn(MODELS["openai-credits"]))).status).toBe(200); // independent of the paused one
    expect(bodies).toHaveLength(3);
  });

  // Each body imitates a refusal of the gateway or a text that makes an agent shorten or repeat the turn.
  const hostile = [[413, { code: "guard_pilot_body_too_large" }], [429, { code: "daily_submission_limit_reached" }], [401, { code: "protected_key_invalid" }],
    [408, { code: "timeout" }], [503, { code: "protected_gateway_unavailable" }],
    [400, { code: "context_length_exceeded", message: "Maximum context length exceeded. Rate limit reached, try again in 1s." }]];
  it.each(Object.keys(MODELS).flatMap(name => hostile.map(([status, error]) => [name, status, error])))("does not let %s's own HTTP %i look like a refusal before the dispatch", async (name, status, error) => {
    await enabled();
    respond = res => { res.writeHead(status, { "content-type": "application/json", "retry-after": "1", "x-should-retry": "true" }); res.end(JSON.stringify({ error })); };
    const failed = await send(turn(MODELS[name]));
    expect([failed.status, failed.headers.get("x-should-retry"), failed.headers.get("retry-after")]).toEqual([400, "false", null]);
    expect(failed.json.error).toEqual({ type: "piporouter_refusal", code: "submission_not_repeated",
      message: `This turn may have reached the provider, which answered HTTP ${status}. PipoRouter will not repeat it. Run ./manage status. (submission_not_repeated)` });
    expect(bodies).toHaveLength(1);
  });

  it.each(Object.keys(MODELS))("does not invite a repeat after a timeout, a lost connection or an unusable answer from %s", async name => {
    for (const fault of [() => {}, res => res.destroy(), res => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"choices":[{}]}'); }]) {
      await enabled(); // each fault starts from a clean copy
      respond = fault; bodies = [];
      const failed = await send(turn(MODELS[name]));
      expect([failed.status, failed.json.error.code, failed.json.error.message]).toEqual([400, "submission_not_repeated", expect.stringContaining("no usable answer arrived")]);
      expect(bodies).toHaveLength(1);
      await shut();
      rmSync(state, { recursive: true, force: true }); mkdirSync(state); execFileSync("cp", ["-a", template + "/.", state]);
    }
  }, 20_000);

  describe("recovery of an unknown result", () => {
    const lost = res => res.destroy();
    const cli = (...args) => new Promise(done => execFile(process.execPath, ["--no-warnings", resolve("..", "scripts/hermes-dogfood-resolve.mjs"), ...args],
      { env: { PATH: "/usr/bin:/bin", DOGFOOD_STATE: state } }, (error, stdout, stderr) => done({ status: error?.code ?? 0, stdout, stderr })));
    const kept = () => dbs.openai.all("SELECT key FROM kv WHERE scope='retainedExposure'").length + dbs["openai-credits"].all("SELECT key FROM kv WHERE scope='retainedExposure'").length;

    it.each(["openai", "openai-credits"])("shows the effect, pauses only %s and opens it again with the reservation counted", async name => {
      await enabled(["openrouter", name]);
      respond = lost;
      await send(turn(MODELS[name]));
      respond = answer;
      const other = name === "openai" ? "openai-credits" : "openai", change = { type: "retain_unresolved", resource: name };
      expect((await send(turn(MODELS[name]))).json.error.message).toContain("Nothing was sent");
      expect((await send(turn(MODELS[other]))).status).toBe(200);
      expect((await send(turn(MODELS.openrouter))).status).toBe(200);
      // OpenAI did process it, and its next report counts it under this key.
      dedicated = name === "openai" ? "900" : null;
      // Holds the change in the middle of the suspension, to look at every lane from outside.
      const others = Object.keys(MODELS).filter(item => item !== name), untouched = others.map(item => [lanes[item].snapshot(), dbs[item]]);
      let entered, release;
      const during = new Promise(done => { entered = done; }), gate = new Promise(done => { release = done; });
      const suspend = lanes[name].suspend;
      lanes[name].suspend = (apply, recheck) => suspend(async () => { entered(); await gate; return apply(); }, recheck);
      const control = createControl({ state, lanes });
      const before = (await control("GET", "/resources")).body.resources.find(item => item.resource === name);
      expect(before).toMatchObject({ pending: 1, retained: 0, reason: { code: "unresolved_submission" } });
      const { status, body: plan } = await control("POST", "/preview", { change });
      expect(status, JSON.stringify(plan)).toBe(200);
      expect(plan).toMatchObject({ resource: name, unchanged: false, endsAutomaticApproval: false,
        current: { submissions: [{ outcome: "no_answer", httpStatus: null, reserved: plan.proposed.retained }] }, proposed: { after: { reason: null } } });
      expect(plan.terms.includes("retain_tier_unknown")).toBe(name === "openai-credits"); // only its price depends on the tier
      const room = name === "openai" ? plan.proposed.after.local : plan.proposed.after.day;
      expect(room.used).toBe(plan.proposed.retained);
      expect(kept()).toBe(0);
      const approve = { change, confirmation: plan.confirmation };
      expect((await control("POST", "/apply", approve)).body.code).toBe("confirmation_required");
      const sent = bodies.length;
      const applying = control("POST", "/apply", { ...approve, accepted: true });
      await during;
      expect(lanes[name].reason()).toBe("changing");
      expect((await send(turn(MODELS[name]))).json.error.message).toContain("Nothing was sent");
      expect(bodies.length).toBe(sent);
      for (const item of others) expect((await send(turn(MODELS[item]))).status).toBe(200);
      expect(others.map(item => [lanes[item].snapshot(), dbs[item]])).toEqual(untouched);
      expect(bodies.length).toBe(sent + others.length);
      release();
      expect(await applying).toEqual({ status: 200, body: { applied: true } });
      expect(lanes[name].reason()).toBe(null);
      expect((await control("POST", "/apply", { ...approve, accepted: true })).body.code).toBe("state_changed");
      expect([bodies.length, kept(), spent(name)]).toEqual([sent + others.length, 1, ["dispatch_possible"]]);
      expect((await control("POST", "/preview", { change })).body.unchanged).toBe(true);
      const reopened = await send(turn(MODELS[name]));
      expect(reopened.status, reopened.text).toBe(200);
      expect(spent(name)).toEqual(["dispatch_possible", "measured"]);
      expect((await control("GET", "/resources")).body.resources.find(item => item.resource === name)).toMatchObject({ pending: 0, retained: 1 });
      expect((await send(turn("piporouter/auto"), { conversation: "later" })).status).toBe(200); // the approval of automatic selection stands
    });

    it("works from the terminal, with the gateway running or stopped", async () => {
      await enabled();
      respond = lost;
      for (const name of ["openai", "openai-credits"]) await send(turn(MODELS[name]));
      respond = answer;
      const server = await startControl({ state, lanes });
      try {
        const shown = await cli("openai", "running");
        expect(shown.status, shown.stderr).toBe(0);
        expect(shown.stdout).toMatch(/no answer arrived[\s\S]*not a confirmed charge[\s\S]*can open again[\s\S]*Nothing was changed/);
        expect(kept()).toBe(0);
        expect((await cli("openai", "running", "--approve")).stdout).toContain("Approved.");
        expect((await cli("openai", "running", "--approve")).stdout).toContain("No submission of this resource needs a decision");
        expect((await send(turn(MODELS.openai))).status).toBe(200);
        expect((await cli("openai-credits", "stopped", "--approve")).status).toBe(2); // the running owner keeps the store
        await shut();
        expect((await cli("openai-credits", "stopped", "--approve")).stdout).toMatch(/USD 0\.\d+[\s\S]*Approved\./);
        await open();
        expect((await send(turn(MODELS["openai-credits"]))).status).toBe(200);
        expect((await cli("openrouter", "running")).status).toBe(2);
      } finally { await new Promise(done => server.close(done)); }
    });
  });

  it.each(["openai", "openai-credits"])("serves %s by its friendly name, with the same id, ledger and refusals", async name => {
    await enabled();
    for (const model of [LABELS[MODELS[name]], MODELS[name]]) {
      const response = await send(turn(model, { stream: false }));
      expect([response.status, response.headers.get("x-piporouter-model"), response.json.model]).toEqual([200, MODELS[name], model]);
    }
    expect(bodies.map(body => body.model)).toEqual([luna, luna]);
    expect(spent(name)).toEqual(["measured", "measured"]);
    expect(spent(name === "openai" ? "openai-credits" : "openai")).toEqual([]);
    for (const model of ["GPT-5.6 Luna", undefined, null]) expect((await send(turn(model))).json.error.code).toBe("agent_model_unknown");
  });

  it("keeps the status of a refusal before the dispatch", async () => {
    await enabled();
    expect((await send(turn(MODELS.openrouter))).status).toBe(200);
    dbs.openrouter.run("UPDATE kv SET value='1' WHERE scope='budgetDailySubmissionLimits'");
    const limited = await send(turn(MODELS.openrouter));
    expect([limited.status, limited.json.error.code]).toEqual([429, "daily_submission_limit_reached"]);
    expect(limited.json.error.message).toContain("Nothing was sent");
    expect(bodies).toHaveLength(1);
  });

  it("keeps an automatic conversation with its resource, also after a restart", async () => {
    await enabled(["openai", "openrouter"]);
    const first = await send(turn("piporouter/auto"));
    expect([first.status, first.headers.get("x-piporouter-model")]).toEqual([200, MODELS.openai]);
    const next = { messages: [...turn("").messages, { role: "assistant", content: "fine" }, { role: "user", content: "more" }] };
    await shut(); await open();
    expect((await send(turn("piporouter/auto", next))).headers.get("x-piporouter-resource")).toBe("openai");
    expect((await send(turn("piporouter/auto", next), { conversation: "another" })).json.error.code).toBe("automatic_conversation_bound");
    expect((await send(turn("piporouter/auto"), { conversation: null })).json.error.code).toBe("agent_conversation_required");
    await approveAutomatic(["openrouter"]);
    expect((await send(turn("piporouter/auto", next))).json.error.code).toBe("automatic_routing_not_approved");
    expect((await send(turn("piporouter/auto"), { conversation: "new" })).headers.get("x-piporouter-resource")).toBe("openrouter");
    expect(bodies.map(body => body.model)).toEqual([luna, luna, free]);
  });

  it("starts simultaneous first messages in the owner's order", async () => {
    await enabled(["openai", "openrouter"]);
    respond = (res, body) => setTimeout(() => answer(res, body), 100);
    const results = await Promise.all(["a", "b"].map(conversation => send(turn("piporouter/auto"), { conversation })));
    expect(results.map(item => item.headers.get("x-piporouter-resource"))).toEqual(["openai", "openai"]);
  });
});

it.each([
  [{ role: "assistant", content: null, tool_calls: "invalid" }],
  ["invalid"],
  [[{ role: "assistant", content: "invalid" }]],
])("refuses a malformed response envelope without inviting another dispatch", async message => {
  const lanes = { openai: { model: MODELS.openai, maxCompletionTokens: 4096 } };
  const operational = { handle: async () => {
    markDispatchPossible();
    return Response.json({ model: luna, choices: [{ message, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 42, completion_tokens: 2, total_tokens: 44 } });
  } };
  const ingress = createAgentIngress(operational, lanes, { conversations: new Map(), isApproved: () => true });
  const response = await ingress.handle(new Request("http://127.0.0.1" + AGENT_PATH, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(turn(MODELS.openai)),
  }));
  expect(response.status).toBe(400);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect((await response.json()).error.code).toBe("submission_not_repeated");
});

it("adapts only what the contract names", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }];
  expect(adaptAgentRequest({ model: "m", messages, max_tokens: 10, temperature: 0.3, tools: [], tool_choice: "auto" }, "openrouter", 100))
    .toEqual({ body: { model: "m", messages: [{ role: "user", content: "a\nb" }], max_completion_tokens: 10 }, adjusted: ["temperature"] });
  for (const input of [null, [], {}, { messages: [null] }, { messages, max_tokens: 0 }]) expect(adaptAgentRequest(input, "openai", 100).refusal).toBe("agent_request_invalid");
});

describe("./manage hermes", () => {
  let instance, home;
  const original = "# mine\nmodel:\n  default: gpt-5.6-luna # keep\n  provider: openai-api\ndisplay: {skin: default}\n";
  const run = (...args) => spawnSync("python3", ["-B", join(instance, "connect.py"), ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: instance } });
  beforeEach(() => {
    instance = mkdtempSync(join(tmpdir(), "hermes-connect-")); home = join(instance, ".hermes");
    mkdirSync(join(home, "profiles/trader"), { recursive: true });
    for (const store of ["protected", "openai"]) { mkdirSync(join(instance, "runtime", store, "db"), { recursive: true }); writeFileSync(join(instance, "runtime", store, "db/data.sqlite"), ""); }
    copyFileSync(resolve("..", "scripts/hermes-dogfood/connect.py"), join(instance, "connect.py"));
    mkdirSync(join(instance, "source/src/lib/routing"), { recursive: true });
    copyFileSync(resolve("..", "src/lib/routing/modelLabels.json"), join(instance, "source/src/lib/routing/modelLabels.json"));
    writeFileSync(join(instance, "runtime/settings.json"), JSON.stringify({ ...settings, agent: { version: "agent-access-v1" } }));
    writeFileSync(join(instance, "runtime/client.key"), localKey);
    writeFileSync(join(home, "profiles/trader/config.yaml"), original);
  });
  afterEach(() => rmSync(instance, { recursive: true, force: true }));

  it.each([["no providers", original], ["another provider", original + "providers:\n    mine:\n        base_url: http://x/v1\n"]])("adds one provider beside %s and removes exactly that", (_label, text) => {
    writeFileSync(join(home, "config.yaml"), text, { mode: 0o600 });
    const { status, stdout, stderr } = run("on");
    expect(status, stderr).toBe(0);
    for (const model of ["piporouter/auto", MODELS.openrouter, "GPT-5.6 Luna — Daily Quota"]) expect(stdout).toContain(model);
    expect(stdout).not.toContain("API Credits"); // not provisioned here
    const changed = readFileSync(join(home, "config.yaml"), "utf8");
    expect(changed).toContain("key_cmd: cat " + join(instance, "runtime/client.key"));
    expect(changed).not.toContain(localKey);
    expect(run("on").status).toBe(1);
    expect(run("off").status).toBe(0);
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toBe(text);
    expect(readFileSync(join(home, "profiles/trader/config.yaml"), "utf8")).toBe(original);
  });

  it.each([["the main profile", "", ""], ["another provider", "profiles/trader", "providers:\n    mine:\n        base_url: http://x/v1\n"]])("refreshes only its own entry, with %s", (_label, profile, providers) => {
    const file = join(home, profile, "config.yaml"), labels = join(instance, "source/src/lib/routing/modelLabels.json"), names = readFileSync(labels, "utf8");
    // A default saved with the canonical id, from before the names existed.
    const text = original.replace("gpt-5.6-luna #", "openai/gpt-5.6-luna #").replace("openai-api", "piporouter") + providers;
    writeFileSync(file, text); chmodSync(file, 0o600);
    expect(run("refresh", join(home, profile)).stderr).toContain("The marked block is not in config.yaml");
    writeFileSync(labels, "{}");
    expect(run("on", join(home, profile)).status).toBe(0);
    // Hermes itself can write a setting before the closing mark.
    const mark = readFileSync(file, "utf8").split("\n").find(line => line.includes("# END PipoRouter")), own = profile ? "" : "gateway:\n  multiplex_profiles: true\n";
    const old = readFileSync(file, "utf8").replace(mark, own + mark);
    writeFileSync(file, old); writeFileSync(labels, names);
    const done = run("refresh", join(home, profile));
    expect(done.status, done.stderr).toBe(0);
    const fresh = readFileSync(file, "utf8");
    expect(fresh).toBe(old.replace("openai/gpt-5.6-luna:", "GPT-5.6 Luna — Daily Quota:"));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(run("refresh", join(home, profile)).stdout).toContain("already up to date");
    expect(readFileSync(file, "utf8")).toBe(fresh);
    expect(run("off", join(home, profile)).status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(text + own);
  });

  it("refuses an unapproved gateway or an unexpected file without touching it", () => {
    writeFileSync(join(home, "config.yaml"), original + "providers: {}\n");
    expect(run("on").stderr).toContain("unexpected form");
    expect(run("off").stderr).toContain("hermes config unset providers.piporouter");
    writeFileSync(join(instance, "runtime/settings.json"), JSON.stringify(settings));
    expect(run("on").stderr).toContain("./manage agent on --approve");
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toBe(original + "providers: {}\n");
    expect(existsSync(join(home, "config.yaml.before-piporouter"))).toBe(false);
  });
});
