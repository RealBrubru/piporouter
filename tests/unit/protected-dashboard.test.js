import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRetryingLane } from "@/lib/routing/operationalGateway.js";
import { protectedGatewayFile } from "@/lib/routing/protectedGatewayStore.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { claimGuardPilotOwner } from "@/lib/quota/guardPilotFiles.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { createControl, startControl } from "../../scripts/hermes-dogfood-control.mjs";
import { applyChange, describeChange, updateSettings } from "../../scripts/hermes-dogfood-changes.mjs";

const auth = vi.hoisted(() => ({ session: null }));
vi.mock("@/lib/auth/dashboardSession.js", () => ({ dashboardAuthCookieName: () => "x", getDashboardAuthSession: async () => auth.session,
  verifyDashboardAuthToken: async () => auth.session !== null, verifyDashboardPassword: async password => password === "right" }));
vi.setConfig({ testTimeout: 30_000 });

const localKey = "pr-protected-" + randomBytes(32).toString("hex");
const routerKey = "sk-or-v1-fixture-only", openAiKey = "fixture-transport-credential", routerModel = "nvidia/nemotron-3.5-lightning:free";
const settings = { discoveryMinutes: 15, bodyBytes: 24576, maxCompletionTokens: 1024, dailyNanoUsd: "1000000", monthlyNanoUsd: "10000000", dailySubmissionLimit: 20,
  openai: { model: "openai/gpt-5.6-luna", maxCompletionTokens: 1024, bodyBytes: 65536, localCap: 100_000, safetyMargin: 0.2, conventionalStores: ["/x/data.sqlite"] },
  openaiCredits: { model: "openai-credits/gpt-5.6-luna", bodyBytes: 65536, dailyNanoUsd: "1", monthlyNanoUsd: "1" } };
let template, state, control, lanes, suspended;

const init = (script, store, args, input) => execFileSync(process.execPath, [resolve("..", "scripts", script), "init", store, ...args],
  { input: JSON.stringify(input), stdio: ["pipe", "ignore", "pipe"] });
beforeAll(async () => {
  template = mkdtempSync(join(tmpdir(), "protected-dashboard-"));
  const now = Date.now();
  init("budget-manager-pilot.mjs", join(template, "protected"), [], { provider: "openrouter", model: routerModel, localApiKey: localKey, allowColdStart: true, strategy: "priority_order",
    policy: { name: "Fixture", scopeId: "hermes-dogfood", revision: "v1", mode: "fixed_daily", timeZone: "UTC", currency: "USD", dailyLimit: settings.dailyNanoUsd,
      monthlyLimit: settings.monthlyNanoUsd, eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6], zeroAdditionalChargesRequired: false },
    tariff: { revision: "zero-v1", currency: "USD", priceKind: "standard", rates: { input: "0", cachedInput: "0", cacheWrite: "0", output: "0", reasoning: "0" } },
    connections: [{ providerApiKey: routerKey, acceptLiveSpend: true, acceptanceVersion: "estimated-spend-live-v1",
      profile: { inputPaddingPercent: 120, maxBodyBytes: 24576, maxCompletionTokens: 1024 },
      route: { endpoint: "nvidia/nvfp4", noByok: true, noPrivateRouting: true, revision: "fixture-route-v1" } }] });
  init("quota-guard-pilot.mjs", join(template, "openai"), ["--smart-router-multi"], { model: "gpt-5.6-luna", localApiKey: localKey, inputPaddingPercent: 150, maxBodyBytes: 65536,
    maxCompletionTokens: 1024, conversation: true, reasoningEffort: "low", resumeAfterIdle: true, sameDayAdmission: true, strategy: "priority_order", allowColdStart: true,
    previousUsage: { windowStart: now - now % 86_400_000, tokens: "0" }, credentialInventory: { storeDigests: ["a".repeat(64)] },
    connections: [{ openAiOrganizationId: "org_fixture", projectId: "proj_fixture", nominalTokens: 10_000_000, localCap: 100_000, safetyMargin: 0.2, acceptResidualRisk: true, acceptUnknownExternalUse: true,
      scopeCheck: { method: "openai-project-key-metadata-v1", organizationId: "org_fixture", projectId: "proj_fixture", serviceAccountId: "svc_fixture", checkedAt: now },
      issuance: { object: "organization.project.service_account", api_key: { object: "organization.project.service_account.api_key", id: "key_fixture", value: openAiKey, created_at: Math.floor(now / 1000) - 60 } } }] });
  await writing(join(template, "protected"), db => createBudgetReservationRepository(db).configureDailySubmissionLimit("hermes-dogfood", 20));
  writeFileSync(join(template, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
});
afterAll(() => rmSync(template, { recursive: true, force: true }));

async function writing(store, change) {
  const db = await openQuotaPilotWriter(protectedGatewayFile(store), { manageSignals: false });
  try { return change(db); } finally { db.close(); }
}
const rows = (store, sql) => writing(join(state, store), db => db.all(sql));
const saved = () => JSON.parse(readFileSync(join(state, "settings.json"), "utf8"));
const call = (name, body) => control(name === "resources" ? "GET" : "POST", "/" + name, body);
const view = async name => (await call("resources")).body.resources.find(item => item.resource === name);
async function approve(change) {
  const { body: { confirmation } } = await call("preview", { change });
  return call("apply", { change, confirmation, accepted: true });
}

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "protected-state-"));
  execFileSync("cp", ["-a", template + "/.", state]);
  suspended = [];
  const lane = name => ({ reason: () => null, suspend: async (change, recheck) => { recheck(); suspended.push(name); return change(); } });
  lanes = { openrouter: lane("openrouter"), openai: lane("openai"), "openai-credits": undefined };
  control = createControl({ state, lanes });
});
afterEach(() => { vi.unstubAllEnvs(); auth.session = null; rmSync(state, { recursive: true, force: true }); });

describe("protected resources for the Dashboard", () => {
  it("shows every resource with separate limits, unknown values and no private data", async () => {
    const { status, body } = await call("resources");
    expect(status).toBe(200);
    expect(body.resources.map(item => [item.resource, item.provisioned, item.available])).toEqual([["openrouter", true, false], ["openai", true, false], ["openai-credits", false, false]]);
    expect(body.resources[0]).toMatchObject({ reason: { code: "not_running" }, limits: { dailyNanoUsd: "1000000", maxCompletionTokens: 1024, dailySubmissionLimit: 20 },
      submissions: { used: 0, limit: 20 }, used: { daily: "0" }, evidenceValidUntil: null, pending: 0 });
    expect(body.resources[1]).toMatchObject({ reason: { code: "not_started" }, policy: { usage: "combined", localCap: "100000", usableCap: "80000" },
      allowance: { nominal: "10000000", usable: "8000000", safetyMargin: 0.2 }, organization: null, usageReportedAt: null });
    expect(body.resources[2]).toEqual({ resource: "openai-credits", model: "openai-credits/gpt-5.6-luna", provisioned: false, available: false,
      reason: { code: "provisioning_required" }, renewsAt: expect.any(Number) });
    for (const secret of [localKey, routerKey, openAiKey, "org_fixture", "proj_fixture", "key_fixture"]) expect(JSON.stringify(body)).not.toContain(secret);
    lanes.openrouter.reason = () => "unrecovered_owner_epoch";
    expect((await view("openrouter")).reason).toEqual({ code: "unrecovered_owner_epoch" });
  });

  it("offers nothing outside the closed set of operations", async () => {
    for (const [method, path, body] of [["GET", "/apply"], ["POST", "/resources", {}], ["POST", "/constructor", {}], ["POST", "/../settings.json", {}]]) {
      expect((await control(method, path, body)).status).toBe(404);
    }
    for (const change of [null, [], {}, { type: "constructor" }, { type: "exec", command: "id" }, { type: "openrouter_limits", tariff: {} }, { type: "openrouter_limits", maxCompletionTokens: 2048 },
      { type: "openrouter_limits", dailyNanoUsd: "10000001" }, { type: "openai_policy", localCap: 5 }, { type: "openai_policy", usage: "free" }, { type: "automatic", order: ["openai", "openai"] },
      { type: "automatic", order: "openai" }, { type: "reopen", resource: "protected" }]) {
      expect(await call("preview", { change })).toEqual({ status: 400, body: { code: "invalid_change" } });
    }
    expect((await call("preview", { change: { type: "openai_policy", localCap: "10000001" } })).body.code).toBe("local_cap_above_allowance");
    expect((await call("preview", { change: { type: "automatic", order: ["openai-credits"] } })).body.code).toBe("resource_not_provisioned");
    expect((await call("preview", { change: { type: "reopen", resource: "openai-credits" } })).body.code).toBe("resource_not_provisioned");
  });

  it("changes nothing without the reviewed confirmation, or when the state changed after the review", async () => {
    const change = { type: "openai_policy", usage: "separate", localCap: "200000" }, before = await rows("openai", "SELECT * FROM quotaGuardPolicies");
    const { body: plan } = await call("preview", { change });
    expect(plan).toMatchObject({ resource: "openai", unchanged: false, current: { usage: "combined" }, proposed: { usage: "separate", localCap: "200000", usableCap: "160000" },
      terms: ["openai_separate", "cap_increase", "openai_can_charge", "ledger_kept"], endsAutomaticApproval: false });
    for (const input of [{}, { confirmation: plan.confirmation }, { accepted: true }, { accepted: true, confirmation: "0".repeat(64) },
      { accepted: true, confirmation: plan.confirmation, change: { ...change, localCap: "300000" } }]) {
      expect((await call("apply", { change, ...input })).status).toBeGreaterThanOrEqual(400);
    }
    // A confirmation belongs to this gateway process.
    expect((await createControl({ state, lanes })("POST", "/apply", { change, confirmation: plan.confirmation, accepted: true })).body.code).toBe("state_changed");
    updateSettings(state, value => ({ ...value, openai: { ...value.openai, localCap: 1 } }));
    expect((await call("apply", { change, confirmation: plan.confirmation, accepted: true })).body.code).toBe("state_changed");
    expect(await rows("openai", "SELECT * FROM quotaGuardPolicies")).toEqual(before);
    expect(suspended).toEqual([]);
  });

  it("binds reopening to the reviewed lane state, expires it and consumes it once", async () => {
    let now = 0, generation = 1;
    lanes.openrouter.snapshot = () => ({ reason: "startup_failed", generation });
    control = createControl({ state, lanes, now: () => now });
    const change = { type: "reopen", resource: "openrouter" };
    const preview = async () => ({ change, accepted: true, confirmation: (await call("preview", { change })).body.confirmation });
    const stale = await preview();
    generation++;
    expect((await call("apply", stale)).body.code).toBe("state_changed");
    const expired = await preview();
    now += 5 * 60_000;
    expect((await call("apply", expired)).body.code).toBe("state_changed");
    const fresh = await preview();
    expect(await call("apply", fresh)).toEqual({ status: 200, body: { applied: true } });
    expect((await call("apply", fresh)).body.code).toBe("state_changed");
    lanes.openrouter.snapshot = () => ({ reason: "unrecovered_owner_epoch", generation: generation + 1 });
    expect((await call("preview", { change })).body.code).toBe("reopen_unavailable");
    expect(suspended).toEqual(["openrouter"]);
  });

  it("consumes one confirmation during a concurrent apply and checks expiry after draining", async () => {
    let now = 0, release, began;
    const entered = new Promise(done => { began = done; });
    control = createControl({ state, lanes, now: () => now });
    lanes.openrouter.suspend = async (apply, recheck) => {
      recheck();
      const draining = new Promise(done => { release = done; });
      began();
      await draining;
      return apply();
    };
    const change = { type: "openrouter_limits", dailySubmissionLimit: 21 };
    const { body: { confirmation } } = await call("preview", { change });
    const payload = { change, confirmation, accepted: true };
    const first = call("apply", payload);
    await entered;
    expect((await call("apply", payload)).body.code).toBe("change_in_progress");
    now += 5 * 60_000;
    release();
    expect((await first).body.code).toBe("state_changed");
    expect((await call("apply", payload)).body.code).toBe("state_changed");
    expect(saved()).toEqual(settings);
  });

  it("rechecks after draining and rejects a confirmation overtaken by the CLI", async () => {
    const change = { type: "openrouter_limits", dailySubmissionLimit: 21 };
    const { body: { confirmation } } = await call("preview", { change });
    const cli = { type: "openrouter_limits", dailySubmissionLimit: 19 };
    lanes.openrouter.suspend = async (apply, recheck) => {
      recheck();
      await applyChange(state, cli, (await describeChange(state, cli)).basis);
      return apply();
    };
    expect((await call("apply", { change, confirmation, accepted: true })).body.code).toBe("state_changed");
    expect(saved().dailySubmissionLimit).toBe(19);
  });

  it("rolls back policy, binding and settings when the SQLite submission-limit write fails", async () => {
    const queries = ["SELECT * FROM budgetPolicies", "SELECT * FROM kv WHERE scope='budgetExecutionBindings'", "SELECT * FROM budgetCommitments"];
    const before = await Promise.all(queries.map(sql => rows("protected", sql)));
    await writing(join(state, "protected"), db => db.exec(`CREATE TRIGGER fixture_limit_failure BEFORE UPDATE ON kv
      WHEN OLD.scope='budgetDailySubmissionLimits' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`));
    expect((await approve({ type: "openrouter_limits", dailyNanoUsd: "750000", dailySubmissionLimit: 21 })).status).toBe(500);
    expect(await Promise.all(queries.map(sql => rows("protected", sql)))).toEqual(before);
    expect(saved()).toEqual(settings);
    expect(existsSync(join(state, "settings.json.automatic"))).toBe(false);
  });

  it("applies the OpenAI policy with its acceptance, and keeps the earlier one", async () => {
    const [before] = await rows("openai", "SELECT * FROM quotaGuardPolicies");
    expect(await approve({ type: "openai_policy", usage: "separate", localCap: "200000" })).toEqual({ status: 200, body: { applied: true } });
    expect(suspended).toEqual(["openai"]);
    const [after] = await rows("openai", "SELECT * FROM quotaGuardPolicies");
    expect(JSON.parse(after.settings)).toEqual({ ...JSON.parse(before.settings), localCap: "200000", sharedAllowance: true });
    expect(JSON.parse(after.acceptance)).toMatchObject({ accepted: true, version: "quota-guard-risk-v2" });
    expect(await rows("openai", "SELECT key FROM kv WHERE scope='quotaGuardPolicyHistory'")).toEqual([{ key: before.revision }]);
    expect(saved()).toEqual({ ...settings, openai: { ...settings.openai, localCap: 200_000 } });
    expect((await call("preview", { change: { type: "openai_policy", usage: "separate", localCap: "200000" } })).body.unchanged).toBe(true);
  });

  it("applies OpenRouter limits over the same route and price, and completes an interrupted change", async () => {
    const change = { type: "openrouter_limits", dailyNanoUsd: "2000000", monthlyNanoUsd: "10000000", maxCompletionTokens: 512, dailySubmissionLimit: 30 };
    const tariffs = await rows("protected", "SELECT * FROM budgetTariffs");
    // The process stopped after storing the new policy.
    await writing(join(state, "protected"), db => {
      const policy = JSON.parse(db.get("SELECT configuration FROM budgetPolicies").configuration);
      createBudgetReservationRepository(db).savePolicy({ ...policy, revision: "interrupted", dailyLimit: "2000000" }, { expectedRevision: "v1" });
    });
    expect((await call("preview", { change: { ...change, maxCompletionTokens: 1024, dailySubmissionLimit: 20 } })).body.unchanged).toBe(false);
    expect((await approve(change)).status).toBe(200);
    expect(await view("openrouter")).toMatchObject({ limits: { dailyNanoUsd: "2000000", monthlyNanoUsd: "10000000", maxCompletionTokens: 512, dailySubmissionLimit: 30 }, submissions: { limit: 30 } });
    expect(saved()).toMatchObject({ maxCompletionTokens: 512, dailySubmissionLimit: 30 });
    expect(await rows("protected", "SELECT * FROM budgetTariffs")).toEqual(tariffs);
    expect(await rows("protected", "SELECT revision FROM budgetPolicies ORDER BY sequence")).toEqual([
      { revision: "v1" }, { revision: "interrupted" }, { revision: expect.stringMatching(/^limits-/) },
    ]);
    expect((await call("preview", { change })).body.unchanged).toBe(true);
    await writing(join(state, "protected"), db => db.run("UPDATE providerConnections SET data=json_set(data,'$.apiKey','another-fixture')"));
    expect((await call("preview", { change })).body.code).toBe("route_not_approved");
  });

  it("refuses a change while another owner has the store", async () => {
    const release = claimGuardPilotOwner(protectedGatewayFile(join(state, "openai")));
    const before = await rows("openai", "SELECT * FROM quotaGuardPolicies");
    expect((await approve({ type: "openai_policy", localCap: "200000" })).status).toBe(500);
    release();
    expect(await rows("openai", "SELECT * FROM quotaGuardPolicies")).toEqual(before);
    expect(saved()).toEqual(settings);
  });

  it("approves the automatic order without pausing a resource, and a later policy change ends it", async () => {
    expect((await approve({ type: "automatic", order: ["openrouter", "openai"] })).status).toBe(200);
    expect(suspended).toEqual([]);
    expect((await call("resources")).body.automatic).toMatchObject({ state: "approved", order: ["openrouter", "openai"], configured: ["openrouter", "openai"], next: null });
    const change = { type: "openai_policy", localCap: "50000" };
    expect((await call("preview", { change })).body.endsAutomaticApproval).toBe(true);
    await approve(change);
    expect((await call("resources")).body.automatic).toMatchObject({ order: ["openrouter"], configured: ["openrouter", "openai"] });
    await approve({ type: "automatic", order: [] });
    expect(saved().automatic).toBeUndefined();
  });

  it("never restores an automatic approval by restoring an earlier submission cap", async () => {
    expect((await approve({ type: "automatic", order: ["openrouter"] })).status).toBe(200);
    expect((await approve({ type: "openrouter_limits", dailySubmissionLimit: 21 })).status).toBe(200);
    expect((await approve({ type: "openrouter_limits", dailySubmissionLimit: 20 })).status).toBe(200);
    expect((await call("resources")).body.automatic).toMatchObject({ state: "approval_required", order: null });
  });

  it("does not overwrite settings that another command is writing", () => {
    writeFileSync(join(state, "settings.json.automatic"), "");
    expect(() => updateSettings(state, value => value)).toThrow("settings_busy");
    rmSync(join(state, "settings.json.automatic"));
    expect(() => updateSettings(state, value => { writeFileSync(join(state, "settings.json"), "{}"); return value; })).toThrow("settings_busy");
    expect(existsSync(join(state, "settings.json.automatic"))).toBe(false);
  });

  it("updates the daily summary from the host's Collector rows and keeps the saved one on failure", async () => {
    const day = new Date().toISOString().slice(0, 10), file = join(state, "protected/daily-summary", day + ".json");
    const readRows = vi.fn(async (_state, label) => ({ dayStart: Date.parse(label + "T00:00:00Z"), organizations: [], unavailableStores: 0 }));
    control = createControl({ state, lanes, readRows });
    for (const wrong of [undefined, "2999-01-01", "../../x"]) expect((await call("summary", { day: wrong })).body.code).toBe("invalid_summary_day");
    expect(await call("summary", { day })).toEqual({ status: 200, body: { day } });
    const first = readFileSync(file, "utf8");
    expect(JSON.parse(first).day).toBe(day);
    readRows.mockRejectedValue(new Error("collector_unavailable"));
    expect((await call("summary", { day })).body.code).toBe("collector_unavailable");
    expect(readFileSync(file, "utf8")).toBe(first);
    expect(suspended).toEqual([]);
  });

  it("answers the relay's summary socket only for a valid day", () => {
    const code = `import sys, os, json, socket; sys.dont_write_bytecode=True; sys.path.insert(0, sys.argv[1]); os.chdir(sys.argv[2]); import relay
def ask(text):
    ours, theirs = socket.socketpair()
    ours.sendall(text); ours.shutdown(socket.SHUT_WR)
    relay.answer_summary(theirs)
    return b"".join(iter(lambda: ours.recv(65536), b"")).decode()
print(json.dumps([ask(b"2026-12-29\\n"), ask(b"2999-01-01\\n"), ask(b"x; id\\n"), ask(b"")]))`;
    const [valid, ...refused] = JSON.parse(execFileSync("python3", ["-c", code, resolve("..", "scripts/openai-daily"), state], { env: { ...process.env, HOME: state }, encoding: "utf8" }));
    expect(JSON.parse(valid)).toEqual({ dayStart: Date.UTC(2026, 11, 29), organizations: [], unavailableStores: 1 });
    expect(refused).toEqual(["", "", ""]);
  });
});

describe("a lane that applies a change", () => {
  const settle = () => new Promise(done => setTimeout(done, 5));
  it("finishes accepted work, refuses new work, and opens again by the same checks", async () => {
    let finish, opened = 0;
    const events = [];
    const lane = createRetryingLane({ closedCode: "closed", onChange: ({ reason }) => events.push(reason), open: async () => {
      opened++;
      return { admission: () => null, maintain: async () => {}, handle: async () => new Response("ok"), close: () => new Promise(done => { finish = () => { events.push("drained"); done(); }; }) };
    } });
    await lane.start();
    const change = lane.suspend(async () => { events.push("changed"); return 7; });
    await settle();
    expect((await lane.handle({})).status).toBe(503);
    await expect(lane.suspend(() => {})).rejects.toThrow("lane_busy");
    finish();
    expect(await change).toBe(7);
    expect(events).toEqual([null, "changing", "drained", "changed", null]);
    expect([opened, (await lane.handle({})).status, lane.reason()]).toEqual([2, 200, null]);
    const failing = lane.suspend(async () => { throw new Error("state_changed"); });
    await settle(); finish();
    await expect(failing).rejects.toThrow("state_changed");
    expect(lane.reason()).toBe(null);
    const closing = lane.close();
    await settle(); finish();
    await closing;
    await expect(lane.suspend(() => {})).rejects.toThrow("lane_busy");
  });

  it("refuses new work while waiting for maintenance and leaves other lanes available", async () => {
    let release;
    const open = async () => ({ admission: () => null, maintain: async () => {},
      handle: async () => new Response("ok"), close: async () => {} });
    const selected = createRetryingLane({ closedCode: "closed", open: async () => ({ ...await open(),
      maintain: () => new Promise(done => { release = done; }) }) });
    const other = createRetryingLane({ closedCode: "closed", open });
    await Promise.all([selected.start(), other.start()]);
    try {
      const maintenance = selected.tick();
      const changing = selected.suspend(() => {});
      expect((await selected.handle({})).status).toBe(503);
      expect((await other.handle({})).status).toBe(200);
      release();
      await Promise.all([maintenance, changing]);
      expect((await selected.handle({})).status).toBe(200);
    } finally { await Promise.all([selected.close(), other.close()]); }
  });

  it("stays closed when the process stops during a change", async () => {
    let release, opened = 0;
    const lane = createRetryingLane({ closedCode: "closed", open: async () => { opened++; return { admission: () => null, maintain: async () => {}, close: async () => {} }; } });
    await lane.start();
    const change = lane.suspend(() => new Promise(done => { release = done; }));
    await settle();
    const closing = lane.close();
    release();
    await Promise.all([change, closing]);
    expect([opened, lane.reason()]).toEqual([1, "stopped"]);
  });
});

describe("Dashboard routes", () => {
  const headers = { "content-type": "application/json", host: "127.0.0.1:24148", origin: "http://127.0.0.1:24148" };
  const req = (body, extra = {}) => ({ url: "http://127.0.0.1:24148/api/budgets/resources", headers: new Headers({ ...headers, ...extra }),
    cookies: { get: () => undefined }, json: async () => body });
  it("needs a local administrator, the same origin and the password, and reaches only the private socket", async () => {
    const { GET, POST } = await import("@/app/api/budgets/resources/route.js");
    const summary = await import("@/app/api/budgets/summary/route.js");
    const server = await startControl({ state, lanes });
    try {
      expect(statSync(join(state, "control")).mode & 0o777).toBe(0o700);
      expect(statSync(join(state, "control/admin.sock")).mode & 0o777).toBe(0o600);
      vi.stubEnv("PIPOROUTER_PROTECTED_READ_DIR", join(state, "protected"));
      expect((await GET(req())).status).toBe(401);
      expect((await POST(req({}))).status).toBe(401);
      auth.session = { authenticated: true, oidc: true };
      expect((await POST(req({}))).status).toBe(403);
      auth.session = { authenticated: true };
      expect(await (await GET(req())).json()).toEqual({ code: "control_not_configured" });
      vi.stubEnv("PIPOROUTER_PROTECTED_CONTROL_SOCKET", join(state, "control/admin.sock"));
      expect((await (await GET(req())).json()).resources).toHaveLength(3);
      const change = { type: "openai_policy", localCap: "50000" };
      for (const wrong of [{ origin: "http://127.0.0.1:3000" }, { origin: "https://127.0.0.1:24148" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }, { "content-type": "text/plain" }]) {
        expect((await POST(req({ operation: "preview", change }, wrong))).status).toBe(403);
        expect((await summary.POST(req({ day: "2026-12-29" }, wrong))).status).toBe(403);
      }
      const { confirmation } = await (await POST(req({ operation: "preview", change }))).json();
      const apply = password => POST(req({ operation: "apply", change, confirmation, accepted: true, password }));
      expect(await (await apply("wrong")).json()).toEqual({ code: "password_invalid" });
      expect(saved()).toEqual(settings);
      expect((await apply("right")).status).toBe(200);
      expect(saved().openai.localCap).toBe(50_000);
      expect((await POST(req({ operation: "exec" }))).status).toBe(400);
      for (let index = 0; index < 5; index++) await apply("wrong");
      expect((await apply("right")).status).toBe(429);
    } finally { await new Promise(done => server.close(done)); }
    expect(await (await GET(req())).json()).toEqual({ code: "gateway_unavailable" });
  });

  it("opens only these two writes, and only when the socket is configured", async () => {
    const { default: proxy } = await import("@/proxy.js");
    const status = async (method, pathname) => (await proxy({ method, nextUrl: { pathname }, url: "http://127.0.0.1" + pathname, headers: new Headers(), cookies: { get: () => ({ value: "x" }) } })).status;
    auth.session = { authenticated: true };
    vi.stubEnv("PIPOROUTER_PROTECTED_READ_DIR", join(state, "protected"));
    expect(await status("POST", "/api/budgets/resources")).toBe(404);
    vi.stubEnv("PIPOROUTER_PROTECTED_CONTROL_SOCKET", "/control/admin.sock");
    expect(await status("POST", "/api/budgets/resources")).toBe(200);
    expect(await status("POST", "/api/budgets/summary")).toBe(200);
    for (const path of ["/api/budgets/protected", "/api/budgets", "/api/providers", "/api/budgets/resources/x", "/v1/chat/completions"]) expect(await status("POST", path)).toBe(404);
    expect(await status("DELETE", "/api/budgets/resources")).toBe(404);
  });
});

it("gives a setup command only for limits that the server accepts", async () => {
  const { setupCommand } = await import("@/app/(dashboard)/dashboard/budgets/resourceText.js");
  const now = Date.UTC(2027, 0, 2, 12), command = (daily, monthly, until) => setupCommand("openai-credits", { daily, monthly, until }, now);
  expect([setupCommand("openai"), setupCommand("openrouter")]).toEqual(["./manage setup openai", "./manage setup openrouter"]);
  expect(command("5", "90,50", "2027-01-16")).toBe("./manage setup openai-credits 5 90.5 2027-01-16");
  for (const wrong of [["", "", ""], ["90", "5", "2027-01-16"], ["0", "5", "2027-01-16"], ["5", "90", "2027-01-02"], ["5", "90", "2027-02-03"], ["5", "90", "2027-02-31x"],
    ["5; rm", "90", "2027-01-16"], ["5", "90", "$(id)"]]) expect(command(...wrong)).toBe(null);
});

it("declares one control contract in the gateway, the Docker image and the native program", () => {
  const read = path => readFileSync(resolve(import.meta.dirname, "../..", path), "utf8");
  const contract = read("scripts/developer-preview/dashboard-control").trim();
  expect(contract).toMatch(/^[1-9][0-9]*$/);
  expect(read("Dockerfile.preview")).toContain(`com.piporouter.dashboard-control="${contract}"`);
  expect(read("scripts/developer-preview/install-native.sh")).toContain('scripts/developer-preview/dashboard-control "$runtime/"');
});
