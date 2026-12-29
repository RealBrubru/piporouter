import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOperationalGateway, createRetryingLane } from "@/lib/routing/operationalGateway.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { protectedGatewayFile } from "@/lib/routing/protectedGatewayStore.js";
import { recoverProtectedGateway } from "@/lib/routing/protectedGatewayRecovery.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";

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
  db ??= await openQuotaPilotWriter(protectedGatewayFile(join(directory, "store")), { manageSignals: false });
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
  const input = { model, localApiKey: localKey, inputPaddingPercent: 150, maxBodyBytes: 65536, maxCompletionTokens: 1024, previousUsage: { windowStart: today, tokens: "120" },
    conversation: true, reasoningEffort: "low", resumeAfterIdle: true, sameDayAdmission: true, strategy: "priority_order", allowColdStart: true,
    credentialInventory: { storeDigests: [store] },
    connections: [{ openAiOrganizationId: "org_fixture", projectId: "proj_fixture", nominalTokens: 10_000_000,
      localCap: 100_000, safetyMargin: 0.2, acceptResidualRisk: true, acceptUnknownExternalUse: true,
      scopeCheck: { method: "openai-project-key-metadata-v1", organizationId: "org_fixture", projectId: "proj_fixture", serviceAccountId: "svc_fixture", checkedAt: START },
      issuance: { object: "organization.project.service_account", api_key: { object: "organization.project.service_account.api_key",
        id: "key_fixture", value: "fixture-transport-credential", created_at: Math.floor(START / 1000) - 60 } } }] };
  execFileSync(process.execPath, ["--import", `data:text/javascript,Date.now=()=>${START}`,
    resolve("..", "scripts/quota-guard-pilot.mjs"), "init", join(directory, "store"), "--smart-router-multi"],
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
    const file = join(directory, "store/db/.quota-guard-owner");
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
except (ValueError, sqlite3.Error): print("refused")`, join(directory, "store/db/data.sqlite"), "fixture-transport-credential").trim();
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
