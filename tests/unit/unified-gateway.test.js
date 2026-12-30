import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOMATIC_BINDING_HEADER, AUTOMATIC_POLICY_VERSION, createOperationalGateway, createRetryingLane, SELECTION_PATH } from "@/lib/routing/operationalGateway.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { protectedGatewayFile } from "@/lib/routing/protectedGatewayStore.js";
import { recoverProtectedGateway } from "@/lib/routing/protectedGatewayRecovery.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { createQuotaEnforcementRepository } from "@/lib/db/repos/quotaEnforcementRepo.js";
import { QUOTA_GUARD_RISK_VERSION } from "@/lib/quota/quotaGuard.js";
import { automaticResourceRevision } from "../../scripts/hermes-dogfood-automatic-policy.mjs";
import { readOpenAiStatus } from "../../scripts/hermes-dogfood-openai.mjs";

const upstream = vi.hoisted(() => ({ origin: null }));
vi.mock("node:https", async () => {
  const { request } = await import("node:http");
  const https = (url, options, callback) => {
    if (url.hostname !== "api.openai.com") throw new Error("unexpected destination");
    return request(new URL(url.pathname, upstream.origin), options, callback);
  };
  return { request: https, default: { request: https } };
});
vi.setConfig({ testTimeout: 30_000 });

const DAY = 86_400_000, MINUTE = 60_000, START = Date.UTC(2027, 0, 14, 12), today = START - START % DAY;
const model = "gpt-5.6-luna", store = "a".repeat(64), localKey = "pr-protected-" + randomBytes(32).toString("hex");
const digest = value => createHash("sha256").update(value).digest("hex");
let peer, calls, respond, directory, db, gateway, clock, usage;

const ok = res => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fine" } }],
    usage: { prompt_tokens: 40, completion_tokens: 8 } }));
};
const own = digest(JSON.stringify(["proj_fixture", "key_fixture"]));
const reported = (tokens, age = MINUTE, credential = 0) => [{ organizationDigest: digest("org_fixture"), windowStart: clock - clock % DAY,
  observedAt: clock - age, counts: { [digest("other")]: String(tokens), [own]: String(credential) } }];

beforeAll(async () => {
  peer = createServer((req, res) => { req.resume().on("end", () => { calls++; respond(res); }); });
  await new Promise(done => peer.listen(0, "127.0.0.1", done));
  upstream.origin = `http://127.0.0.1:${peer.address().port}`;
});
afterAll(() => { peer.closeAllConnections(); return new Promise(done => peer.close(done)); });

async function open() {
  db ??= await openQuotaPilotWriter(protectedGatewayFile(join(directory, "openai")), { manageSignals: false });
  gateway = await createProtectedGateway({ db, mode: "quota_guard", expectedKeyId: "pilot-local", now: () => clock, drainMarginMs: 10 * MINUTE,
    conventionalCredentialInventory: () => ({ observedAt: clock, complete: true, stores: 1, storeDigests: [store], fingerprints: [], usage: usage() }) });
}
const reopen = async () => { await gateway.close(); gateway = null; clock += MINUTE; await open(); };
const request = body => new Request("http://127.0.0.1/v1/chat/completions", { method: "POST",
  headers: { authorization: `Bearer ${localKey}`, "content-type": "application/json" }, body: JSON.stringify(body) });
async function ask() {
  const response = await gateway.handle(request({ model: `openai/${model}`, max_completion_tokens: 1024, messages: [{ role: "user", content: "hello" }] }));
  return { status: response.status, code: (await response.json()).error?.code ?? null };
}
const day = () => gateway.admission()?.start;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "unified-gateway-"));
  calls = 0; respond = ok; clock = START; gateway = db = null; usage = () => reported(1000);
  writeFileSync(join(directory, "settings.json"), JSON.stringify({ openai: { model: "openai/" + model, localCap: 100_000 } }));
  const input = { model, localApiKey: localKey, inputPaddingPercent: 150, maxBodyBytes: 65536, maxCompletionTokens: 1024, previousUsage: { windowStart: today, tokens: "120" },
    conversation: true, reasoningEffort: "low", resumeAfterIdle: true, sameDayAdmission: true, strategy: "priority_order", allowColdStart: true,
    credentialInventory: { storeDigests: [store] },
    connections: [{ openAiOrganizationId: "org_fixture", projectId: "proj_fixture", nominalTokens: 10_000_000,
      localCap: 100_000, safetyMargin: 0.2, acceptResidualRisk: true, acceptUnknownExternalUse: true,
      scopeCheck: { method: "openai-project-key-metadata-v1", organizationId: "org_fixture", projectId: "proj_fixture", serviceAccountId: "svc_fixture", checkedAt: START },
      issuance: { object: "organization.project.service_account", api_key: { object: "organization.project.service_account.api_key",
        id: "key_fixture", value: "fixture-transport-credential", created_at: Math.floor(START / 1000) - 60 } } }] };
  execFileSync(process.execPath, ["--import", `data:text/javascript,Date.now=()=>${START}`,
    resolve("..", "scripts/quota-guard-pilot.mjs"), "init", join(directory, "openai"), "--smart-router-multi"],
  { input: JSON.stringify(input), stdio: ["pipe", "ignore", "pipe"] });
  clock += MINUTE;
});
afterEach(async () => {
  peer.closeAllConnections();
  await gateway?.close();
  db?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("admission during the running UTC day", () => {
  it("opens today and counts the usage the provider already reported", async () => {
    usage = () => reported(78_000);
    await open();
    expect(day()).toBe(today);
    // 80,000 usable minus 78,000 reported: a turn reserves its bytes and 1,024 output tokens.
    expect((await ask()).status).toBe(200);
    usage = () => reported(79_500);
    await reopen();
    expect(day()).toBe(today);
    expect((await ask()).status).toBe(403);
    expect(calls).toBe(1);
  });

  it.each([
    ["absent", () => []],
    ["older than 30 minutes", () => reported(0, 31 * MINUTE)],
    ["from another organization", () => reported(0).map(item => ({ ...item, organizationDigest: digest("org_other") }))],
    ["from yesterday", () => reported(0).map(item => ({ ...item, observedAt: today - 1 }))],
    ["contradicted by a third report of the same instant", () => [...reported(100), ...reported(100), ...reported(50_000)]],
    ["not a count", () => reported(0).map(item => ({ ...item, counts: { [own]: null } }))],
  ])("does not assume zero when the reported usage is %s", async (_label, evidence) => {
    usage = evidence;
    await open();
    expect(day()).toBe(today + DAY);
    expect(await ask()).toEqual({ status: 503, code: "protected_utc_admission_unavailable" });
    expect(calls).toBe(0);
    usage = () => reported(0);
    await gateway.maintain();
    expect(day()).toBe(today);
    expect((await ask()).status).toBe(200);
  });

  it("keeps measured submissions in the ledger across a restart on the same day", async () => {
    await open();
    expect((await ask()).status).toBe(200);
    await reopen();
    expect(day()).toBe(today);
    expect((await ask()).status).toBe(200);
    expect(db.all("SELECT state,measured,windowStart FROM quotaEnforcementDecisions")).toEqual(
      [1, 2].map(() => ({ state: "measured", measured: "48", windowStart: today })));
    expect(db.get("SELECT COUNT(*) AS n FROM kv WHERE scope='quotaGuardAdmissionHistory'").n).toBe(1);
  });

  it("counts dedicated-key usage once and preserves earlier measurements", async () => {
    const body = { model, messages: [{ role: "user", content: "hello" }], max_completion_tokens: 1024,
      stream: false, n: 1, reasoning_effort: "low" };
    const external = 80_000 - 168 - (Math.ceil(Buffer.byteLength(JSON.stringify(body)) * 1.5) + 1024);
    usage = () => reported(external, MINUTE, 120);
    await open(); // 120 measured earlier; 120 already in the provider report.
    expect((await ask()).status).toBe(200);
    expect(calls).toBe(1);
    usage = () => reported(external, MINUTE, 168); // Includes the 48 local tokens too.
    await reopen();
    expect((await ask()).status).toBe(200);
    expect(calls).toBe(2);
  });

  it("refuses provider usage for the dedicated key beyond the verified ledgers", async () => {
    usage = () => reported(0, MINUTE, 121);
    await open();
    expect((await ask()).status).toBe(403);
    expect(calls).toBe(0);
  });

  it("refuses a stale same-day observation even after admission and reopens only with fresh evidence", async () => {
    const first = reported(1000);
    usage = () => first;
    await open();
    clock += 31 * MINUTE;
    await ask();
    expect(calls).toBe(0);
    await gateway.maintain();
    expect(day()).toBe(today + DAY);
    usage = () => reported(1000);
    await gateway.maintain();
    expect(day()).toBe(today);
    expect((await ask()).status).toBe(200);
  });

  it("admits neither today nor tomorrow after an unresolved submission", async () => {
    await open();
    respond = res => { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); };
    await ask();
    respond = ok;
    expect((await ask()).status).toBe(403);
    await gateway.close(); gateway = null;
    clock += MINUTE;
    await expect(open()).rejects.toThrow("admission_previous_commitments_unresolved");
    clock = today + DAY + MINUTE;
    await expect(open()).rejects.toThrow("admission_previous_commitments_unresolved");
    expect(calls).toBe(1);
  });

  it("does not reopen today after an owner crashed, only the next day", async () => {
    await open();
    expect((await ask()).status).toBe(200);
    const file = join(directory, "openai/db/.quota-guard-owner");
    db.close(); db = gateway = null;
    rmSync(file); // the owner vanished without closing its epoch
    await expect(open()).rejects.toThrow(/unrecovered owner/);
    clock += MINUTE;
    await recoverProtectedGateway(db, { now: () => clock });
    await open();
    expect(day()).toBe(today + DAY);
  });

  it("renews before midnight in the same process", async () => {
    await open();
    expect((await ask()).status).toBe(200);
    await gateway.maintain();
    expect(day()).toBe(today);
    clock = today + DAY - 9 * MINUTE;
    await gateway.maintain();
    expect(day()).toBe(today + DAY);
    expect((await ask()).status).toBe(503);
    clock = today + DAY + MINUTE;
    expect((await ask()).status).toBe(200);
    expect(calls).toBe(2);
  });
});

describe("local cap and organization allowance counted separately", () => {
  // Fixture: local cap 100,000 (80,000 usable) and nominal allowance 10,000,000 (8,000,000 usable).
  const body = { model, messages: [{ role: "user", content: "hello" }], max_completion_tokens: 1024, stream: false, n: 1, reasoning_effort: "low" };
  const TURN = Math.ceil(Buffer.byteLength(JSON.stringify(body)) * 1.5) + 1024;
  const usagePolicy = (...args) => spawnSync(process.execPath, ["--no-warnings", "--import", `data:text/javascript,Date.now=()=>${clock}`,
    resolve("..", "scripts/openai-usage-policy.mjs"), join(directory, "openai"), ...args], { encoding: "utf8" });
  const separate = () => { expect(usagePolicy("separate", "--approve").status).toBe(0); clock += MINUTE; };
  async function restart(change = () => {}) {
    await gateway?.close(); db?.close(); gateway = db = null; clock += MINUTE;
    change();
    await open();
  }
  async function status() {
    const inventoryFile = join(directory, "inventory.json"), admissionFile = join(directory, "admission.json");
    writeFileSync(inventoryFile, JSON.stringify({ observedAt: clock, complete: true, stores: 1, storeDigests: [store],
      fingerprints: [], usage: usage() }));
    writeFileSync(admissionFile, JSON.stringify({ reason: null, admission: gateway.admission() }));
    return readOpenAiStatus({ root: join(directory, "openai"), inventoryFile, admissionFile,
      settings: { model: `openai/${model}`, localCap: 100_000, safetyMargin: 0.2, bodyBytes: 65536 } }, clock);
  }

  it("changes nothing without approval, and keeps the ledger and the earlier policy once approved", async () => {
    usage = () => reported(500_000);
    await open();
    expect(await ask()).toEqual({ status: 403, code: "quota_exhausted" });
    expect(await status()).toMatchObject({ admission: "closed: quota_exhausted", capacity: { localTokens: { limit: "80000", available: "0" }, organizationTokens: null } });
    const before = db.get("SELECT * FROM quotaGuardPolicies");
    let shown;
    await restart(() => { shown = usagePolicy("separate"); });
    expect(shown).toMatchObject({ status: 0, stdout: expect.stringContaining("Nothing was changed") });
    expect(db.get("SELECT * FROM quotaGuardPolicies")).toEqual(before);
    expect((await ask()).code).toBe("quota_exhausted");

    await restart(separate);
    expect((await ask()).status).toBe(200);
    expect(await status()).toMatchObject({ admission: "open", capacity: {
      localTokens: { limit: "80000", used: "48", available: "79952" }, organizationTokens: { limit: "8000000", used: "500168" } } });
    const after = db.get("SELECT * FROM quotaGuardPolicies");
    expect(JSON.parse(after.settings)).toEqual({ ...JSON.parse(before.settings), sharedAllowance: true });
    expect(after.basePolicyDigest).toBe(before.basePolicyDigest);
    expect(JSON.parse(db.get("SELECT value FROM kv WHERE scope='quotaGuardPolicyHistory' AND key=?", [before.revision]).value))
      .toMatchObject({ settings: JSON.parse(before.settings), acceptance: JSON.parse(before.acceptance) });

    await restart(() => { expect(usagePolicy("combined", "--approve").status).toBe(0); clock += MINUTE; });
    expect((await ask()).code).toBe("quota_exhausted");
    expect(calls).toBe(1);
  });

  it("refuses an acceptance of the other terms", async () => {
    separate();
    await open();
    const repository = createQuotaEnforcementRepository(db, { now: () => clock, mode: "quota_guard" });
    const { organizationId, groupId, revision } = db.get("SELECT * FROM quotaGuardPolicies");
    db.run("UPDATE quotaGuardPolicies SET acceptance=NULL");
    expect(() => repository.acceptGuardRisk({ organizationId, groupId, revision, version: QUOTA_GUARD_RISK_VERSION,
      accepted: true, externalUnknownAccepted: true })).toThrow();
    expect((await ask()).status).toBe(403);
    expect(calls).toBe(0);
  });

  it("applies the organization limit equally before and after a restart, counting this gateway once", async () => {
    separate();
    // 120 tokens measured in an earlier store are already in the provider's total for this key.
    const external = 8_000_000 - 120 - TURN;
    usage = () => reported(external, MINUTE, 120);
    await open();
    expect((await ask()).status).toBe(200);
    usage = () => reported(external - 48, MINUTE, 168); // reported usage never decreases
    expect(await ask()).toEqual({ status: 403, code: "shared_usage_unavailable" });
    await restart();
    expect(await ask()).toEqual({ status: 403, code: "shared_usage_unavailable" });
    usage = () => reported(external, 0, 168);
    expect(await ask()).toEqual({ status: 403, code: "shared_allowance_exhausted" });
    expect(calls).toBe(1);
  });

  it("counts a window sealed before midnight like any other, and never without a report of that day", async () => {
    separate();
    await open();
    clock = today + DAY - 9 * MINUTE;
    await gateway.maintain();
    clock = today + DAY + MINUTE;
    usage = () => [];
    expect(await ask()).toEqual({ status: 403, code: "shared_usage_unavailable" });
    expect((await status()).admission).toBe("closed: shared_usage_unavailable");
    usage = () => reported(7_999_500, 0);
    expect((await ask()).code).toBe("shared_allowance_exhausted");
    clock += DAY; await gateway.maintain(); clock += DAY; // a new day starts from its own report
    usage = () => reported(500_000, 0);
    await gateway.maintain();
    expect((await ask()).status).toBe(200);
    clock += 31 * MINUTE;
    usage = () => [];
    expect((await ask()).status).not.toBe(200);
    expect(calls).toBe(1);
  });

  it("does not use a fresh cached report after the Collector report disappears or loses a key", async () => {
    separate();
    const other = digest("other");
    usage = () => reported(500_000, 0);
    await open();
    const earlier = db.get("SELECT value FROM kv WHERE scope='quotaGuardSharedUsage'").value;
    clock += MINUTE;
    usage = () => [];
    expect((await ask()).code).toBe("shared_usage_unavailable");
    usage = () => reported(0, 0).map(item => ({ ...item, counts: { [digest("different_key")]: "600000" } }));
    expect((await ask()).code).toBe("shared_usage_unavailable");
    expect(db.get("SELECT value FROM kv WHERE scope='quotaGuardSharedUsage'").value).toBe(earlier);
    usage = () => reported(0, 0).map(item => ({ ...item, counts: { [other]: "600000" } }));
    const input = request({ model: `openai/${model}`, max_completion_tokens: 1024, messages: [{ role: "user", content: "hello" }] });
    expect((await gateway.inspect(input)).status).toBe(204);
    expect((await ask()).status).toBe(200);
    expect(calls).toBe(1);
  });

  it("stays available when the Collector reports between two maintenance cycles", async () => {
    separate();
    usage = () => reported(500_000, 0);
    await open();
    const saved = () => db.get("SELECT value FROM kv WHERE scope='quotaGuardSharedUsage'").value;
    const inspect = async () => (await gateway.inspect(request({ model: `openai/${model}`, max_completion_tokens: 1024,
      messages: [{ role: "user", content: "hello" }] }))).status;
    const same = saved();
    // Same total, newer report, no maintenance yet: status and selection agree, and the status only reads.
    clock += 15 * MINUTE;
    expect(await status()).toMatchObject({ admission: "open", usageReportedAt: clock, capacity: { organizationTokens: { used: "500120" } } });
    expect(saved()).toBe(same);
    expect(await inspect()).toBe(204);
    expect(JSON.parse(saved()).observedAt).toBe(clock);
    // A newer total counts at once, in the status and in the selection.
    clock += MINUTE;
    usage = () => reported(8_000_000, 0);
    expect(await status()).toMatchObject({ admission: "closed: shared_allowance_exhausted", capacity: { organizationTokens: { available: "0" } } });
    expect(await inspect()).toBe(403);
    // A lower, missing or stale report still closes both and never replaces the last good one.
    const last = saved();
    for (const report of [() => reported(7_000_000, 0), () => [], () => reported(8_000_000, 31 * MINUTE),
      () => [...reported(8_000_000, 0), ...reported(8_000_001, 0)]]) {
      clock += MINUTE;
      usage = report;
      expect((await status()).admission).toBe("closed: shared_usage_unavailable");
      expect(await inspect()).toBe(403);
      expect(await ask()).toEqual({ status: 403, code: "shared_usage_unavailable" });
      expect(saved()).toBe(last);
    }
    expect([calls, db.get("SELECT COUNT(*) AS n FROM inferenceAttempts").n]).toEqual([0, 0]);
  });

  it("blocks a reservation if the Collector changes before the dispatch barrier", async () => {
    separate();
    usage = () => db?.get("SELECT 1 FROM quotaEnforcementDecisions WHERE state='reserved'")
      ? reported(8_000_000, 0) : reported(500_000, MINUTE);
    await open();
    expect((await ask()).status).toBe(403);
    expect(calls).toBe(0);
    expect(db.get("SELECT COUNT(*) AS n FROM inferenceAttempts WHERE dispatchAt IS NOT NULL").n).toBe(0);
  });

  it("revokes automatic permission at the real barrier and releases the reservation", async () => {
    await open();
    const submission = request({ model: `openai/${model}`, max_completion_tokens: 1024,
      messages: [{ role: "user", content: "hello" }] });
    const permission = () => !db.get("SELECT 1 FROM quotaEnforcementDecisions WHERE state='reserved'");
    const response = await gateway.handle(submission, permission);
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("automatic_routing_not_approved");
    expect(db.get("SELECT state FROM quotaEnforcementDecisions").state).toBe("released");
    expect(calls).toBe(0);
    expect((await ask()).status).toBe(200);
  });

  it("still stops at the local cap when the organization has room", async () => {
    separate();
    respond = res => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fine" } }],
        usage: { prompt_tokens: 79_000, completion_tokens: 8 } }));
    };
    await open();
    expect((await ask()).status).toBe(200);
    expect((await ask()).code).toBe("quota_exhausted");
    expect((await status()).admission).toBe("closed: quota_exhausted");
    expect(calls).toBe(1);
  });

  it("inspects without reserving, recording or sending", async () => {
    await open();
    const count = () => db.get("SELECT (SELECT COUNT(*) FROM inferenceAttempts)+(SELECT COUNT(*) FROM quotaEnforcementDecisions) AS n").n;
    const message = { model: `openai/${model}`, max_completion_tokens: 1024, messages: [{ role: "user", content: "hello" }] };
    expect((await gateway.inspect(request(message))).status).toBe(204);
    expect((await gateway.inspect(request({ ...message, tools: [] }))).status).toBe(400);
    expect((await gateway.inspect(new Request("http://127.0.0.1/v1/chat/completions", { method: "POST", body: "{}" }))).status).toBe(401);
    expect([count(), calls]).toEqual([0, 0]);
  });
});

describe("host side", () => {
  const python = (code, ...args) => execFileSync("python3", ["-B", "-c", code, ...args],
    { cwd: resolve("..", "scripts/openai-daily"), encoding: "utf8" });

  it("reads a store through its container and adds up only complete usage rows", () => {
    const result = JSON.parse(python(`
import json, subprocess, sys, inventory
rows = [["o1", json.dumps({"rows": [{"input_tokens": 5, "output_tokens": 2, "api_key_id": "k", "project_id": "p"}, {"input_tokens": 1, "output_tokens": 0, "api_key_id": "k", "project_id": "p"}], "window": {"start": 0, "end": 90000}}), 90500000],
        ["o2", json.dumps({"rows": [{"input_tokens": 5}], "window": {"start": 0, "end": 90000}}), 90500000], ["o3", "broken", 1]]
def run(command, **kwargs):
    assert command[:5] == ["docker", "exec", "-i", "box", "node"] and command[-4] == "/data.sqlite"
    return subprocess.CompletedProcess(command, 0, json.dumps({"fingerprints": ["a" * 64], "usage": rows}), "")
inventory.subprocess.run = run
found, usage = inventory.read_container("box", "/data.sqlite", 86400)
stores = inventory.store_paths({"conventionalStores": [{"container": "box", "path": "/data.sqlite"}]})
refused = 0
for bad in ({"container": "-v", "path": "/x"}, {"container": "box", "path": "x"}, {"container": "box"}, "x"):
    try: inventory.store_paths({"conventionalStores": [bad]})
    except ValueError: refused += 1
print(json.dumps({"found": len(found), "usage": inventory.reported_usage(usage, 86400), "container": ["box", "/data.sqlite"] in [list(s) for s in stores], "refused": refused}))`));
    expect(result).toEqual({ found: 1, container: true, refused: 4,
      usage: [{ organizationDigest: "o1", windowStart: 86_400_000, observedAt: 90_000_000, counts: { [digest(JSON.stringify(["p", "k"]))]: "8" } }] });
  });

  it("accepts an earlier store of the credential only when it is closed and fully measured", async () => {
    await open();
    expect((await ask()).status).toBe(200);
    const check = () => python(`
import sqlite3, sys, provision
try: provision.check_previous_store(sys.argv[1], sys.argv[2]); print("settled")
except (ValueError, sqlite3.Error): print("refused")`, join(directory, "openai/db/data.sqlite"), "fixture-transport-credential").trim();
    expect(check()).toBe("refused"); // in use
    await gateway.close(); gateway = null;
    expect(check()).toBe("settled");
    db.run("UPDATE quotaEnforcementDecisions SET state='dispatch_possible',measured=NULL,usageEventId=NULL,attributionEvidenceId=NULL");
    expect(check()).toBe("refused");
  });
});

describe("one ingress for both providers", () => {
  const lane = (name, extra = {}) => ({ maxBodyBytes: 400, handle: vi.fn(async input => Response.json({ name, body: await input.json() })), ...extra });

  it("selects the lane by canonical model and never moves a refusal to the other", async () => {
    const refused = vi.fn(async () => Response.json({ error: { code: "refused" } }, { status: 503 }));
    const lanes = { openrouter: lane("openrouter"), openai: lane("openai", { handle: refused }) };
    const operational = createOperationalGateway(lanes, "openrouter");
    const free = await (await operational.handle(request({ model: "openrouter/nvidia/x:free" }))).json();
    expect(free).toEqual({ name: "openrouter", body: { model: "openrouter/nvidia/x:free" } });
    expect((await operational.handle(request({ model: "openai/x" }))).status).toBe(503);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(lanes.openrouter.handle).toHaveBeenCalledTimes(1);
    for (const body of [{}, { model: "constructor/x" }, { model: 4 }]) await operational.handle(request(body));
    expect(lanes.openrouter.handle).toHaveBeenCalledTimes(4);
  });

  it("applies each lane's own body limit", async () => {
    const operational = createOperationalGateway({ openrouter: lane("a", { maxBodyBytes: 60 }), openai: lane("b") }, "openrouter");
    const content = "x".repeat(100);
    expect((await operational.handle(request({ model: "openrouter/x", content }))).status).toBe(413);
    expect((await operational.handle(request({ model: "openai/x", content }))).status).toBe(200);
  });

  it("retries a closed lane, reports why, and drains on close", async () => {
    const states = [], instance = { maintain: vi.fn(), admission: () => ({ start: 1 }), handle: async () => new Response("ok"), close: vi.fn() };
    const open = vi.fn().mockRejectedValueOnce(new Error("conventional_inventory_unavailable")).mockResolvedValue(instance);
    const retrying = createRetryingLane({ open, closedCode: "closed", onChange: state => states.push(state) });
    await retrying.start();
    expect((await retrying.handle(request({}))).status).toBe(503);
    await retrying.tick();
    expect(await (await retrying.handle(request({}))).text()).toBe("ok");
    expect(states).toEqual([{ reason: "conventional_inventory_unavailable", admission: null }, { reason: null, admission: { start: 1 } }]);
    await retrying.close();
    expect(states.at(-1)).toEqual({ reason: "stopped", admission: null });
    expect(instance.close).toHaveBeenCalledOnce();
    expect((await retrying.handle(request({}))).status).toBe(503);
  });
});

describe("automatic selection", () => {
  const models = { openrouter: "openrouter/nvidia/x:free", openai: "openai/x", "openai-credits": "openai-credits/x" };
  const revision = name => digest(name);
  const policy = (order, extra = {}) => ({ version: AUTOMATIC_POLICY_VERSION, id: "reviewed-approval", order, approvedAt: 1,
    models: Object.fromEntries(order.map(name => [name, models[name]])),
    revisions: Object.fromEntries(order.map(name => [name, revision(name)])), ...extra });
  const refusing = (status, code) => vi.fn(async () => Response.json({ error: { code } }, { status }));
  let approved, lanes, operational, revisions;
  const message = { model: "piporouter/auto", messages: [{ role: "user", content: "hello" }], max_completion_tokens: 10 };
  const send = async (body = message, path = "/v1/chat/completions", binding) => {
    const response = await operational.handle(new Request("http://127.0.0.1" + path, { method: "POST",
      headers: { authorization: `Bearer ${localKey}`, "content-type": "application/json", ...(binding ? { [AUTOMATIC_BINDING_HEADER]: binding } : {}) },
      body: JSON.stringify(body) }));
    return { status: response.status, resource: response.headers.get("x-piporouter-resource"),
      model: response.headers.get("x-piporouter-model"), body: await response.json() };
  };
  beforeEach(() => {
    lanes = Object.fromEntries(Object.entries(models).map(([name, id]) => [name, { model: id, maxBodyBytes: 400,
      ...(name === "openai-credits" ? { forwardAs: "openai" } : {}),
      inspect: vi.fn(async () => new Response(null, { status: 204 })), handle: vi.fn(async input => Response.json({ sent: await input.json() })) }]));
    approved = policy(["openrouter", "openai"]);
    revisions = Object.fromEntries(Object.keys(models).map(name => [name, revision(name)]));
    operational = createOperationalGateway(lanes, "openrouter", { readAutomatic: () => approved, readRevision: name => revisions[name] });
  });
  const sent = () => Object.keys(lanes).filter(name => lanes[name].handle.mock.calls.length);

  it("uses the first approved resource that can take the request and says which", async () => {
    expect(await send()).toMatchObject({ status: 200, resource: "openrouter", model: models.openrouter, body: { sent: { model: models.openrouter } } });
    lanes.openrouter.inspect = refusing(429, "daily_submission_limit_reached");
    expect(await send()).toMatchObject({ resource: "openai", model: models.openai, body: { sent: { ...message, model: models.openai } } });
    lanes.openai.inspect = refusing(403, "quota_exhausted");
    lanes.openrouter.handle.mockClear(); lanes.openai.handle.mockClear();
    expect(await send()).toMatchObject({ status: 503, body: { error: { code: "no_automatic_resource", refusals: [
      { resource: "openrouter", reason: "daily_submission_limit_reached" }, { resource: "openai", reason: "quota_exhausted" }] } } });
    expect(sent()).toEqual([]); // the credits lane has room, but was not approved
    expect(lanes["openai-credits"].inspect).not.toHaveBeenCalled();
  });

  it("never tries another resource once one was chosen", async () => {
    lanes.openrouter.handle = refusing(503, "budget_manager_unavailable");
    expect(await send()).toMatchObject({ status: 503, resource: "openrouter", body: { error: { code: "budget_manager_unavailable" } } });
    expect(sent()).toEqual(["openrouter"]);
  });

  it("answers a selection without sending, and reaches approved credits under their own name", async () => {
    lanes.openrouter.inspect = refusing(503, "openrouter_evidence_expired");
    expect((await send(message, SELECTION_PATH)).body).toEqual({ resource: "openai", model: models.openai, binding: expect.stringMatching(/^[a-f0-9]{64}$/),
      refusals: [{ resource: "openrouter", model: models.openrouter, reason: "openrouter_evidence_expired" }] });
    expect((await send({ ...message, model: models.openai }, SELECTION_PATH)).status).toBe(400);
    expect(sent()).toEqual([]);
    approved = policy(["openai-credits"]);
    expect(await send()).toMatchObject({ resource: "openai-credits", model: models["openai-credits"], body: { sent: { model: models.openai } } });
  });

  it.each([
    ["absent", () => null],
    ["for older terms", () => policy(["openai"], { version: "automatic-routing-v0" })],
    ["for another model", () => policy(["openai"], { models: { openai: "openai/y" } })],
    ["for an unknown resource", () => policy(["constructor"])],
    ["repeated", () => policy(["openai", "openai"])],
    ["empty", () => policy([])],
  ])("selects nothing when the approval is %s", async (_label, value) => {
    approved = value();
    expect(await send()).toMatchObject({ status: 403, body: { error: { code: "automatic_routing_not_approved" } } });
    expect(sent()).toEqual([]);
  });

  it("does not move an existing conversation or an explicit model", async () => {
    const history = [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }];
    expect(await send({ ...message, messages: history })).toMatchObject({ status: 409, body: { error: { code: "automatic_conversation_bound" } } });
    expect(sent()).toEqual([]);
    lanes.openai.handle = refusing(403, "quota_exhausted");
    expect(await send({ ...message, model: models.openai, messages: history })).toMatchObject({ status: 403, resource: "openai" });
    expect(sent()).toEqual(["openai"]);
  });

  it("stops at an invalid key and respects each body limit", async () => {
    lanes.openrouter.maxBodyBytes = 60;
    expect(await send()).toMatchObject({ resource: "openai" });
    lanes.openai.inspect = refusing(401, "protected_key_invalid");
    expect(await send()).toMatchObject({ status: 401, body: { error: { code: "protected_key_invalid" } } });
  });

  it("revokes an active conversation that sends its selected model explicitly, and preserves manual requests", async () => {
    const { body: selected } = await send(message, SELECTION_PATH);
    const body = { ...message, model: selected.model };
    expect((await send(body, undefined, selected.binding)).status).toBe(200);
    approved = null;
    expect((await send(body, undefined, selected.binding)).status).toBe(403);
    expect(lanes.openrouter.handle).toHaveBeenCalledTimes(1);
    expect((await send(body)).status).toBe(200);
  });

  it("invalidates automatic approval when a resource revision changes", async () => {
    const { body: selected } = await send(message, SELECTION_PATH);
    revisions.openrouter = digest("new credential or policy");
    expect((await send({ ...message, model: selected.model }, undefined, selected.binding)).status).toBe(403);
    expect((await send()).resource).toBe("openai");
  });

  it("rechecks the current approval after inspection and carries the check to the selected lane", async () => {
    lanes.openrouter.inspect = vi.fn(async () => { approved = null; return new Response(null, { status: 204 }); });
    expect((await send()).status).toBe(403);
    expect(sent()).toEqual([]);
    approved = policy(["openai"]);
    lanes.openai.handle = vi.fn(async (_input, isApproved) => {
      expect(isApproved()).toBe(true);
      approved = null;
      expect(isApproved()).toBe(false);
      return Response.json({ error: { code: "automatic_routing_not_approved" } }, { status: 403 });
    });
    expect((await send()).status).toBe(403);
    expect(lanes["openai-credits"].handle).not.toHaveBeenCalled();
  });

  it("pins the actual credential, project and policy without including financial or availability observations", () => {
    const state = join(directory, "revisions"), file = join(state, "openai/db/data.sqlite"), original = join(directory, "openai/db/data.sqlite");
    const settings = { openai: { model: "openai/" + model } };
    mkdirSync(join(state, "openai/db"), { recursive: true });
    copyFileSync(original, file);
    const baseline = automaticResourceRevision(state, "openai", settings);
    for (const change of [
      "UPDATE providerConnections SET data=json_set(data,'$.apiKey','another-fixture')",
      "UPDATE quotaConnectionBindings SET projectId='proj_other'",
      "UPDATE quotaGuardPolicies SET acceptance=NULL",
    ]) {
      copyFileSync(original, file);
      const writer = new DatabaseSync(file);
      writer.exec(change);
      writer.close();
      expect(automaticResourceRevision(state, "openai", settings)).not.toBe(baseline);
    }
    copyFileSync(original, file);
    const writer = new DatabaseSync(file);
    writer.exec("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardSharedUsage','fixture','{}')");
    writer.close();
    expect(automaticResourceRevision(state, "openai", settings)).toBe(baseline);
  });

  it("records an approval only for provisioned resources and removes it without touching other settings", () => {
    const state = join(directory, "state"), settings = { bodyBytes: 1, openai: { model: models.openai } };
    mkdirSync(join(state, "protected/db"), { recursive: true });
    copyFileSync(join(directory, "openai/db/data.sqlite"), join(state, "protected/db/data.sqlite"));
    writeFileSync(join(state, "settings.json"), JSON.stringify(settings));
    const run = (...args) => spawnSync(process.execPath, [resolve("..", "scripts/hermes-dogfood-automatic.mjs"), ...args],
      { env: { ...process.env, DOGFOOD_STATE: state }, encoding: "utf8" });
    const saved = () => JSON.parse(readFileSync(join(state, "settings.json"), "utf8"));
    for (const args of [[], ["openai,openai"], ["other"], ["openrouter", "--yes"], ["openrouter,openai", "--approve"]]) expect(run(...args).status).toBe(2);
    expect(run("openrouter").stdout).toContain("Nothing was changed");
    expect(saved()).toEqual(settings);
    mkdirSync(join(state, "openai/db"), { recursive: true });
    copyFileSync(join(directory, "openai/db/data.sqlite"), join(state, "openai/db/data.sqlite"));
    expect(run("openai,openrouter", "--approve").status).toBe(0);
    expect(saved()).toMatchObject({ ...settings, automatic: { version: AUTOMATIC_POLICY_VERSION, order: ["openai", "openrouter"], models: { openai: models.openai } } });
    expect(run("off").status).toBe(0);
    expect(saved()).toEqual(settings);
  });
});
