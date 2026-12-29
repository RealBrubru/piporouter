import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { protectedGatewayFile } from "@/lib/routing/protectedGatewayStore.js";
import { recoverProtectedGateway } from "@/lib/routing/protectedGatewayRecovery.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { validTextRequest } from "@/lib/quota/openAiProtectedRequest.js";

// The native TLS transport is replaced by a loopback peer, so attempts carry the
// same evidence as a live deployment and nothing can leave the machine.
const upstream = vi.hoisted(() => ({ origin: null }));
vi.mock("node:https", async () => {
  const { request } = await import("node:http");
  const https = (url, options, callback) => {
    if (url.hostname !== "api.openai.com") throw new Error("unexpected destination");
    return request(new URL(url.pathname, upstream.origin), options, callback);
  };
  return { request: https, default: { request: https } };
});

// Each case provisions a store in a child process, which is slow on a loaded disk.
vi.setConfig({ testTimeout: 30_000 });

const DAY = 86_400_000, MINUTE = 60_000;
const model = "gpt-5.6-luna";
let peer, calls, respond, directory, db, gateway, clock, today, localKey;
const now = () => clock;

const ok = res => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fine" } }],
    usage: { prompt_tokens: 40, completion_tokens: 8 } }));
};
const failed = res => { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); };

beforeAll(async () => {
  peer = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => { calls.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks)) }); respond(res); });
  });
  await new Promise(done => peer.listen(0, "127.0.0.1", done));
  upstream.origin = `http://127.0.0.1:${peer.address().port}`;
});
afterAll(() => { peer.closeAllConnections(); return new Promise(done => peer.close(done)); });

function provision({ localCap = 1_000_000, ...overrides } = {}) {
  const input = {
    model, localApiKey: localKey, inputPaddingPercent: 150, maxBodyBytes: 65536, maxCompletionTokens: 1024,
    conversation: true, reasoningEffort: "low", resumeAfterIdle: true, strategy: "priority_order", allowColdStart: true,
    connections: [{ openAiOrganizationId: "org_fixture", projectId: "proj_fixture", nominalTokens: 10_000_000,
      localCap, safetyMargin: 0.2, acceptResidualRisk: true, acceptUnknownExternalUse: true,
      issuance: { object: "organization.project.service_account", api_key: {
        object: "organization.project.service_account.api_key", id: "key_fixture", value: "fixture-transport-credential",
        created_at: Math.floor(Date.now() / 1000) - 60 } } }],
    ...overrides,
  };
  const store = join(directory, "store");
  execFileSync(process.execPath, [resolve("..", "scripts/quota-guard-pilot.mjs"), "init", store, "--smart-router-multi"],
    { input: JSON.stringify(input), stdio: ["pipe", "ignore", "pipe"] });
  return store;
}

async function open(options = {}) {
  db ??= await openQuotaPilotWriter(protectedGatewayFile(join(directory, "store")), { manageSignals: false });
  gateway = await createProtectedGateway({ db, conventionalDb: { all: () => [] }, mode: "quota_guard",
    expectedKeyId: "pilot-local", now, ...options });
}
const restart = async options => { await gateway.close(); gateway = null; await open(options); };

/** Provision, seal tomorrow and move the clock inside that window. */
async function start(options, gatewayOptions) {
  provision(options);
  clock = Date.now(); // the binding cannot be newer than the clock
  await open(gatewayOptions);
  clock = today + DAY + MINUTE;
}

async function ask(messages, extra = {}) {
  const response = await gateway.handle(new Request("http://127.0.0.1/v1/chat/completions", { method: "POST",
    headers: { authorization: `Bearer ${localKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: `openai/${model}`, messages, max_completion_tokens: 1024, ...extra }) }));
  const body = await response.json().catch(() => null);
  return { status: response.status, code: body?.error?.code ?? null };
}
const hello = [{ role: "system", content: "Be brief." }, { role: "user", content: "hello" }];
const followUp = [...hello, { role: "assistant", content: "fine" }, { role: "user", content: "and now?" }];
const decisions = () => db.all("SELECT state, windowStart FROM quotaEnforcementDecisions ORDER BY rowid");

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openai-daily-"));
  calls = []; respond = ok; gateway = null; db = null;
  clock = Date.now();
  today = clock - clock % DAY;
  localKey = "pr-protected-" + randomBytes(32).toString("hex");
});
afterEach(async () => {
  peer.closeAllConnections();
  await gateway?.close();
  db?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("text conversation", () => {
  it("sends the whole history with the server-owned effort and estimates the complete body", async () => {
    await start();
    expect(await ask(hello)).toMatchObject({ status: 200 });
    clock += MINUTE;
    expect(await ask(followUp)).toMatchObject({ status: 200 });
    expect(calls.map(call => call.path)).toEqual(["/v1/chat/completions", "/v1/chat/completions"]);
    expect(calls[1].body).toEqual({ model, messages: followUp, max_completion_tokens: 1024, stream: false, n: 1,
      reasoning_effort: "low" });
    const { quantity } = db.all("SELECT submission AS quantity FROM quotaEnforcementDecisions ORDER BY rowid")[1];
    const bytes = Buffer.byteLength(JSON.stringify(calls[1].body), "utf8");
    expect(JSON.parse(quantity).estimate.inputTokens).toBe(String(Math.ceil(bytes * 1.5)));
    expect(decisions().map(row => row.state)).toEqual(["measured", "measured"]);
  });

  it("refuses tools, streaming, another effort and a longer output before any dispatch", async () => {
    await start();
    for (const extra of [{ tools: [] }, { stream: true }, { reasoning_effort: "high" }, { max_completion_tokens: 1025 }]) {
      expect((await ask(hello, extra)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await ask([...hello, { role: "tool", content: "1" }])).status).toBe(400);
    expect((await ask([{ role: "user", content: "x".repeat(70_000) }])).status).toBeGreaterThanOrEqual(400);
    expect(calls).toEqual([]);
    expect(decisions()).toEqual([]);
  });

  it("keeps history refused for a profile that did not enable it", () => {
    const body = { model: "openai/x", messages: followUp, max_completion_tokens: 4 };
    expect(validTextRequest(body, "openai/x")).toBe(false);
    expect(validTextRequest({ ...body, messages: hello, reasoning_effort: "low" }, "openai/x")).toBe(false);
  });
});

describe("resuming after idle", () => {
  it("admits the next turn after the evidence expired, only when enabled", async () => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    clock += 60 * MINUTE;
    expect((await ask(followUp)).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("stays closed after idle without the explicit option", async () => {
    await start({ resumeAfterIdle: false });
    expect((await ask(hello)).status).toBe(200);
    clock += 6 * MINUTE;
    expect(await ask(followUp)).toEqual({ status: 403, code: "no_eligible_candidate" });
    expect(calls).toHaveLength(1);
  });

  it("does not resume after a known failure or keep a retry or fallback", async () => {
    await start();
    respond = failed;
    expect((await ask(hello)).status).toBeGreaterThanOrEqual(400);
    for (const idle of [MINUTE, 60 * MINUTE]) {
      clock += idle;
      respond = ok;
      expect((await ask(hello)).status).toBe(403);
    }
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["revoked consent", () => db.run("UPDATE quotaGuardPolicies SET acceptance=NULL")],
    ["a replaced credential", () => db.run("UPDATE providerConnections SET data=?,updatedAt=?",
      [JSON.stringify({ apiKey: "fixture-other" }), new Date(clock).toISOString()])],
    ["a model cooldown", () => db.run("UPDATE providerConnections SET data=json_set(data,'$.rateLimitedUntil',?)",
      [new Date(clock + 3 * 60 * MINUTE).toISOString()])],
  ])("revalidates %s before resuming", async (_label, change) => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    clock += 60 * MINUTE;
    change();
    expect((await ask(followUp)).status).toBeGreaterThanOrEqual(400);
    expect(calls).toHaveLength(1);
  });
});

describe("unresolved submissions", () => {
  it("never retries a timeout, keeps the exposure and blocks the next window", async () => {
    await start(undefined, { timeoutMs: 200 });
    expect((await ask(hello)).status).toBe(200);
    clock += MINUTE;
    respond = () => {};
    expect((await ask(followUp)).status).toBeGreaterThanOrEqual(400);
    respond = ok;
    clock += 60 * MINUTE;
    expect((await ask(followUp)).status).toBe(403);
    expect(calls).toHaveLength(2);
    expect(decisions().map(row => row.state)).toEqual(["measured", "dispatch_possible"]);
    expect(db.all("SELECT COUNT(*) AS count FROM inferenceAttemptEvents WHERE kind='usage'")[0].count).toBe(1);

    await gateway.close(); gateway = null;
    clock = today + 2 * DAY - 10 * MINUTE;
    await expect(open()).rejects.toThrow("admission_previous_commitments_unresolved");
    expect(decisions().map(row => row.state)).toEqual(["measured", "dispatch_possible"]);
  });
});

describe("daily window and restarts", () => {
  it("renews with a restart before midnight and resumes in the new window", async () => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    clock = today + 2 * DAY - 10 * MINUTE;
    await restart();
    expect(await ask(followUp)).toEqual({ status: 503, code: "protected_utc_admission_unavailable" });
    clock = today + 2 * DAY + MINUTE;
    expect((await ask(followUp)).status).toBe(200);
    expect(decisions().map(row => row.windowStart)).toEqual([today + DAY, today + 2 * DAY]);
  });

  it("closes the rest of the day after a restart inside the window", async () => {
    await start();
    await restart();
    expect((await ask(hello)).code).toBe("protected_utc_admission_unavailable");
    expect(calls).toEqual([]);
  });

  it("refuses a second owner and needs offline recovery after an unclean exit", async () => {
    await start();
    expect((await ask(hello)).status).toBe(200);
    await expect(createProtectedGateway({ db, conventionalDb: { all: () => [] }, mode: "quota_guard",
      expectedKeyId: "pilot-local", now })).rejects.toThrow("unrecovered owner epoch");
    db.close(); db = null; gateway = null; // the owner dies without closing
    rmSync(join(directory, "store/db/.quota-guard-owner"));
    await expect(open()).rejects.toThrow("unrecovered owner epoch");
    await recoverProtectedGateway(db, { now });
    expect(decisions().map(row => row.state)).toEqual(["measured"]);
    await open();
    expect((await ask(hello)).code).toBe("protected_utc_admission_unavailable");
    clock = today + 2 * DAY + MINUTE;
    expect((await ask(hello)).status).toBe(200);
  });

  it("refuses a turn that exceeds the persisted local cap, also after renewal", async () => {
    await start({ localCap: 3000 }); // a 20% margin leaves 2400 estimated tokens
    const big = [{ role: "user", content: "x".repeat(2000) }];
    expect((await ask(hello)).status).toBe(200);
    clock += MINUTE;
    expect((await ask(big)).status).toBe(403);
    clock = today + 2 * DAY - 10 * MINUTE;
    await restart();
    clock = today + 2 * DAY + MINUTE;
    expect((await ask(big)).status).toBe(403);
    expect((await ask(hello)).status).toBe(200);
    expect(calls).toHaveLength(2);
  });
});
