import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOperationalGateway } from "@/lib/routing/operationalGateway.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { protectedGatewayFile } from "@/lib/routing/protectedGatewayStore.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { saveCreditAuthorization, validCreditAuthorization } from "@/lib/budget/openAiCredits.js";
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
const settings = { model: "openai-credits/" + model, bodyBytes: 65536, dailyNanoUsd: "100000000", monthlyNanoUsd: "1000000000" };
let peer, calls, bodies, respond, directory, db, gateway, clock, fingerprints;

const ok = res => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model, service_tier: "default", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "fine" } }],
    usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
};
const COST = 1000n * 250n + 100n * 1200n; // USD 0.25 and USD 1.20 per million tokens
const approval = (extra = {}) => ({ kind: "promotional", observedBalanceNanoUsd: "5000000000", limitNanoUsd: "1000000000",
  grantRef: "fixture_grant", grantStartsAt: today, policyRevision: "credits-1", tariffRevision: "credits-1",
  approvedRates: { input: "0.25", output: "1.20" }, approvedDailyNanoUsd: settings.dailyNanoUsd,
  approvedMonthlyNanoUsd: settings.monthlyNanoUsd, declaredRenewal: "monthly", declaredExpiresAt: START + 10 * DAY, acceptedAt: START, validUntil: START + 10 * DAY,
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
const provisioningInput = authorization => ({ model, localApiKey: localKey, provider: "openai", strategy: "priority_order", allowColdStart: true,
    policy: { scopeId, mode: "fixed_daily", revision: "credits-1", currency: "USD", monthlyLimit: settings.monthlyNanoUsd,
      dailyLimit: settings.dailyNanoUsd, timeZone: "UTC", eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6], zeroAdditionalChargesRequired: false },
    tariff: { revision: "credits-1", currency: "USD", priceKind: "standard",
      rates: { input: "0.25", cachedInput: "0.25", cacheWrite: "0.25", output: "1.20", reasoning: "1.20" } },
    connections: [{ providerApiKey: "fixture-second-credential", acceptLiveSpend: true, acceptanceVersion: "estimated-spend-live-v1",
      profile: { conversation: true, reasoningEffort: "low", inputPaddingPercent: 150, maxBodyBytes: 65536, maxCompletionTokens: 1024 } }],
    credits: { authorization, credentialInventory: { storeDigests: [store] },
      identity: { method: "openai-project-service-account-issuance-v1", organizationId: "org_second", projectId: "proj_second",
        apiKeyId: "key_second", serviceAccountId: "svc_second", model, credentialExpiresAt: null, checkedAt: START } } });
function provision(authorization = approval()) {
  execFileSync(process.execPath, ["--import", `data:text/javascript,Date.now=()=>${START}`,
    resolve("..", "scripts/budget-manager-pilot.mjs"), "init", root()], { input: JSON.stringify(provisioningInput(authorization)), stdio: ["pipe", "ignore", "pipe"] });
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
    expect(bodies[1]).toMatchObject({ model, service_tier: "default", reasoning_effort: "low", stream: false, max_completion_tokens: 1024 });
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

  it("inspects a turn without a reservation and gives the reason of a refusal", async () => {
    provision();
    await open();
    const message = { model: `openai/${model}`, max_completion_tokens: 1024, messages: [{ role: "user", content: "hello" }] };
    expect((await gateway.inspect(request(message))).status).toBe(204);
    expect((await (await gateway.inspect(request({ ...message, max_completion_tokens: 1025 }))).json()).error.code).toBe("no_eligible_candidate");
    clock = approval().validUntil;
    expect((await (await gateway.inspect(request(message))).json()).error.code).toBe("credit_authorization_expired");
    expect([commitments(), calls]).toEqual([[], 0]);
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
    expect(() => renew({ grantRef: "other", declaredExpiresAt: null, validUntil: clock + 20 * DAY })).toThrow("credit_grant_overlap");
    renew({ grantRef: "next_grant", grantStartsAt: START + 10 * DAY, declaredExpiresAt: null, validUntil: clock + 20 * DAY });
    expect((await ask()).status).toBe(200);
    expect(calls).toBe(2);
    expect(commitments()).toHaveLength(2);
    expect(db.get("SELECT COUNT(*) AS n FROM kv WHERE scope='openAiCreditAuthorizationHistory'").n).toBe(1);
  });

  it("keeps cumulative exposure when the same grant is reapproved", async () => {
    provision(approval({ limitNanoUsd: "1500000" }));
    await open();
    expect((await ask()).status).toBe(200);
    clock += MINUTE;
    expect(() => renew({ grantRef: "new_label", grantStartsAt: today })).toThrow("credit_grant_overlap");
    expect(() => renew({ grantStartsAt: START })).toThrow("credit_grant_changed");
    expect(() => renew({ approvedRates: { input: "0.01", output: "0.01" } })).toThrow("invalid_credit_authorization");
    renew({ limitNanoUsd: "1500000" });
    expect((await ask()).status).toBeGreaterThanOrEqual(400);
    expect(calls).toBe(1);
  });

  describe("under a local budget, with the grant unknown", () => {
    const END = today + 3 * DAY;
    const budget = (extra = {}) => {
      const { policyRevision, tariffRevision, approvedRates, approvedDailyNanoUsd, approvedMonthlyNanoUsd } = approval();
      return { source: "local_budget", budgetStartsAt: START, limitNanoUsd: "1500000", acceptedAt: START, validUntil: END, riskAccepted: true,
        policyRevision, tariffRevision, approvedRates, approvedDailyNanoUsd, approvedMonthlyNanoUsd, ...extra };
    };
    const approve = authorization => saveCreditAuthorization(db, { connectionId: db.get("SELECT id FROM providerConnections").id, scopeId, authorization, now: () => clock });
    const again = extra => approve(budget({ budgetStartsAt: clock, acceptedAt: clock, ...extra }));

    it("keeps what was used when approved again, and starts over only after the end", async () => {
      provision(budget());
      await open();
      expect((await ask()).status).toBe(200); // USD 0.00037 of 0.0015. The next turn would reserve USD 0.0012288.
      clock += MINUTE;
      expect((await ask()).status).toBeGreaterThanOrEqual(400);
      again({ validUntil: END + DAY }); // a later date is not more money
      expect((await ask()).status).toBeGreaterThanOrEqual(400);
      expect(JSON.parse(db.get("SELECT value FROM kv WHERE scope='openAiCreditAuthorizations'").value)).toMatchObject({ budgetStartsAt: START, validUntil: END + DAY });
      // Real grant facts cannot hide the usage either.
      clock += MINUTE;
      expect(() => renew({ grantStartsAt: clock, declaredExpiresAt: null, validUntil: clock + DAY })).toThrow("credit_grant_overlap");
      clock = END + DAY - MINUTE;
      expect((await ask()).code).toBe("credit_authorization_expired");
      clock = END + DAY + MINUTE; // it never renews by itself
      expect((await ask()).code).toBe("credit_authorization_expired");
      expect(calls).toBe(1);
      again({ validUntil: clock + DAY });
      expect((await ask()).status).toBe(200);
      expect(commitments().filter(row => row.state === "measured")).toHaveLength(2);
      expect(db.get("SELECT COUNT(*) AS n FROM kv WHERE scope='openAiCreditAuthorizationHistory'").n).toBe(2);
    });

    it("continues the usage of a grant whose end is unknown", async () => {
      provision(approval({ limitNanoUsd: "1500000", declaredExpiresAt: null }));
      await open();
      expect((await ask()).status).toBe(200);
      clock = START + 11 * DAY;
      again({ validUntil: clock + DAY });
      expect((await ask()).status).toBeGreaterThanOrEqual(400);
      expect(calls).toBe(1);
    });

    it("does not hide an unresolved submission", async () => {
      provision(budget());
      await open();
      respond = res => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ model })); };
      await ask();
      expect(() => again({ validUntil: END + DAY })).toThrow("unresolved_submission");
      expect((await ask()).code).toBe("unresolved_submission");
    });

    it("reports the balance, dates and charge as unknown", async () => {
      provision(budget());
      await open();
      const inventoryFile = join(directory, "inventory.json"), admissionFile = join(directory, "admission.json");
      writeFileSync(inventoryFile, JSON.stringify({ complete: true, stores: 1, observedAt: clock, storeDigests: [store], fingerprints: [] }));
      writeFileSync(admissionFile, JSON.stringify({ reason: null, admission: null }));
      expect(await readOpenAiCreditsStatus({ root: root(), inventoryFile, admissionFile, settings }, clock)).toMatchObject({ admission: "open",
        providerBalance: "unknown", providerReportedCharge: "unknown", grant: { source: "local budget approved by the owner", kind: "unknown",
          declaredBalanceUsd: null, declaredRenewal: "unknown", declaredExpiry: "unknown", limitUsd: "0.0015", approvedUntil: new Date(END).toISOString() } });
    });

    it.each([
      ["a guessed balance", { observedBalanceNanoUsd: "5000000000" }],
      ["no end within 31 days", { validUntil: START + 32 * DAY }],
      ["a total above the monthly limit", { limitNanoUsd: "1000000001" }],
      ["no accepted risk", { riskAccepted: false }],
    ])("does not provision with %s", (_label, extra) => {
      expect(() => provision(budget(extra))).toThrow();
    });
  });

  it("blocks an expired credential and a price revision before dispatch", async () => {
    provision();
    await open();
    const scope = db.get("SELECT id FROM providerConnections").id;
    db.run("UPDATE kv SET value=json_set(value,'$.credentialExpiresAt',?) WHERE scope='openAiCreditResources' AND key=?", [clock, scope]);
    expect(await ask()).toEqual({ status: 403, code: "credit_identity_unverified" });
    db.run("UPDATE kv SET value=json_set(value,'$.credentialExpiresAt',NULL) WHERE scope='openAiCreditResources' AND key=?", [scope]);
    db.run("UPDATE budgetTariffs SET tariff=json_set(tariff,'$.revision','outside') WHERE scopeId=?", [scopeId]);
    expect(await ask()).toEqual({ status: 403, code: "credit_terms_changed" });
    expect(calls).toBe(0);
  });

  it("keeps a commitment unresolved if the provider used another service tier", async () => {
    provision();
    await open();
    respond = res => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model, service_tier: "priority", choices: [{ finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    };
    await ask();
    expect(bodies[0].service_tier).toBe("default");
    expect(commitments()).toMatchObject([{ state: "dispatch_possible" }]);
    expect((await ask()).code).toBe("unresolved_submission");
    expect(calls).toBe(1);
  });

  it("counts the full reservation against the grant before sending", async () => {
    // One turn reserves at least 1,024 output tokens: USD 0.0012288.
    provision(approval({ observedBalanceNanoUsd: "2000000", limitNanoUsd: "2000000" }));
    await open();
    expect((await ask()).status).toBe(200); // costs 370,000 nano-USD
    // Planning still fits. Only the check inside the dispatch transaction sees this reservation.
    expect(await ask("x".repeat(2000))).toEqual({ status: 403, code: "credit_grant_limit_reached" });
    expect(calls).toBe(1);
    expect(commitments().at(-1).state).not.toBe("dispatch_possible");
    expect((await ask()).status).toBe(200); // the refused reservation was released
  });

  it("names the unresolved submission that wins a concurrent dispatch", async () => {
    provision();
    await open();
    respond = res => setTimeout(() => ok(res), 200);
    const answers = await Promise.all([ask(), ask()]);
    expect(answers.map(({ status, code }) => [status, code]).sort()).toEqual([[200, null], [403, "unresolved_submission"]]);
    expect(calls).toBe(1);
  });

  it("holds the daily limit and does not send across midnight", async () => {
    provision();
    await open();
    const limit = amount => {
      db.run("UPDATE budgetPolicies SET configuration=json_set(configuration,'$.dailyLimit',?)", [amount]);
      db.run("UPDATE kv SET value=json_set(value,'$.approvedDailyNanoUsd',?) WHERE scope='openAiCreditAuthorizations'", [amount]);
    };
    limit("1000");
    expect(await ask()).toEqual({ status: 403, code: "exceeds_daily_capacity" });
    limit(settings.dailyNanoUsd);
    clock = today + DAY - MINUTE;
    expect(await ask()).toEqual({ status: 403, code: "credit_day_closing" });
    expect(calls).toBe(0);
    clock = today + DAY + 1;
    expect((await ask()).status).toBe(200);
  });

  it("refuses a credential shared with a conventional store or changed after verification", async () => {
    provision();
    await open();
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
    const observe = extra => writeFileSync(inventoryFile, JSON.stringify({ complete: true, stores: 1, observedAt: clock,
      storeDigests: [store], fingerprints: [], ...extra }));
    observe();
    writeFileSync(admissionFile, JSON.stringify({ reason: null, admission: null }));
    const read = () => readOpenAiCreditsStatus({ root: root(), inventoryFile, admissionFile, settings }, clock);
    expect(await read()).toMatchObject({ admission: "open", providerBalance: "unknown", providerReportedCharge: "unknown",
      calculatedUsd: { today: "0.00037", month: "0.00037" }, limitsUsd: { daily: "0.1", monthly: "1" }, submissionsToday: 1,
      grant: { source: "declared by the owner", declaredBalanceUsd: "5", limitUsd: "1", usedOrReservedUsd: "0.00037" } });
    for (const missing of [{ storeDigests: [] }, { fingerprints: undefined }, { complete: false }, { observedAt: clock - MINUTE }]) {
      observe(missing);
      expect((await read()).admission).toBe("closed: conventional inventory unavailable");
    }
    observe({ fingerprints: [createHash("sha256").update("fixture-second-credential").digest("hex")] });
    expect((await read()).admission).toBe("closed: conventional_credential_conflict");
    observe();
    const expire = at => db.run("UPDATE kv SET value=json_set(value,'$.credentialExpiresAt',?) WHERE scope='openAiCreditResources'", [at]);
    expire(clock);
    expect((await read()).admission).toBe("closed: credit_identity_unverified");
    expire(null);
    expect((await read()).admission).toBe("open");
    clock += 11 * DAY;
    observe();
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

  it("requires original service-account issuance and organization-scoped active metadata", () => {
    expect(python(`
common = p.provisioning()
issued = {"object": "organization.project.service_account", "id": "svc_fixture",
          "api_key": {"object": "organization.project.service_account.api_key", "id": "key_1", "created_at": 11, "value": "synthetic-original-secret"}}
meta = {"object": "organization.project.api_key", "id": "key_1", "status": "active", "owner_project_access": "active",
        "created_at": 11, "owner": {"type": "service_account", "service_account": {"id": "svc_fixture"}}, "expires_at": None}
def verify(source, extra=None, org="org_fixture"):
    def read(path, bearer, *, expected_organization):
        assert path == "/organization/projects/proj/api_keys/key_1" and bearer == "admin"
        if org != expected_organization: raise ValueError("unexpected organization")
        return {**meta, **(extra or {})}
    return outcome(lambda: p.verify_issued_key(source, "org_fixture", "proj", "admin", read, common.verify_project_key)["id"])
print(json.dumps([verify(issued), verify({"redacted_value": "syn...ret"}), verify(issued, {"status": "inactive"}),
  verify(issued, {"created_at": 10}), verify(issued, {"owner": {"type":"user"}}), verify(issued, org=None)]))`))
      .toEqual(["key_1", "ValueError", "ValueError", "ValueError", "ValueError", "ValueError"]);
  });

  it("prepares a key only in an existing project of the other organization, and stores it before verifying", () => {
    expect(python(`
import contextlib, os, tempfile
import credits_key as c
personal, sent = {"organization": "org_personal", "project": "proj_personal"}, []
issued = {"object": "organization.project.service_account", "id": "svc_1",
          "api_key": {"object": "organization.project.service_account.api_key", "id": "key_1", "created_at": 11, "value": "synthetic-issued-value"}}
def send(path, bearer, body=None, org="org_second"):
    sent.append([path.split("?")[0], body])
    if body is not None: return issued, org
    if "after=proj_1" in path: return {"object": "list", "data": [{"id": "proj_2", "status": "archived"}]}, org
    return {"object": "list", "data": [{"id": "proj_1", "status": "active"}, {"id": "proj_personal", "status": "active"}], "has_more": True, "last_id": "proj_1"}, org
meta = {"object": "organization.project.api_key", "id": "key_1", "status": "active", "owner_project_access": "active", "created_at": 11,
        "owner": {"type": "service_account", "service_account": {"id": "svc_1"}}, "expires_at": None}
read = lambda path, bearer, *, expected_organization: meta
organization, projects = p.inspect("admin", personal, send)
refused = outcome(lambda: p.inspect("admin", personal, lambda *a, **k: send(*a, **k, org="org_personal")))
mixed = outcome(lambda: p.keys_of("admin", "org_second", "proj_1", lambda *a: send(*a, org="org_third")))
reads_only = all(body is None for _, body in sent)
folder = tempfile.mkdtemp()
with contextlib.redirect_stderr(io.StringIO()) as shown:
    target = c.issue("admin", organization, "proj_1", folder, send, read)
    unverified = outcome(lambda: c.issue("admin", organization, "proj_1", folder, send, lambda *a, **k: {**meta, "status": "inactive"}))
print(json.dumps([organization, [p["id"] for p in projects], refused, mixed, reads_only, sent[-1], oct(os.stat(target).st_mode & 0o777),
  json.load(open(target)) == issued, unverified, len(os.listdir(folder)), "synthetic-issued-value" in shown.getvalue()]))`))
      .toEqual(["org_second", ["proj_1"], "PermissionError", "ValueError", true,
        ["/organization/projects/proj_1/service_accounts", { name: "piporouter-credits" }], "0o600", true, "ValueError", 2, false]);
  });

  it("asks only for the Admin key and the approval of a local budget", () => {
    // The real program in a pseudo-terminal, with OpenAI and the conventional inventory replaced.
    const home = mkdtempSync(join(tmpdir(), "credits-home-"));
    try {
      const issuance = join(home, "piporouter-credits-issuance.x"), instance = join(home, "instance");
      for (const path of [issuance, join(instance, "runtime")]) mkdirSync(path, { recursive: true });
      const issued = { object: "organization.project.service_account", id: "svc_1", api_key: { object: "organization.project.service_account.api_key",
        id: "key_1", created_at: 11, value: "synthetic-issued-value" } };
      writeFileSync(join(issuance, "service-account.json"), JSON.stringify(issued), { mode: 0o600 });
      const { openai, openaiCredits } = JSON.parse(readFileSync(resolve("..", "scripts/hermes-dogfood/templates/settings.json"), "utf8"));
      writeFileSync(join(instance, "runtime/settings.json"), JSON.stringify({ openai, openaiCredits }));
      writeFileSync(join(instance, "runtime/client.key"), localKey);
      const run = (daily, monthly, days, admin = "admin-secret") => python(`
import os, pty, sys, time
from pathlib import Path
end = time.strftime("%Y-%m-%d", time.gmtime(time.time() + ${days} * 86400))
output = ${JSON.stringify(join(home, "output"))}
pid, tty = pty.fork()
if pid == 0:
    code = 1
    try:
        common, scope = p.provisioning(), {"organization": "org_personal", "project": "proj_personal", "credential": "personal-secret"}
        meta = {"object": "organization.project.api_key", "id": "key_1", "status": "active", "owner_project_access": "active", "created_at": 11,
                "owner": {"type": "service_account", "service_account": {"id": "svc_1"}}, "expires_at": None}
        def read(path, bearer, *, expected_organization=None):
            assert expected_organization == ("org_personal" if bearer == "personal-secret" else "org_second")
            return {"id": "${model}"} if path.startswith("/models/") else meta
        common.read_object = read
        def send(path, bearer, body=None):
            assert body is None
            rows = [{"id": "proj_a", "status": "active"}, {"id": "proj_b", "status": "active"}] if path.startswith("/organization/projects?") else \\
                [{"id": "key_1"}] if "/proj_b/" in path else [{"id": "key_other"}]
            return {"object": "list", "data": rows}, "org_personal" if bearer == "personal-admin" else "org_second"
        p.provisioning, p.personal_scope = lambda: common, lambda _store: scope
        p.locate.__defaults__ = (send,)
        p.inventory.collect = lambda _settings: {"complete": True, "fingerprints": [], "storeDigests": ["a" * 64]}
        p.__file__, sys.argv = ${JSON.stringify(join(instance, "provision_credits.py"))}, ["provision", "${daily}", "${monthly}", end]
        os.environ["HOME"], sys.stdout = ${JSON.stringify(home)}, open(output, "w")
        p.main()
        sys.stdout.close()
        code = 0
    except SystemExit as stop:
        print(stop, file=sys.stderr, flush=True)
    finally:
        os._exit(code)
screen, answers = "", [("not stored): ", "${admin}"), ("(type YES): ", "YES")]
while True:
    try: part = os.read(tty, 4096).decode()
    except OSError: break
    if not part: break
    screen += part
    if answers and answers[0][0] in screen.split("\\x00")[-1]:
        time.sleep(0.2)
        os.write(tty, (answers.pop(0)[1] + "\\n").encode())
        screen += "\\x00"
status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
print(json.dumps([status, screen, json.load(open(output)) if status == 0 else None, end]))`);
      const [status, screen, document, end] = run("5", "90", 17);
      expect([status, screen]).toEqual([0, expect.stringContaining("up to USD 5 a day, USD 90 a month")]);
      expect(screen).toContain("organization org_second, project proj_b");
      expect(screen).not.toMatch(/admin-secret|synthetic-issued-value|personal-secret/);
      expect(document.policy).toMatchObject({ dailyLimit: "5000000000", monthlyLimit: "90000000000" });
      expect(document.credits.identity).toMatchObject({ organizationId: "org_second", projectId: "proj_b", apiKeyId: "key_1", serviceAccountId: "svc_1" });
      expect(document.credits.authorization).toMatchObject({ source: "local_budget", limitNanoUsd: "90000000000", validUntil: Date.parse(end) });
      expect(validCreditAuthorization(document.credits.authorization)).toBe(true);
      for (const [args, message] of [[["90", "5", 17], "not above the monthly"], [["5", "90", 40], "at most 31 days"], [["5", "90", 0], "future UTC day"],
        [["5", "90", 17, "personal-admin"], "belongs to the personal organization"]]) {
        expect(run(...args)).toEqual([1, expect.stringContaining(message), null, expect.anything()]);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("ends an approval at the declared expiry, or after 31 days when unknown", () => {
    expect(python(`
day = 86400000
make = lambda kind, balance, expiry, renewal: outcome(lambda: p.authorization("grant", kind, balance, "1970-01-01", expiry, renewal, "1000000000", now=10 * day))
fields = lambda value: [value["limitNanoUsd"], value["declaredExpiresAt"], value["validUntil"] // day]
print(json.dumps([fields(make("promotional", "0,5", "1970-01-21", "monthly")), fields(make("purchased", "20", "unknown", "none")),
  make("promotional", "5", "1970-01-11", "monthly"), make("promotional", "unknown", "unknown", "monthly"), make("free", "5", "unknown", "monthly")]))`))
      .toEqual([["500000000", 20 * DAY, 20], ["1000000000", null, 41], "ValueError", "ValueError", "ValueError"]);
  });
});

describe("instance launchers", () => {
  const launchers = resolve("..", "scripts/hermes-dogfood");
  let instance;
  beforeEach(() => { instance = mkdtempSync(join(tmpdir(), "credits-instance-")); mkdirSync(join(instance, "runtime"), { mode: 0o700 }); });
  afterEach(() => rmSync(instance, { recursive: true, force: true }));

  it("repeats a failed first provisioning and never replaces a published store", () => {
    const bin = join(instance, "bin"), published = join(instance, "runtime/openai-credits");
    mkdirSync(bin);
    const stub = (name, text) => { writeFileSync(join(bin, name), "#!/bin/bash\n" + text); chmodSync(join(bin, name), 0o755); };
    stub("systemctl", "exit 3\n");
    // Runs the real initialization outside a container. The first run fails after the ledger exists.
    // The settings step runs its own program, over this instance.
    stub("docker", `[[ $1 == run ]] || exit 1
if [[ " $* " == *" --input-type=module "* ]]; then
  code=\${@: -1}; code=\${code//\\/code\\//${resolve("..")}/}; exec "${process.execPath}" --input-type=module -e "\${code//\\/state/${instance}/runtime}"
fi
target=\${@: -1}; target=${instance}/runtime\${target#/state}
"${process.execPath}" --import 'data:text/javascript,Date.now=()=>${START}' ${resolve("..", "scripts/budget-manager-pilot.mjs")} init "$target" || exit 1
[[ -e ${instance}/failed ]] || { touch ${instance}/failed; exit 1; }
`);
    copyFileSync(join(launchers, "manage"), join(instance, "manage"));
    writeFileSync(join(instance, "runtime/runner-image"), "sha256:" + "a".repeat(64) + "\n");
    writeFileSync(join(instance, "input.json"), JSON.stringify(provisioningInput(approval())));
    writeFileSync(join(instance, "provision_credits.py"), `print(open(${JSON.stringify(join(instance, "input.json"))}).read())`);
    const others = { dailyNanoUsd: "1", openai: { localCap: 1 } };
    writeFileSync(join(instance, "runtime/settings.json"), JSON.stringify({ ...others, openaiCredits: { model, dailyNanoUsd: "5", monthlyNanoUsd: "6" } }));
    const run = () => spawnSync("bash", [join(instance, "manage"), "provision-openai-credits", "0.1", "1", "2027-01-16"],
      { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: instance }, encoding: "utf8" });
    expect(run().status).not.toBe(0);
    expect(readdirSync(join(instance, "runtime"))).toEqual(["runner-image", "settings.json", "settings.lock"]);
    // The approved limits, and nothing else, reach the settings that the lane compares with its store.
    expect(JSON.parse(readFileSync(join(instance, "runtime/settings.json"), "utf8"))).toEqual({ ...others,
      openaiCredits: { model, dailyNanoUsd: settings.dailyNanoUsd, monthlyNanoUsd: settings.monthlyNanoUsd } });
    mkdirSync(join(instance, "runtime/.openai-credits.provisioning")); // left by a killed attempt
    expect(run()).toMatchObject({ status: 0, stdout: expect.stringContaining("lane provisioned") });
    const ledger = readFileSync(join(published, "db/data.sqlite"));
    expect(protectedGatewayFile(published)).toBe(join(published, "db/data.sqlite"));
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("never overwritten") });
    expect(readFileSync(join(published, "db/data.sqlite")).equals(ledger)).toBe(true);
    expect(existsSync(join(instance, "runtime/.openai-credits.provisioning"))).toBe(false);
  });

  it("refuses a model of another provider before the client starts", () => {
    const source = join(instance, "hermes"), openRouterModel = "openrouter/nvidia/nemotron-3.5-lightning:free";
    for (const name of ["agent", "tools"]) mkdirSync(join(source, name), { recursive: true });
    for (const [name, text] of Object.entries({ "run_agent.py": "AIAgent = None", "agent/__init__.py": "",
      "agent/chat_completion_helpers.py": "", "agent/message_sanitization.py": "", "agent/turn_recovery.py": "",
      "agent/turn_truncation.py": "", "tools/__init__.py": "", "tools/registry.py": "registry = None",
      "tools/toolsets.py": "create_custom_toolset = None" })) writeFileSync(join(source, name), text);
    symlinkSync(source, join(instance, "hermes-source"));
    copyFileSync(join(launchers, "chat.py"), join(instance, "chat.py"));
    // An accepted model reaches the next check, which this output limit fails.
    const run = (option, models) => {
      const lane = name => ({ maxCompletionTokens: 0, ...(models[name] === undefined ? {} : { model: models[name] }) });
      writeFileSync(join(instance, "runtime/settings.json"), JSON.stringify({ ...lane("root"), openai: lane("openai"), openaiCredits: lane("credits") }));
      return spawnSync("python3", ["-B", join(instance, "chat.py"), ...option, "--check"], { encoding: "utf8" }).stderr.trim();
    };
    const refused = "The configured model does not belong to the selected provider. Nothing was sent.", accepted = "Invalid dogfood output limit.";
    expect(run([], {})).toBe(accepted);
    expect(run(["--openai"], { openai: `openai/${model}` })).toBe(accepted);
    expect(run(["--openai-credits"], { credits: `openai-credits/${model}` })).toBe(accepted);
    for (const wrong of [`openai/${model}`, `openai-credits/${model}`, model]) expect(run([], { root: wrong })).toBe(refused);
    for (const wrong of [`openai-credits/${model}`, openRouterModel, model, undefined, 7]) expect(run(["--openai"], { openai: wrong })).toBe(refused);
    for (const wrong of [`openai/${model}`, openRouterModel, "openai-credits/", undefined]) expect(run(["--openai-credits"], { credits: wrong })).toBe(refused);
  });

  it.each([["missing", undefined], ["text", "65536"], ["negative", -1], ["excessive", 1e9]])(
    "keeps every request limit when the credits limit is %s", async (_label, bodyBytes) => {
      const state = join(instance, "runtime");
      writeFileSync(join(state, "settings.json"), JSON.stringify({ bodyBytes: 24576, maxCompletionTokens: 1024,
        openaiCredits: { ...settings, bodyBytes } }));
      const probe = createServer();
      await new Promise(done => probe.listen(0, "127.0.0.1", done));
      const { port } = probe.address();
      await new Promise(done => probe.close(done));
      const child = spawn(process.execPath, ["--no-warnings", resolve("..", "scripts/hermes-dogfood.mjs"), "serve"],
        { env: { ...process.env, DOGFOOD_STATE: state, DOGFOOD_DATA: join(state, "protected"), DOGFOOD_PORT: String(port), DOGFOOD_RELAY: "0" },
          stdio: ["ignore", "pipe", "ignore"] });
      const exited = new Promise(done => child.once("exit", done));
      try {
        await new Promise((done, fail) => { child.stdout.once("data", done); child.once("exit", () => fail(new Error("gateway stopped"))); });
        const send = async (name, content) => {
          const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST",
            headers: { "content-type": "application/json" }, body: JSON.stringify({ model: name, messages: [{ role: "user", content }] }) });
          return [response.status, (await response.json()).error.code];
        };
        expect(await send(settings.model, "hello")).toEqual([503, "lane_body_limit_invalid"]);
        expect(await send(settings.model, "x".repeat(70_000))).toEqual([413, "guard_pilot_body_too_large"]);
        expect(await send("openrouter/any", "hello")).toEqual([503, "dogfood_provisioning_required"]);
        expect(await send("openrouter/any", "x".repeat(30_000))).toEqual([413, "guard_pilot_body_too_large"]);
      } finally {
        child.kill("SIGTERM");
        await exited;
      }
    });
});
