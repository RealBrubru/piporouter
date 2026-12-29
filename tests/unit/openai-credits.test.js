import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOperationalGateway } from "@/lib/routing/operationalGateway.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { protectedGatewayFile } from "@/lib/routing/protectedGatewayStore.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { saveCreditAuthorization } from "@/lib/budget/openAiCredits.js";
import { readOpenAiCreditsStatus } from "../../scripts/hermes-dogfood-openai.mjs";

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
const model = "gpt-5.6-luna", store = "a".repeat(64), scopeId = "openai-credits";
const localKey = "pr-protected-" + randomBytes(32).toString("hex");
const settings = { model: "openai-credits/" + model, dailyNanoUsd: "100000000", monthlyNanoUsd: "1000000000" };
let peer, calls, bodies, respond, directory, db, gateway, clock, fingerprints;

const ok = res => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fine" } }],
    usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
};
const COST = 1000n * 250n + 100n * 1200n; // USD 0.25 and USD 1.20 per million tokens
const approval = (extra = {}) => ({ kind: "promotional", observedBalanceNanoUsd: "5000000000", limitNanoUsd: "1000000000",
  declaredRenewal: "monthly", declaredExpiresAt: START + 10 * DAY, acceptedAt: START, validUntil: START + 10 * DAY,
  source: "owner_declaration", riskAccepted: true, ...extra });

beforeAll(async () => {
  peer = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk)).on("end", () => { calls++; bodies.push(JSON.parse(Buffer.concat(chunks))); respond(res); });
  });
  await new Promise(done => peer.listen(0, "127.0.0.1", done));
  upstream.origin = `http://127.0.0.1:${peer.address().port}`;
});
afterAll(() => { peer.closeAllConnections(); return new Promise(done => peer.close(done)); });

const root = () => join(directory, "store");
function provision(authorization = approval()) {
  const input = { model, localApiKey: localKey, provider: "openai", strategy: "priority_order", allowColdStart: true,
    policy: { scopeId, mode: "fixed_daily", revision: "credits-1", currency: "USD", monthlyLimit: settings.monthlyNanoUsd,
      dailyLimit: settings.dailyNanoUsd, timeZone: "UTC", eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6], zeroAdditionalChargesRequired: false },
    tariff: { revision: "credits-1", currency: "USD", priceKind: "standard",
      rates: { input: "0.25", cachedInput: "0.25", cacheWrite: "0.25", output: "1.20", reasoning: "1.20" } },
    connections: [{ providerApiKey: "fixture-second-credential", acceptLiveSpend: true, acceptanceVersion: "estimated-spend-live-v1",
      profile: { conversation: true, reasoningEffort: "low", inputPaddingPercent: 150, maxBodyBytes: 65536, maxCompletionTokens: 1024 } }],
    credits: { authorization, credentialInventory: { storeDigests: [store] },
      identity: { method: "openai-project-key-redacted-match-v1", organizationId: "org_second", projectId: "proj_second",
        apiKeyId: "key_second", checkedAt: START } } };
  execFileSync(process.execPath, ["--import", `data:text/javascript,Date.now=()=>${START}`,
    resolve("..", "scripts/budget-manager-pilot.mjs"), "init", root()], { input: JSON.stringify(input), stdio: ["pipe", "ignore", "pipe"] });
}
async function open() {
  db ??= await openQuotaPilotWriter(protectedGatewayFile(root()), { manageSignals: false });
  gateway = await createProtectedGateway({ db, mode: "budget_manager", expectedKeyId: "budget-pilot-local", now: () => clock,
    budgetProofKey: readFileSync(join(root(), "proof-key")), timeoutMs: 2000,
    conventionalCredentialInventory: () => ({ observedAt: clock, complete: true, stores: 1, storeDigests: [store], fingerprints }) });
}
const request = body => new Request("http://127.0.0.1/v1/chat/completions", { method: "POST",
  headers: { authorization: `Bearer ${localKey}`, "content-type": "application/json" }, body: JSON.stringify(body) });
async function ask(content = "hello", history = []) {
  const response = await gateway.handle(request({ model: `openai/${model}`, max_completion_tokens: 1024,
    messages: [...history, { role: "user", content }] }));
  return { status: response.status, code: (await response.json()).error?.code ?? null };
}
const commitments = () => db.all("SELECT state,reserved,measured,day FROM budgetCommitments ORDER BY rowid");
const renew = extra => saveCreditAuthorization(db, { connectionId: db.get("SELECT id FROM providerConnections").id, scopeId,
  authorization: approval({ acceptedAt: clock, ...extra }), now: () => clock });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openai-credits-"));
  calls = 0; bodies = []; respond = ok; clock = START + MINUTE; gateway = db = null; fingerprints = [];
});
afterEach(async () => {
  peer.closeAllConnections();
  await gateway?.close();
  db?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("credits of a second organization", () => {
  it("prices a conversation in its own ledger and resumes after idle hours and a new day", async () => {
    provision();
    await open();
    expect(await ask()).toEqual({ status: 200, code: null });
    clock += 5 * 60 * MINUTE; // availability evidence is stale
    expect((await ask("again", [{ role: "system", content: "Be brief." }, { role: "user", content: "hello" },
      { role: "assistant", content: "fine" }])).status).toBe(200);
    clock += DAY;
    expect((await ask()).status).toBe(200);
    expect(calls).toBe(3);
    expect(bodies[1]).toMatchObject({ model, reasoning_effort: "low", stream: false, max_completion_tokens: 1024 });
    expect(commitments().map(({ state, measured }) => ({ state, measured }))).toEqual(
      Array(3).fill({ state: "measured", measured: String(COST) }));
  });

  it.each([
    ["an HTTP error, exhausted credits included", res => { res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "credit_balance_exhausted" } })); }],
    ["a response without usage", res => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ model })); }],
    ["a timeout", () => {}],
  ])("sends once and closes the lane after %s", async (_label, answer) => {
    provision();
    await open();
    respond = answer;
    await ask();
    respond = ok;
    expect(await ask()).toEqual({ status: 403, code: "unresolved_submission" });
    clock += 2 * DAY;
    expect(await ask()).toEqual({ status: 403, code: "unresolved_submission" });
    expect(calls).toBe(1);
    expect(commitments()).toMatchObject([{ state: "dispatch_possible", measured: null }]);
    expect(() => renew()).toThrow("unresolved_submission"); // a new grant cannot hide it
  });

  it("stops at the end of the approved grant and needs a new approval, keeping the history", async () => {
    provision();
    await open();
    expect((await ask()).status).toBe(200);
    clock = START + 10 * DAY - MINUTE;
    expect(await ask()).toEqual({ status: 403, code: "credit_authorization_expired" });
    clock = START + 10 * DAY + MINUTE;
    expect(await ask()).toEqual({ status: 403, code: "credit_authorization_expired" });
    expect(() => renew()).toThrow("invalid_credit_authorization"); // still the old expiry
    renew({ declaredExpiresAt: null, validUntil: clock + 20 * DAY });
    expect((await ask()).status).toBe(200);
    expect(calls).toBe(2);
    expect(commitments()).toHaveLength(2);
    expect(db.get("SELECT COUNT(*) AS n FROM kv WHERE scope='openAiCreditAuthorizationHistory'").n).toBe(1);
  });

  it("counts the full reservation against the grant before sending", async () => {
    // One turn reserves at least 1,024 output tokens: USD 0.0012288.
    provision(approval({ observedBalanceNanoUsd: "2000000", limitNanoUsd: "2000000" }));
    await open();
    expect((await ask()).status).toBe(200); // costs 370,000 nano-USD
    expect((await ask("x".repeat(2000))).status).not.toBe(200);
    expect(calls).toBe(1);
    expect(commitments().at(-1).state).not.toBe("dispatch_possible");
    expect((await ask()).status).toBe(200); // the refused reservation was released
  });

  it("holds the daily limit and does not send across midnight", async () => {
    provision();
    await open();
    db.run("UPDATE budgetPolicies SET configuration=json_set(configuration,'$.dailyLimit','1000')");
    expect((await ask()).status).toBe(403);
    db.run("UPDATE budgetPolicies SET configuration=json_set(configuration,'$.dailyLimit',?)", [settings.dailyNanoUsd]);
    clock = today + DAY - MINUTE;
    expect(await ask()).toEqual({ status: 403, code: "credit_day_closing" });
    expect(calls).toBe(0);
    clock = today + DAY + 1;
    expect((await ask()).status).toBe(200);
  });

  it("refuses a credential shared with a conventional store or changed after verification", async () => {
    provision();
    await open();
    const { createHash } = await import("node:crypto");
    fingerprints = [createHash("sha256").update("fixture-second-credential").digest("hex")];
    expect(await ask()).toEqual({ status: 503, code: "protected_inventory_unavailable" });
    fingerprints = [];
    await gateway.close(); gateway = null;
    db.run("UPDATE providerConnections SET data=json_set(data,'$.apiKey','other')");
    await expect(open()).rejects.toThrow("credit_identity_unverified");
    expect(calls).toBe(0);
  });

  it.each([
    ["a limit above the declared balance", { limitNanoUsd: "5000000001" }],
    ["an unknown balance", { observedBalanceNanoUsd: null }],
    ["an approval longer than the declared expiry", { validUntil: START + 11 * DAY }],
    ["an open-ended approval", { declaredExpiresAt: null, validUntil: START + 32 * DAY }],
    ["no accepted risk", { riskAccepted: false }],
  ])("does not provision with %s", (_label, extra) => {
    expect(() => provision(approval(extra))).toThrow();
  });

  it("reports declared credits apart from calculated cost and unknown provider facts", async () => {
    provision();
    await open();
    await ask();
    const inventoryFile = join(directory, "inventory.json"), admissionFile = join(directory, "admission.json");
    writeFileSync(inventoryFile, JSON.stringify({ complete: true, stores: 1, observedAt: clock }));
    writeFileSync(admissionFile, JSON.stringify({ reason: null, admission: null }));
    const read = () => readOpenAiCreditsStatus({ root: root(), inventoryFile, admissionFile, settings }, clock);
    expect(await read()).toMatchObject({ admission: "open", providerBalance: "unknown", providerReportedCharge: "unknown",
      calculatedUsd: { today: "0.00037", month: "0.00037" }, limitsUsd: { daily: "0.1", monthly: "1" }, submissionsToday: 1,
      grant: { source: "declared by the owner", declaredBalanceUsd: "5", limitUsd: "1", usedOrReservedUsd: "0.00037" } });
    clock += 11 * DAY;
    writeFileSync(inventoryFile, JSON.stringify({ complete: true, stores: 1, observedAt: clock }));
    expect((await read()).admission).toBe("closed: credit_authorization_expired");
  });
});

it("reaches the credits only by their own name and never through another lane", async () => {
  const lane = extra => ({ maxBodyBytes: 400, handle: vi.fn(async input => Response.json((await input.json()).model)), ...extra });
  const lanes = { openrouter: lane(), openai: lane(), "openai-credits": lane({ forwardAs: "openai" }) };
  const operational = createOperationalGateway(lanes, "openrouter");
  expect(await (await operational.handle(request({ model: "openai-credits/x" }))).json()).toBe("openai/x");
  expect(lanes.openai.handle).not.toHaveBeenCalled();
  expect(await (await operational.handle(request({ model: "openai/x" }))).json()).toBe("openai/x");
  for (const handler of [lanes.openai, lanes["openai-credits"]]) expect(handler.handle).toHaveBeenCalledOnce();
});

describe("provisioning inputs", () => {
  const python = code => JSON.parse(execFileSync("python3", ["-B", "-c", `
import io, json, urllib.error
import provision_credits as p
def outcome(run):
    try: return run()
    except Exception as error: return type(error).__name__
${code}`], { cwd: resolve("..", "scripts/openai-daily"), encoding: "utf8" }));

  it("matches the existing key to exactly one active key of the project", () => {
    expect(python(`
key = lambda **extra: {"object": "organization.project.api_key", "id": "key_1", "redacted_value": "sk-proj-********wxyz", "status": "active", "owner_project_access": "active", "expires_at": None, **extra}
def pages(*lists):
    left = list(lists)
    def read(path, bearer):
        assert bearer == "admin" and path.startswith("/organization/projects/proj/api_keys?")
        data = left.pop(0)
        return {"object": "list", "data": data, "has_more": bool(left), "last_id": "last"}
    return read
match = lambda *lists: outcome(lambda: p.match_project_key("sk-proj-secretwxyz", "proj", "admin", pages(*lists), now=100))
print(json.dumps([match([key(id="other", redacted_value="sk-proj-***aaaa")], [key()]), match([key(redacted_value="sk-pro...wxyz")]),
  match([key()], [key(id="key_2")]), match([]), match([key(redacted_value="wxyz")]), match([key(expires_at=99)]), match([key(status="inactive")])]))`))
      .toEqual(["key_1", "key_1", "ValueError", "ValueError", "ValueError", "ValueError", "ValueError"]);
  });

  it("requires the second organization's Admin key to be refused by the personal project", () => {
    expect(python(`
def read(code):
    def inner(path, bearer):
        assert path == "/organization/projects/personal"
        if code: raise urllib.error.HTTPError(path, code, "", {}, io.BytesIO())
        return {}
    return inner
print(json.dumps([outcome(lambda: p.assert_other_organization({"project": "personal"}, "admin", read(code))) for code in (404, 403, 0, 401, 500)]))`))
      .toEqual([null, null, "ValueError", "HTTPError", "HTTPError"]);
  });

  it("ends an approval at the declared expiry, or after 31 days when unknown", () => {
    expect(python(`
day = 86400000
make = lambda *args: outcome(lambda: p.authorization(*args, "1000000000", now=10 * day))
fields = lambda value: [value["limitNanoUsd"], value["declaredExpiresAt"], value["validUntil"] // day]
print(json.dumps([fields(make("promotional", "0,5", "1970-01-21", "monthly")), fields(make("purchased", "20", "unknown", "none")),
  make("promotional", "5", "1970-01-11", "monthly"), make("promotional", "unknown", "unknown", "monthly"), make("free", "5", "unknown", "monthly")]))`))
      .toEqual([["500000000", 20 * DAY, 20], ["1000000000", null, 41], "ValueError", "ValueError", "ValueError"]);
  });
});
