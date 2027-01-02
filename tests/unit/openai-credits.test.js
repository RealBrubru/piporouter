import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOperationalGateway } from "@/lib/routing/operationalGateway.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { insertRetained, readUnresolvedSubmissions, retainedRecords } from "@/lib/quota/retainedExposure.js";
import { createProtectedGateway } from "@/lib/routing/protectedGateway.js";
import { protectedGatewayFile } from "@/lib/routing/protectedGatewayStore.js";
import { openQuotaPilotWriter } from "@/lib/quota/openAiQuotaPilot.js";
import { creditExposure, readCreditAuthorization, saveCreditAuthorization, validCreditAuthorization } from "@/lib/budget/openAiCredits.js";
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

  describe("with an unknown result", () => {
    const unknown = res => { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); };
    const approveExposure = () => {
      const found = readUnresolvedSubmissions(db);
      for (const { key, value } of retainedRecords(found, clock)) db.run(insertRetained, [key, value]);
      return found;
    };

    it("keeps the reservation in its day, month and grant, through a restart and a month rollover", async () => {
      provision(approval({ limitNanoUsd: "3500000", declaredExpiresAt: null, validUntil: START + 30 * DAY }));
      await open();
      respond = unknown;
      await ask();
      respond = ok;
      expect((await ask()).code).toBe("unresolved_submission");
      const [{ reserved, refusal, outcome }] = approveExposure(), row = commitments()[0];
      expect([refusal, outcome, row.state, row.reserved]).toEqual([null, "provider_error", "dispatch_possible", reserved]);
      await gateway.close();
      await open();
      clock += MINUTE;
      expect((await ask()).status).toBe(200);
      const repository = createBudgetReservationRepository(db, { now: () => clock });
      expect(repository.inspect(scopeId).monthly).toMatchObject({ pending: reserved, spent: String(COST) });
      const next = new Date(START); // first day of the next month
      clock = Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1) + MINUTE;
      expect((await ask()).status).toBe(200);
      expect(repository.inspect(scopeId)).toMatchObject({ monthly: { pending: "0", spent: String(COST) }, earlierUncertain: null });
      expect(commitments()[0]).toEqual(row);
      // The grant still counts it: two measured turns and the reservation leave no room for a third turn.
      const connectionId = db.get("SELECT id FROM providerConnections").id;
      expect(creditExposure(db, scopeId, readCreditAuthorization(db, connectionId))).toBe(BigInt(reserved) + 2n * COST);
      const count = calls;
      expect((await ask("x".repeat(4000))).code).toBe("credit_grant_limit_reached");
      expect(calls).toBe(count);
      // Approving the credits again is possible and keeps what they already used.
      clock += MINUTE;
      renew({ limitNanoUsd: "9000000", declaredExpiresAt: null, validUntil: clock + 5 * DAY });
      expect(creditExposure(db, scopeId, readCreditAuthorization(db, connectionId))).toBe(BigInt(reserved) + 2n * COST);
    });

    it("counts a submission that OpenAI may finish after midnight in both days and both months", async () => {
      const lastDay = Date.UTC(2027, 0, 31), firstDay = lastDay + DAY;
      provision(approval({ declaredExpiresAt: null, validUntil: START + 30 * DAY }));
      await open();
      clock = lastDay + DAY - 3 * MINUTE;
      respond = res => { clock = firstDay + MINUTE; unknown(res); }; // answered in the other month
      await ask();
      respond = ok;
      const [{ reserved, refusal }] = approveExposure(), row = commitments()[0];
      expect(refusal).toBe(null);
      const inspect = () => createBudgetReservationRepository(db, { now: () => clock }).inspect(scopeId);
      clock += MINUTE;
      expect(inspect()).toMatchObject({ daily: { pending: reserved }, monthly: { pending: reserved } });
      writeFileSync(join(directory, "admission.json"), JSON.stringify({ reason: null, admission: null }));
      writeFileSync(join(directory, "inventory.json"), JSON.stringify({ complete: true, stores: 1, observedAt: clock, storeDigests: [store], fingerprints: [] }));
      const files = { root: root(), inventoryFile: join(directory, "inventory.json"), admissionFile: join(directory, "admission.json") };
      expect((await readOpenAiCreditsStatus({ ...files, settings: { ...settings, dailyNanoUsd: reserved } }, clock)).admission).toBe("closed: daily_limit_reached");
      expect((await readOpenAiCreditsStatus({ ...files, settings }, clock)).admission).toBe("open");
      expect((await ask()).status).toBe(200);
      clock = firstDay + DAY + MINUTE;
      expect((await ask()).status).toBe(200);
      expect(inspect()).toMatchObject({ daily: { pending: "0", spent: String(COST) }, monthly: { pending: reserved, spent: String(2n * COST) } });
      expect(commitments()[0]).toEqual(row); // still January's reservation
      // A budget that starts the day after can still be charged for it. One that starts later cannot.
      const exposure = grantStartsAt => creditExposure(db, scopeId, approval({ grantStartsAt }));
      expect([exposure(firstDay + 10 * MINUTE), exposure(firstDay + DAY)]).toEqual([BigInt(reserved) + COST, COST]);
    });

    it.each([["no usage", "priority", undefined], ["partial usage", "priority", { prompt_tokens: 100 }],
      ["complete usage", "priority", { prompt_tokens: 100, completion_tokens: 10 }], ["an unreadable tier", { odd: true }, undefined]])(
      "stays blocked when another price tier answered: %s", async (_label, service_tier, usage) => {
        provision();
        await open();
        respond = res => { res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model, service_tier, choices: [{ finish_reason: "stop" }], ...(usage ? { usage } : {}) })); };
        await ask();
        expect(readUnresolvedSubmissions(db)).toMatchObject([{ refusal: "service_tier_incompatible", serviceTier: typeof service_tier === "string" ? service_tier : "unrecognized" }]);
      });

    it("accepts a missing tier as an assumption, and refuses older evidence that contradicts it", async () => {
      provision();
      await open();
      respond = res => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 100 } })); };
      await ask();
      expect(readUnresolvedSubmissions(db)).toMatchObject([{ refusal: null, serviceTier: null }]);
      // Recorded before the tier was kept: incomplete counts are unknown, complete ones show that a term failed.
      db.run("UPDATE inferenceAttemptEvents SET details=json_remove(details,'$.serviceTier') WHERE kind='acknowledge'");
      expect(readUnresolvedSubmissions(db)).toMatchObject([{ refusal: null, serviceTier: null }]);
      db.run("UPDATE inferenceAttemptEvents SET details=json_set(details,'$.outputTokens','10') WHERE kind='usage'");
      expect(readUnresolvedSubmissions(db)).toMatchObject([{ refusal: "exposure_unbounded" }]);
    });

    it("stays blocked when the answer carries every count but does not match the terms", async () => {
      provision();
      await open();
      respond = res => { res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model, service_tier: "default", choices: [{ finish_reason: null }], usage: { prompt_tokens: 100, completion_tokens: 10 } })); };
      await ask();
      expect(readUnresolvedSubmissions(db)).toMatchObject([{ refusal: "exposure_unbounded" }]);
    });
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

  // OpenAI as observed on 2026-12-30: answers name the organization by a short name, never by its ID, and
  // the ID and project sent in a request are enforced with HTTP 401.
  const provider = `
import copy, urllib.parse
SVC = {"object": "organization.project.service_account", "id": "svc_1", "api_key": {"object": "organization.project.service_account.api_key",
       "id": "key_1", "created_at": 11, "value": "synthetic-issued-value"}}
META = {"object": "organization.project.api_key", "id": "key_1", "status": "active", "owner_project_access": "active", "created_at": 11,
        "owner": {"type": "service_account", "service_account": {"id": "svc_1"}}, "expires_at": None}
PERSONAL = {"organization": "org-personal", "project": "proj_personal", "credential": "personal-secret"}
KEYS = {"personal-secret": ("org-personal", "proj_personal"), "synthetic-issued-value": ("org-second", "proj_b"),
        "admin-secret": ("org-second", None), "personal-admin": ("org-personal", None)}
world, sent = {"meta": META, "models": ["${model}"], "me": ["org-second"], "fail": {},
         "keys": [{**META, "last_used_at": None}], "accounts": []}, []
class Answer(io.BytesIO):
    headers = {"openai-organization": "short-name"}
class Opener:
    def open(self, request, timeout):
        url, headers = urllib.parse.urlsplit(request.full_url), {name.lower(): value for name, value in request.header_items()}
        path, body = url.path.removeprefix("/v1"), request.data and json.loads(request.data)
        sent.append([request.get_method(), path, body])
        def refuse(status, code): raise urllib.error.HTTPError(request.full_url, status, "", {}, io.BytesIO(json.dumps({"error": {"code": code}}).encode()))
        organization, project = KEYS.get(headers["authorization"].removeprefix("Bearer "), (None, None))
        if path in world["fail"]:
            if world["fail"][path] is None: raise urllib.error.URLError("offline")
            refuse(*world["fail"][path])
        if organization is None: refuse(401, "invalid_api_key")
        if headers.get("openai-organization", organization) != organization: refuse(401, "mismatched_organization")
        if headers.get("openai-project", project) != project: refuse(401, "mismatched_project")
        page = lambda rows, **extra: Answer(json.dumps({"object": "list", "data": rows, **extra}).encode())
        if path == "/me": return Answer(json.dumps({"orgs": {"data": [{"id": item} for item in world["me"]]}}).encode())
        if path == "/models": return page([])
        if path.startswith("/models/"):
            return Answer(json.dumps({"id": path[8:]}).encode()) if path[8:] in world["models"] else refuse(404, "model_not_found")
        if project is not None: refuse(403, None)
        if body is not None: return Answer(json.dumps(world.get("created", SVC)).encode())
        if path.endswith("/service_accounts"): return page(world["accounts"])
        if path == "/organization/projects":
            if "after=proj_a" in url.query: return page([{"id": "proj_b", "status": "active"}, {"id": "proj_old", "status": "archived"}])
            return page([{"id": "proj_a", "status": "active"}, {"id": "proj_personal", "status": "active"}], has_more=True, last_id="proj_a")
        if path == "/organization": return Answer(json.dumps({"id": organization}).encode())
        if path.endswith("/api_keys"): return page(world["keys"] if "/proj_b/" in path else [{"id": "key_other"}])
        return Answer(json.dumps(world["meta"]).encode())
p.urllib.request.build_opener = lambda *_handlers: Opener()
def why(run):
    try: return run()
    except p.Refusal as refusal: return str(refusal)
`;

  it("lets OpenAI confirm the organization, project, key and model, and names each refusal", () => {
    expect(python(provider + `
organization = lambda key="synthetic-issued-value", typed="": why(lambda: p.organization_of(key, PERSONAL, lambda: typed))
key = lambda project="proj_b", **meta: (world.update(meta={**META, **meta}), why(lambda: p.verify_issued_key(SVC, "org-second", project, "admin-secret")["id"]))[1]
good = [organization(), p.locate("admin-secret", SVC, PERSONAL, "org-second"), key(), why(lambda: p.verify_model("synthetic-issued-value", "org-second", "${model}"))]
bad = [organization("personal-secret"), organization("revoked"), why(lambda: p.locate("personal-admin", SVC, PERSONAL, "org-second")),
       why(lambda: p.inspect("personal-admin", PERSONAL)), why(lambda: p.locate("synthetic-issued-value", SVC, PERSONAL, "org-second")),
       key(status="inactive"), key(created_at=10), key(owner={"type": "user"}), key("proj_a"),
       why(lambda: p.locate("admin-secret", {"api_key": {"id": "key_gone"}}, PERSONAL, "org-second")),
       why(lambda: p.verify_model("synthetic-issued-value", "org-second", "other"))]
world["me"] = []
asked = [organization(typed="org-second"), organization(typed="org-other"), organization(typed="my-company")]
world["fail"] = {"/models": None}; offline = organization()
world["fail"] = {"/models": (500, "Not <a> code")}; broken = organization()
print(json.dumps([good, bad, asked, offline, broken, all(method == "GET" for method, *_ in sent)]))`)).toEqual([
      ["org-second", "proj_b", "key_1", null],
      ["belongs to the personal organization", "HTTP 401 (invalid_api_key)", "Admin key does not belong to organization org-second", "Admin key belongs to the personal",
        "HTTP 403 while reading the projects with the Admin key", ...Array(3).fill("does not match the issuance file"), "(mismatched_project)", "No active project",
        "cannot use the model other"].map(text => expect.stringContaining(text)),
      ["org-second", expect.stringContaining("does not belong to organization org-other"), expect.stringContaining("starts with org-")],
      expect.stringContaining("could not be reached"), expect.stringMatching(/HTTP 500 while.*Try again/), true]);
  });

  it("prepares a key only in an existing project of the other organization, and stores it before verifying", () => {
    expect(python(provider + `
import contextlib, os, tempfile
import credits_key as c
projects = [item["id"] for item in p.inspect("admin-secret", PERSONAL)]
reads_only, folder = all(body is None for *_, body in sent), tempfile.mkdtemp()
with contextlib.redirect_stderr(io.StringIO()) as shown:
    target = c.issue("admin-secret", PERSONAL, "proj_b", folder)
    world["meta"] = {**META, "status": "inactive"}
    unverified = why(lambda: c.issue("admin-secret", PERSONAL, "proj_b", folder))
print(json.dumps([projects, reads_only, [item for item in sent if item[2]][0], oct(os.stat(target).st_mode & 0o777), json.load(open(target)) == SVC,
  unverified, len(os.listdir(folder)), "synthetic-issued-value" in shown.getvalue()]))`))
      .toEqual([["proj_a", "proj_b"], true, ["POST", "/organization/projects/proj_b/service_accounts", { name: "piporouter-credits" }],
        "0o600", true, expect.stringContaining("inactive or expired"), 2, false]);
  });

  it("asks only for the Admin key and the approval of a local budget", () => {
    // The real program in a pseudo-terminal, with OpenAI and the conventional inventory replaced.
    const home = mkdtempSync(join(tmpdir(), "credits-home-"));
    try {
      const issuance = join(home, "piporouter-credits-issuance.x"), instance = join(home, "instance");
      for (const path of [issuance, join(instance, "runtime")]) mkdirSync(path, { recursive: true });
      writeFileSync(join(issuance, "service-account.json"), JSON.stringify(python(provider + "print(json.dumps(SVC))")), { mode: 0o600 });
      const { openai, openaiCredits } = JSON.parse(readFileSync(resolve("..", "scripts/hermes-dogfood/templates/settings.json"), "utf8"));
      writeFileSync(join(instance, "runtime/settings.json"), JSON.stringify({ openai, openaiCredits }));
      writeFileSync(join(instance, "runtime/client.key"), localKey);
      const run = (daily, monthly, days, admin = "admin-secret", models = [model]) => python(provider + `
import os, pty, sys, time
from pathlib import Path
end = time.strftime("%Y-%m-%d", time.gmtime(time.time() + ${days} * 86400))
output = ${JSON.stringify(join(home, "output"))}
pid, tty = pty.fork()
if pid == 0:
    code = 1
    try:
        world["models"] = ${JSON.stringify(models)}
        common = p.provisioning()
        p.provisioning, p.personal_scope = lambda: common, lambda _store: PERSONAL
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
      expect(screen).toContain("Project confirmed by OpenAI: proj_b");
      expect(screen).not.toMatch(/admin-secret|synthetic-issued-value|personal-secret/);
      expect(document.policy).toMatchObject({ dailyLimit: "5000000000", monthlyLimit: "90000000000" });
      expect(document.credits.identity).toMatchObject({ organizationId: "org-second", projectId: "proj_b", apiKeyId: "key_1", serviceAccountId: "svc_1" });
      expect(document.credits.authorization).toMatchObject({ source: "local_budget", limitNanoUsd: "90000000000", validUntil: Date.parse(end) });
      expect(validCreditAuthorization(document.credits.authorization)).toBe(true);
      for (const [args, message] of [[["90", "5", 17], "not above the monthly"], [["5", "90", 40], "at most 31 days"], [["5", "90", 0], "future UTC day"],
        [["5", "90", 17, "personal-admin"], "Admin key does not belong to organization org-second"], [["5", "90", 17, "admin-secret", []], "cannot use the model"]]) {
        const [code, shown, stored] = run(...args);
        expect([code, shown, stored]).toEqual([1, expect.stringContaining(message), null]);
        // Nothing is asked for approval before every check has passed.
        expect(shown.includes("(type YES)")).toBe(false);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  describe("guided setup", () => {
    let home, instance;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "setup-home-")); instance = join(home, "instance");
      mkdirSync(join(instance, "runtime"), { recursive: true });
      const { openai, openaiCredits } = JSON.parse(readFileSync(resolve("..", "scripts/hermes-dogfood/templates/settings.json"), "utf8"));
      writeFileSync(join(instance, "runtime/settings.json"), JSON.stringify({ openai, openaiCredits }));
      writeFileSync(join(instance, "runtime/client.key"), localKey);
    });
    afterEach(() => rmSync(home, { recursive: true, force: true }));
    const saved = name => join(instance, `runtime/.issued-${name}.json`);
    /** The real program in a pseudo-terminal, with OpenAI and the conventional inventory replaced. */
    const run = (resource, answers, { change = "", limits = ["5", "90"], days = 10, found = "[], []", declared = ["/conventional/data.sqlite"] } = {}) => python(provider + `
import os, pty, sys, time
import setup_resource as g
end = time.strftime("%Y-%m-%d", time.gmtime(time.time() + ${days} * 86400))
output, log = ${JSON.stringify(join(home, "output"))}, ${JSON.stringify(join(home, "sent"))}
pid, tty = pty.fork()
if pid == 0:
    code = 1
    try:
        if "${resource}" == "openai": KEYS["synthetic-issued-value"] = ("org-personal", "proj_b")
        kept = json.load(open(${JSON.stringify(join(instance, "runtime/settings.json"))}))
        kept["openai"]["conventionalStores"] = json.loads(${JSON.stringify(JSON.stringify(declared))})
        with open(${JSON.stringify(join(instance, "runtime/settings.json"))}, "w") as file: json.dump(kept, file)
        item = lambda name, keys=0, problem=None, stopped=False: {"entry": {"container": name, "path": "/app/data/db/data.sqlite"}, "label": "container " + name, "problem": problem, "stopped": stopped, "fingerprints": None if problem else {str(number) * 64 for number in range(keys)}}
        g.stores.find = lambda: (${found})
        g.stores.OWN = g.Path("/nonexistent")
        ${change}
        p.personal_scope = lambda _store: PERSONAL
        p.inventory.collect = lambda settings: {"complete": bool(settings["conventionalStores"]), "problem": "none", "fingerprints": [], "storeDigests": ["a" * 64], "usage": []}
        g.__file__, sys.argv = ${JSON.stringify(join(instance, "setup_resource.py"))}, ["setup", "${resource}", *(["${limits[0]}", "${limits[1]}", end] if "${resource}" == "openai-credits" else [])]
        os.environ["HOME"], sys.stdout = ${JSON.stringify(home)}, open(output, "w")
        g.main()
        sys.stdout.close()
        code = 0
    except SystemExit as stop:
        print(stop, file=sys.stderr, flush=True)
    finally:
        json.dump(sent, open(log, "w"))
        os._exit(code)
screen, answers, asked = "", json.loads(${JSON.stringify(JSON.stringify(answers))}), 0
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
created = [path for method, path, body in json.load(open(log)) if method != "GET"]
print(json.dumps({"status": status, "screen": screen, "document": json.load(open(output)) if status == 0 else None, "created": created, "unanswered": len(answers), "end": end}))`);
    const initialize = (script, document, ...options) => execFileSync(process.execPath, ["--no-warnings", resolve("..", "scripts", script), "init", join(home, "store"), ...options],
      { input: JSON.stringify(document), stdio: ["pipe", "ignore", "pipe"] });
    const secrets = /admin-secret|personal-admin|synthetic-issued-value|personal-secret/;
    const ADMIN = ["Admin key (not shown", "admin-secret"], YES = ["(type YES): ", "YES"], PROJECT = ["Number of the project", "2"];

    const service = "/organization/projects/proj_b/service_accounts";
    const issuance = { object: "organization.project.service_account", id: "svc_1", api_key: { object: "organization.project.service_account.api_key", id: "key_1", created_at: 11, value: "synthetic-issued-value" } };
    const document = name => { const folder = join(home, name); mkdirSync(folder); writeFileSync(join(folder, "service-account.json"), JSON.stringify(issuance), { mode: 0o600 }); return join(folder, "service-account.json"); };
    const fails = (result, message, more = {}) => expect(result, result.screen).toMatchObject({ status: 1, created: [], unanswered: 0, screen: expect.stringContaining(message), ...more });

    const box = container => ({ container, path: "/app/data/db/data.sqlite" }), STORES = "CONTAINER:/path: ";
    it("finds the other installations and asks only for a confirmation", () => {
      const setup = (found, answer, declared = []) => {
        const done = run("openai", [...(answer === undefined ? [] : [[STORES, answer]]), ["Admin key (not shown", "personal-admin"], ["Number of the project", "3"], YES], { found, declared });
        expect(done, done.screen).toMatchObject({ status: 0, unanswered: 0 });
        rmSync(saved("openai"));
        return done;
      };
      // A new Docker installation has no keys yet, and Enter is enough.
      const first = setup(`[item("piporouter")], ["container odd"]`, "");
      expect(first.document.conventionalStores).toEqual([box("piporouter")]);
      expect(first.screen).toMatch(/Not checked, because the database is unknown: container odd[\s\S]*1\. container piporouter: checked, 0 key\(s\)[\s\S]*Press Enter to use 1, or type[\s\S]*opens at the next UTC day/);
      // The launcher stores the choice, and only after the approval.
      expect(JSON.parse(readFileSync(join(instance, "runtime/settings.json"), "utf8")).openai.conventionalStores).toEqual([]);
      const several = `[item("one", 2), item("two", 1), item("old", None, "stopped", True)], []`, all = setup(several, "");
      expect(all.document.conventionalStores).toEqual([box("one"), box("two")]);
      expect(all.screen).toMatch(/old: not checked, stopped[\s\S]*Press Enter to use 1, 2, without the stopped ones[\s\S]*Left out by your choice: container old/);
      expect(setup(several, "2").document.conventionalStores).toEqual([box("two")]);
      expect(setup(several, "/other/db/data.sqlite").document.conventionalStores).toEqual([box("one"), box("two"), "/other/db/data.sqlite"]);
      // Nothing new beside what is declared: no question.
      expect(setup("[], []", undefined, ["/a/data.sqlite"]).document.conventionalStores).toEqual(["/a/data.sqlite"]);
    }, 20_000);

    it("never leaves out an unreadable installation without a choice, and requires at least one", () => {
      const refused = (found, answer, message) => fails(run("openai", [[STORES, answer]], { found, declared: [] }), message);
      const mixed = `[item("one", 2), item("hidden", None, "its database could not be read")], []`;
      refused(mixed, "", "No PipoRouter installation was chosen");
      refused(mixed, "1,2", "cannot be read now: container hidden");
      refused(mixed, "3", "not in the list");
      refused(mixed, "relative/path", "absolute path");
      refused("[], []", "", "None was found. At least one is required");
      refused(`[item("old", None, "stopped", True)], []`, "", "start it and run this command again");
      const chosen = run("openai", [[STORES, "1"], ["Admin key (not shown", "personal-admin"], ["Number of the project", "3"], YES], { found: mixed, declared: [] });
      expect(chosen).toMatchObject({ status: 0, document: { conventionalStores: [box("one")] } });
      fails(run("openai", [], { declared: [], found: `g.stores.docker("no-such-command")`, change: `os.environ["PATH"] = "/nonexistent"` }), "Docker did not answer");
    }, 20_000);

    it("refuses a second organization key that an undeclared installation also has", () => {
      const folder = document("piporouter-credits-issuance.a");
      const result = run("openai-credits", [ADMIN], { found: `[{**item("late", 1), "fingerprints": {g.inventory.fingerprint("synthetic-issued-value")}}], []`,
        change: `g.saved_key = lambda *_arguments: ("proj_b", json.load(open(${JSON.stringify(folder)})))` });
      fails(result, "also registered in another PipoRouter");
      expect(result.screen).toContain("Not declared when the personal resource was set up: container late: checked, 1 key(s)");
    });

    it.each(["openai", "openai-credits"])("replaces an earlier key of %s by a new one when an installation was not checked", resource => {
      const file = document("piporouter-old-issuance.x1"), paid = resource === "openai-credits";
      const admin = ["Admin key (not shown", paid ? "admin-secret" : "personal-admin"], project = ["Number of the project", paid ? "2" : "3"];
      const attempt = (found, questions, more) => { const done = run(resource, questions, { found, declared: paid ? ["/conventional/data.sqlite"] : [], ...more }); rmSync(saved(resource), { force: true }); return done; };
      const enter = paid ? [] : [[STORES, ""]], pick = paid ? [] : [[STORES, "1"]];
      // Checked, also without keys: reused, with no other question.
      expect(attempt(`[item("empty")], []`, [...enter, admin, YES])).toMatchObject({ status: 0, created: [], unanswered: 0 });
      // Stopped, unreadable or unknown: the same single approval creates a new key, and the reason is shown.
      for (const [found, answers, name] of [
        [`[item("empty"), item("old", None, "stopped", True)], []`, enter, "container old"],
        [`[item("empty"), item("hidden", None, "its database could not be read")], []`, pick, "container hidden"],
        [`[item("empty")], ["service piporouter-odd"]`, enter, "service piporouter-odd"]]) {
        const done = attempt(found, [...answers, admin, project, YES]);
        expect(done, done.screen).toMatchObject({ status: 0, created: [service], unanswered: 0 });
        expect(done.screen).toMatch(new RegExp(`is not reused[\\s\\S]*${name}[\\s\\S]*A new dedicated key replaces it`));
        expect(done.screen.split("(type YES)")).toHaveLength(2);
        expect(done.screen).not.toMatch(secrets);
      }
      // An unrecorded earlier use is still refused, and not hidden by a new key.
      fails(attempt(`[item("empty")], ["container odd"]`, [...enter, admin], { change: 'world["keys"][0]["last_used_at"] = 12' }), "was already used, and the record of that use is not declared");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(issuance);
    }, 20_000);

    it("recognizes conventional installations only, once each, and asks Docker only for what it needs", () => {
      const container = (name, { running = true, data = ["DATA_DIR=/app/data", null], title = "", image = "x", volume = name, relay = false, targets = ["/app/data"] } = {}) =>
        ({ name: "/" + name, running, image, title, relay, data, mounts: [...targets.map(target => ({ name: volume, source: "/" + volume, target })), null] });
      const title = "PipoRouter", none = { data: [null], targets: [] };
      const list = [container("before-update", { running: false, title, volume: "shared" }), container("current", { title, volume: "shared" }),
        container("other", { image: "someone/9router:1" }), container("retired", { running: false, title }), container("broken", { title }),
        // Surely not conventional.
        container("gateway", { title, targets: ["/code", "/state"] }), container("piporouter-relay", { ...none, image: "node:22", relay: true, targets: ["/relay.cjs"] }),
        container("piporouter-proxy", { ...none, image: "nginx:1.27" }), container("piporouter-db", { ...none, image: "docker.io/library/postgres:17" }), container("blog"),
        // A name or a missing folder proves nothing.
        container("piporouter-custom", { ...none, image: "node:22" }), container("piporouter-relay-data", { ...none, image: "node:22", relay: true, targets: ["/relay.cjs", "/root"] }),
        container("labelled", { ...none, title, image: "nginx:1.27" })];
      const units = join(home, "units"), native = join(home, "native"), closed = join(home, "closed");
      for (const folder of [units, join(native, "db"), join(closed, "db")]) mkdirSync(folder, { recursive: true });
      for (const [name, folder] of [["piporouter-native", native], ["piporouter-closed", closed], ["piporouter-gone", join(home, "gone")]]) {
        writeFileSync(join(units, name + ".service"), `[Service]\nEnvironment=PORT=1 DATA_DIR=${folder} HOME=/x\n`);
      }
      writeFileSync(join(units, "9router-odd.service"), "[Service]\nEnvironmentFile=/etc/odd\n");
      writeFileSync(join(closed, "db/data.sqlite"), "not a database");
      const { found, unknown, calls, evidence } = python(`
import json, sqlite3, stores
database = sqlite3.connect(${JSON.stringify(join(native, "db/data.sqlite"))})
database.execute("CREATE TABLE providerConnections (data TEXT)"); database.commit(); database.close()
containers, calls = json.loads(${JSON.stringify(JSON.stringify(list))}), []
def docker(*arguments):
    calls.append(arguments)
    return "a b" if arguments[0] == "ps" else "\\n".join(map(json.dumps, containers)) + "\\n"
stores.docker = docker
stores.UNITS, stores.OWN = stores.Path(${JSON.stringify(units)}), stores.Path("/nonexistent")
def read(name, path, start):
    if name == "broken": raise OSError("no")
    return {"1" * 64}, []
stores.inventory.read_container = read
found, unknown = stores.find()
keys, unchecked = stores.evidence(found, unknown)
print(json.dumps({"found": [stores.describe(item) for item in found], "unknown": unknown, "calls": calls, "evidence": [sorted(keys), unchecked]}))`);
      const names = ["container labelled", "container piporouter-custom", "container piporouter-relay-data", "service 9router-odd"];
      const closedName = `native installation piporouter-closed (${closed}/db/data.sqlite)`;
      expect(found).toEqual(["container broken: not checked, its database could not be read", "container current: checked, 1 key(s)", "container other: checked, 1 key(s)",
        "container retired: not checked, stopped", `${closedName}: not checked, this user cannot read its database`, `native installation piporouter-native (${native}/db/data.sqlite): checked, 0 key(s)`]);
      expect(unknown).toEqual(names);
      expect(evidence).toEqual([["1".repeat(64)], ["container broken", "container retired", closedName, ...names]]);
      // The filter runs inside Docker. Without it, every environment variable would arrive here.
      const [, inspect] = calls;
      expect(inspect.slice(0, 4)).toEqual(["inspect", "--type", "container", "--format"]);
      expect(inspect[4].match(/\.Config\.\w+/g).sort()).toEqual([".Config.Cmd", ".Config.Env", ".Config.Image", ".Config.Labels"]);
      expect(inspect[4]).toContain('{{if eq (index (split . "=") 0) "DATA_DIR"}}{{json .}}');
      expect(inspect[4]).toContain("{{eq (json .Config.Cmd) ");
      expect(inspect.slice(5)).toEqual(["a", "b"]);
    });

    it("creates the key in an existing project only after the one approval, and finds it again", () => {
      fails(run("openai-credits", [ADMIN, PROJECT, ["(type YES): ", "no"]]), "Cancelled");
      expect(existsSync(saved("openai-credits"))).toBe(false);

      const first = run("openai-credits", [ADMIN, PROJECT, YES]);
      expect(first, first.screen).toMatchObject({ status: 0, created: [service], unanswered: 0 });
      expect(first.screen).toMatch(/also creates one service account, piporouter-credits-[0-9a-f]{6}[\s\S]*USD 5 a day, USD 90 a month[\s\S]*balance, dates and real charge stay unknown[\s\S]*approve this budget/);
      expect(first.screen).not.toMatch(secrets);
      expect(first.document.credits.identity).toMatchObject({ method: "openai-project-service-account-issuance-v1", organizationId: "org-second", projectId: "proj_b", apiKeyId: "key_1", serviceAccountId: "svc_1" });
      expect(first.document.credits.authorization).toMatchObject({ source: "local_budget", limitNanoUsd: "90000000000", validUntil: Date.parse(first.end) });
      expect(statSync(saved("openai-credits")).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(saved("openai-credits"), "utf8"))).toEqual(issuance);

      // The store was not published, for example because the last step failed. The checks may have marked the key as used.
      const again = run("openai-credits", [ADMIN, YES], { change: 'world["keys"][0]["last_used_at"] = 12' });
      expect(again, again.screen).toMatchObject({ status: 0, created: [], unanswered: 0 });
      initialize("budget-manager-pilot.mjs", again.document);

      fails(run("openai-credits", [ADMIN], { change: 'world["keys"] = []' }), "does not list the key saved in");
      expect(JSON.parse(readFileSync(saved("openai-credits"), "utf8"))).toEqual(issuance);
    });

    it.each(["openai", "openai-credits"])("finds an issuance document of %s, unless its earlier use is not recorded", resource => {
      const file = document("piporouter-old-issuance.x1"), admin = resource === "openai" ? ["Admin key (not shown", "personal-admin"] : ADMIN;
      const reused = run(resource, [admin, YES]);
      expect(reused, reused.screen).toMatchObject({ status: 0, created: [], unanswered: 0 });
      expect(reused.screen).not.toMatch(secrets);
      for (const change of ['world["keys"][0]["last_used_at"] = 12', 'del world["keys"][0]["last_used_at"]']) fails(run(resource, [admin], { change }), "was already used, and the record of that use is not declared");
      chmodSync(file, 0o644); // Not private: never read as a key, and never changed.
      expect(run(resource, [admin, ["Number of the project", resource === "openai" ? "3" : "2"], ["(type YES): ", "no"]])).toMatchObject({ created: [], unanswered: 0, screen: expect.stringContaining("Cancelled") });
      expect(statSync(file).mode & 0o777).toBe(0o644);
    });

    it("never writes a key over an existing file or through a link", () => {
      const target = saved("openai-credits"), other = join(home, "other.json");
      for (const [prepare, message] of [
        [() => writeFileSync(target, JSON.stringify(issuance), { mode: 0o644 }), "is not a private file"],
        [() => writeFileSync(target, "mine", { mode: 0o600 }), "Nothing was overwritten"],
        [() => writeFileSync(target, "", { mode: 0o600 }), "Nothing was overwritten"],
        [() => symlinkSync(other, target), "is not a private file"],
        [() => { writeFileSync(other, JSON.stringify(issuance), { mode: 0o600 }); symlinkSync(other, target); }, "is not a private file"],
        [() => mkdirSync(target), "is not a private file"]]) {
        prepare();
        const content = existsSync(other) ? readFileSync(other, "utf8") : null;
        // Refused before any question.
        fails(run("openai-credits", [ADMIN]), message, { unanswered: 1 });
        expect(existsSync(other) ? readFileSync(other, "utf8") : null).toBe(content);
        rmSync(target, { recursive: true }); rmSync(other, { force: true });
      }
      // It appears between the first check and the request.
      const late = run("openai-credits", [ADMIN, PROJECT, YES], { change: `plain = g.approved = p.ask_local_budget
        def race(*a):
            os.symlink(${JSON.stringify(other)}, ${JSON.stringify(target)})
            return plain(*a)
        p.ask_local_budget = race` });
      fails(late, "No key was requested");
      expect(existsSync(other)).toBe(false);
    });

    it("does not request a second key while the first one may exist", () => {
      const target = saved("openai-credits"), lost = `world["fail"] = {"${service}": (502, None)}`;
      for (const change of [lost, `world["fail"] = {"${service}": None}`, `world["fail"] = {"${service}": (408, None)}`, 'world["created"] = {"object": "organization.project.service_account"}']) {
        rmSync(target, { force: true });
        const unknown = run("openai-credits", [ADMIN, PROJECT, YES], { change });
        fails(unknown, "did not confirm the creation", { created: [service] });
        expect(statSync(target).mode & 0o777).toBe(0o600);
      }
      const pending = JSON.parse(readFileSync(target, "utf8")), store = value => writeFileSync(target, JSON.stringify(value));
      expect(pending).toMatchObject({ object: "piporouter.pending_service_account", organization: "org-second", project: "proj_b", name: expect.stringMatching(/^piporouter-credits-[0-9a-f]{6}$/) });
      fails(run("openai-credits", [ADMIN]), "may still appear");
      store({ ...pending, requestedAt: 1 });
      const listed = `world["accounts"] = [{"id": "svc_9", "name": "${pending.name}"}]`;
      fails(run("openai-credits", [ADMIN], { change: listed }), "Delete that service account at OpenAI");
      fails(run("openai-credits", [ADMIN], { change: lost }), "HTTP 502");
      store({ ...pending, organization: "org-third" });
      fails(run("openai-credits", [ADMIN]), "organization org-third");
      // Long enough, and OpenAI does not list it: nothing was created.
      store({ ...pending, requestedAt: 1 });
      expect(run("openai-credits", [ADMIN, PROJECT, YES])).toMatchObject({ status: 0, created: [service] });
      // A refusal that OpenAI certainly gave before creating leaves nothing behind.
      rmSync(target);
      const denied = run("openai-credits", [ADMIN, PROJECT, YES], { change: `world["fail"] = {"${service}": (403, None)}` });
      fails(denied, "HTTP 403", { created: [service] });
      expect(existsSync(target)).toBe(false);
    });

    it("sets up the personal organization, counting and respecting the ledgers of earlier installations", () => {
      const admin = ["Admin key (not shown", "personal-admin"], third = ["Number of the project", "3"];
      const good = run("openai", [admin, third, YES]);
      expect(good, good.screen).toMatchObject({ status: 0, unanswered: 0 });
      expect(good.screen).toMatch(/up to 1,000,000 tokens a UTC day[\s\S]*OpenAI can still charge/);
      expect(good.document.connections[0]).toMatchObject({ openAiOrganizationId: "org-personal", projectId: "proj_b", acceptResidualRisk: true, scopeCheck: { method: "openai-project-key-metadata-v1" } });
      expect(good.document.previousUsage.tokens).toBe("0");
      initialize("quota-guard-pilot.mjs", good.document, "--smart-router-multi");
      rmSync(saved("openai"));

      const earlier = join(home, "earlier.sqlite"), ledger = (key, state) => python(`
import json, sqlite3, time, os
path = ${JSON.stringify(earlier)}
if os.path.exists(path): os.unlink(path)
d = sqlite3.connect(path)
d.executescript("""CREATE TABLE providerConnections(id, provider, data); CREATE TABLE inferenceCoverageEpochs(closedAt);
CREATE TABLE quotaEnforcementDecisions(attemptId, state, measured, windowStart, usageEventId); CREATE TABLE inferenceAttempts(id, connectionId, dispatchAt);
CREATE TABLE inferenceAttemptEvents(eventId, attemptId, kind, version)""")
d.execute("INSERT INTO providerConnections VALUES ('c','openai',?)", [json.dumps({"apiKey": "${key}"})])
d.execute("INSERT INTO inferenceAttempts VALUES ('a','c',1)"); d.execute("INSERT INTO inferenceAttemptEvents VALUES ('e','a','usage',1)")
d.execute("INSERT INTO quotaEnforcementDecisions VALUES ('a','${state}','714',?,'e')", [int(time.time()) // 86400 * 86400000])
d.commit(); print("null")`);
      const settings = JSON.parse(readFileSync(join(instance, "runtime/settings.json"), "utf8"));
      settings.openai.previousStores = [earlier]; writeFileSync(join(instance, "runtime/settings.json"), JSON.stringify(settings));
      const file = document("piporouter-daily-issuance.x2"), used = { change: 'world["keys"][0]["last_used_at"] = 12' };
      ledger("synthetic-issued-value", "measured");
      const counted = run("openai", [admin, YES], used);
      expect(counted, counted.screen).toMatchObject({ status: 0, created: [], document: { previousUsage: { tokens: "714" } } });
      ledger("synthetic-issued-value", "unresolved");
      fails(run("openai", [admin], used), "without a measured result");
      // A new key does not hide an earlier result either, and the usage of the day still counts.
      rmSync(file);
      ledger("another-key", "unresolved");
      fails(run("openai", [admin]), "without a measured result");
      ledger("another-key", "measured");
      expect(run("openai", [admin, third, YES])).toMatchObject({ status: 0, created: [service], document: { previousUsage: { tokens: "714" } } });
    });

    it("stops before creating anything, and says what to do", () => {
      const before = (answers, options) => run("openai-credits", answers, options);
      for (const [options, message] of [[{ limits: ["90", "5"] }, "not above the monthly"], [{ days: 40 }, "at most 31 days"], [{ days: 0 }, "future UTC day"]]) {
        expect(before([ADMIN], options)).toMatchObject({ status: 1, unanswered: 1, screen: expect.stringContaining(message) });
      }
      expect(before([["Admin key (not shown", "personal-admin"]])).toMatchObject({ status: 1, created: [], screen: expect.stringContaining("belongs to the personal organization") });
      // A restricted Admin key cannot read the organization. What is typed must still be accepted by OpenAI.
      const change = 'world["fail"] = {"/organization": (403, None)}', typed = id => ["Organization ID (org-...)", id];
      expect(before([ADMIN, typed("org-wrong")], { change })).toMatchObject({ status: 1, screen: expect.stringContaining("does not belong to organization org-wrong") });
      expect(before([ADMIN, typed("org-second"), PROJECT, YES], { change })).toMatchObject({ status: 0 });
    });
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

  it("pauses the gateway only for the last step of a guided setup, and starts it again after a failure", () => {
    const bin = join(instance, "bin"), log = join(instance, "log"), runtime = join(instance, "runtime");
    mkdirSync(bin);
    const stub = (name, text) => { writeFileSync(join(bin, name), "#!/bin/bash\n" + text); chmodSync(join(bin, name), 0o755); };
    stub("systemctl", `case $2 in is-active) [[ -e ${instance}/active ]] ;; start) touch ${instance}/active; echo start >> ${log} ;; stop) rm ${instance}/active; echo stop >> ${log} ;; esac\n`);
    stub("docker", `[[ $1 == run ]] || exit 1
cat > /dev/null
[[ " $* " != *conventionalStores* ]] || { echo stores >> ${log}; exit; }
[[ " $* " != *" --input-type=module "* ]] || { echo limits >> ${log}; exit; }
echo store >> ${log}
[[ -e ${instance}/works ]] || exit 1
for store in openai openai-credits; do [[ " $* " != *"/.$store.provisioning "* ]] || { mkdir -p ${runtime}/.$store.provisioning/db; touch ${runtime}/.$store.provisioning/db/data.sqlite; }; done
`);
    copyFileSync(join(launchers, "manage"), join(instance, "manage"));
    writeFileSync(join(runtime, "runner-image"), "sha256:" + "a".repeat(64) + "\n");
    writeFileSync(join(runtime, ".issued-openai-credits.json"), "{}");
    writeFileSync(join(instance, "setup_resource.py"), `import os, sys
open(${JSON.stringify(log)}, "a").write("questions " + str(os.path.exists(${JSON.stringify(join(instance, "active"))})) + "\\n")
if os.path.exists(${JSON.stringify(join(instance, "cancel"))}): sys.exit("Cancelled.")
print('{"conventionalStores":["/a/data.sqlite"]}')`);
    writeFileSync(join(instance, "active"), "");
    const run = (...args) => { writeFileSync(log, ""); const done = spawnSync("bash", [join(instance, "manage"), "setup", ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: instance }, encoding: "utf8" });
      return [done.status === 0, readFileSync(log, "utf8").trim().split("\n"), done.stdout + done.stderr]; };
    const credits = ["openai-credits", "5", "90", "2027-01-16"];
    writeFileSync(join(instance, "cancel"), "");
    expect(run(...credits).slice(0, 2)).toEqual([false, ["questions True"]]);
    rmSync(join(instance, "cancel"));
    expect(run(...credits).slice(0, 2)).toEqual([false, ["questions True", "stop", "limits", "store", "start"]]);
    expect([existsSync(join(instance, "active")), existsSync(join(runtime, ".issued-openai-credits.json")), existsSync(join(runtime, "openai-credits"))]).toEqual([true, true, false]);
    writeFileSync(join(instance, "works"), "");
    expect(run(...credits)).toEqual([true, ["questions True", "stop", "limits", "store", "start"], expect.stringContaining("Done: openai-credits is set up.")]);
    expect([existsSync(join(runtime, "openai-credits/db/data.sqlite")), existsSync(join(runtime, ".issued-openai-credits.json"))]).toEqual([true, false]);
    expect(run(...credits)).toEqual([false, [""], expect.stringContaining("already set up")]);
    expect(run("openai").slice(0, 2)).toEqual([true, ["questions True", "stop", "stores", "store", "start"]]);
    for (const wrong of [[], ["openai-credits"], ["openai", "5"], ["other"]]) expect(run(...wrong).slice(0, 2)).toEqual([false, [""]]);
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
