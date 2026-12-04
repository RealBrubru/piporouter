import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBetterSqliteAdapter } from "@/lib/db/adapters/betterSqliteAdapter.js";
import { MIGRATIONS } from "@/lib/db/migrations/index.js";
import { createBudgetReservationRepository } from "@/lib/db/repos/budgetReservationRepo.js";
import { createBudgetAdminApi } from "@/lib/budget/budgetAdminApi.js";
import { createBudgetSimulationBindings } from "@/lib/budget/budgetSimulationBindings.js";

const proofKey = Buffer.alloc(32, 6);
const now = () => Date.UTC(2026, 3, 25, 12);
const origin = "http://local.invalid";
const entry = { action: "save_policy", scopeId: "shared", name: "Shared spending", expectedRevision: null,
  monthlyAmount: "60.000000001", mode: "adaptive_daily", timeZone: "UTC",
  eligibleWeekdays: [0, 1, 2, 3, 4, 5, 6], zeroAdditionalChargesRequired: false };
const price = { action: "save_tariff", scopeId: "shared", model: "fixture-model", expectedRevision: null, revision: "t1",
  priceKind: "standard", rates: { input: "0.100000001", cachedInput: "0.01", cacheWrite: "0.100000001", output: "1", reasoning: "1" } };
const assignment = { action: "save_assignment", scopeId: "shared", connectionId: "connection-a", model: "fixture-model",
  expectedRevision: null, profile: { inputPaddingPercent: 150, maxBodyBytes: 2048, maxCompletionTokens: 100 } };
let db, directory, api, writer;

function call({ payload, token = "session", headers = {}, query = "" } = {}) {
  const method = payload === undefined ? "GET" : "POST";
  const request = new Request(origin + "/api/budgets" + query, { method,
    headers: { ...(method === "POST" ? { origin, "content-type": "application/json", "x-budget-admin": "1" } : {}), ...headers },
    body: method === "POST" ? JSON.stringify(payload) : undefined });
  Object.defineProperty(request, "cookies", { value: { get: () => token ? { value: token } : undefined } });
  return api(request);
}

const save = payload => call({ payload });
const detail = async (scopeId = "shared") => (await call({ query: "?scopeId=" + scopeId })).json();
const count = table => db.get(`SELECT count(*) AS n FROM ${table}`).n;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "budget-admin-"));
  db = createBetterSqliteAdapter(join(directory, "fixture.sqlite"));
  db.exec("PRAGMA synchronous=FULL");
  for (const migration of MIGRATIONS) db.transaction(() => migration.up(db));
  db.run(`INSERT INTO providerConnections(id,name,provider,authType,isActive,data,createdAt,updatedAt)
    VALUES('connection-a','Personal connection','openai','apikey',1,?,'fixture','fixture')`,
  [JSON.stringify({ apiKey: "fixture-do-not-disclose", accessToken: "fixture-other-secret" })]);
  writer = vi.fn(fn => fn(db));
  api = createBudgetAdminApi({ now, read: () => db, write: writer, verificationKey: () => proofKey,
    resolveSession: token => token === "session" ? { authenticated: true } : token === "oidc" ? { authenticated: true, oidc: true } : null });
});
afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("Budget administration", () => {
  it("requires a local session and same-origin JSON writes and excludes credentials", async () => {
    expect((await call({ token: null })).status).toBe(401);
    expect((await call({ token: null, headers: { authorization: "Bearer fixture-token" } })).status).toBe(401);
    expect((await call({ token: "oidc" })).status).toBe(403);
    expect((await call({ payload: entry, headers: { origin: "http://cross.invalid" } })).status).toBe(403);
    expect((await call({ payload: entry, headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect(writer).not.toHaveBeenCalled();
    const response = await call();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ budgets: [], connections: [{ id: "connection-a", name: "Personal connection" }], truncated: false });
    db.run("UPDATE providerConnections SET name=? WHERE id='connection-a'", ["Copied fixture-do-not-disclose"]);
    expect((await (await call()).json()).connections[0].name).toBeNull();
    expect((await call({ query: "?scopeId=good&unknown=1" })).status).toBe(400);
    expect((await call({ query: "?scopeId=missing" })).status).toBe(404);
  });

  it("generates stable scope IDs for creates without changing explicit-ID compatibility", async () => {
    const { scopeId: _, ...create } = entry;
    const response = await save(create);
    expect(response.status).toBe(200);
    const { scopeId, revision } = await response.json();
    expect(scopeId).toMatch(/^[a-f0-9-]{36}$/);
    expect(scopeId).not.toBe(revision);
    expect((await save({ ...create, expectedRevision: revision, name: "Changed" })).status).toBe(400);
    const edited = await save({ ...create, scopeId, expectedRevision: revision, name: "Changed" });
    expect((await edited.json()).scopeId).toBe(scopeId);
    expect((await detail(scopeId)).policy).toMatchObject({ scopeId, name: "Changed" });
    expect((await save(entry)).status).toBe(200);
    expect((await detail()).policy.scopeId).toBe("shared");
  });

  it("prevents both assignment entry points from moving an existing connection and model to another scope", async () => {
    await save(entry);
    await save(price);
    await save({ ...entry, scopeId: "another" });
    await save({ ...price, scopeId: "another" });
    const store = createBudgetSimulationBindings(db, { proofKey, now });
    const { action: _, expectedRevision: __, ...fields } = assignment;
    const initial = store.enable({ ...fields, enabled: true, riskAccepted: true, acceptanceVersion: "estimated-spend-v1" });
    expect(() => store.enable({ ...fields, scopeId: "another", enabled: true, riskAccepted: true,
      acceptanceVersion: "estimated-spend-v1" })).toThrow(expect.objectContaining({ code: "budget_assignment_conflict" }));
    expect((await save({ ...assignment, scopeId: "another", expectedRevision: initial.revision })).status).toBe(409);
    expect(store.resolve(fields.connectionId, fields.model, now())).toMatchObject({ scopeId: "shared", revision: initial.revision });
    expect((await detail("another")).assignments).toEqual([]);
  });

  it("creates and revises all modes with exact amounts and reports known and unknown separately", async () => {
    expect((await save(entry)).status).toBe(200);
    let result = await detail();
    expect(result.policy).toMatchObject({ mode: "adaptive_daily", monthlyLimit: "60000000001" });
    expect(result.diagnostics).toMatchObject({ state: "paused", capacity: null, exposure: "0",
      calendar: { eligibleDaysRemaining: 6 }, projection: { day: "2026-04-26", allocation: "12000000000" },
      providerReportedCharge: null, providerCreditBalance: null });
    expect(count("budgetDayOpenings")).toBe(0);
    expect((await save({ ...entry, expectedRevision: result.policy.revision, mode: "fixed_daily", dailyAmount: "1.000000001",
      eligibleWeekdays: [0, 6] })).status).toBe(200);
    result = await detail();
    expect(result.policy).toMatchObject({ mode: "fixed_daily", dailyLimit: "1000000001", eligibleWeekdays: [0, 6] });
    expect(result.diagnostics.daily.remaining).toBe("1000000001");
    expect((await save({ ...entry, expectedRevision: result.policy.revision, mode: "monthly_only", timeZone: "Europe/Lisbon" })).status).toBe(409);
    expect((await save({ ...entry, expectedRevision: result.policy.revision, mode: "monthly_only" })).status).toBe(200);
    result = await detail();
    expect(result.policy.mode).toBe("monthly_only");
    expect(result.diagnostics.daily).toBeNull();
    expect(result.diagnostics.projection).toBeNull();
    expect((await save(entry)).status).toBe(409);
    expect((await save({ ...entry, scopeId: "another", monthlyAmount: "1.0000000001" })).status).toBe(400);
    expect((await save({ ...entry, scopeId: "another", timeZone: "invalid/time" })).status).toBe(400);
    expect(count("budgetCommitments")).toBe(0);
    expect(count("inferenceAttempts")).toBe(0);
  });

  it("edits tariff and assignment, gates explicit consent, and revokes without admitting a request", async () => {
    expect((await save(entry)).status).toBe(200);
    expect((await save(assignment)).status).toBe(400);
    expect((await save({ ...price, rates: { input: 0.12 } })).status).toBe(400);
    expect((await save(price)).status).toBe(200);
    expect((await save({ ...assignment, apiKey: "fixture-forbidden-value" })).status).toBe(400);
    expect((await save(assignment)).status).toBe(200);
    let result = await detail();
    let current = result.assignments[0];
    expect(result.tariffs[0].rates.input).toBe("0.100000001");
    expect(result.transport).toBe("simulated_only");
    expect(current).toMatchObject({ accepted: false, acceptedAt: null, credential: "configured" });
    const consent = { action: "accept_risk", scopeId: "shared", connectionId: "connection-a", model: "fixture-model",
      acceptanceVersion: "estimated-spend-v1", revision: current.revision, confirmed: true };
    expect((await save({ ...consent, confirmed: false })).status).toBe(400);
    expect((await save({ ...consent, acceptanceVersion: "old" })).status).toBe(400);
    expect((await save(consent)).status).toBe(200);
    expect((await save(consent)).status).toBe(409);
    result = await detail();
    current = result.assignments[0];
    expect(current.accepted).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/fixture-do-not-disclose|fixture-other-secret|credentialMac|fingerprint/);
    expect((await save({ ...price, revision: "t2", expectedRevision: "t1" })).status).toBe(200);
    expect((await detail()).assignments[0]).toMatchObject({ accepted: false, reason: "budget_manager_tariff_changed" });
    expect((await save({ ...consent, action: "revoke_risk", revision: current.revision })).status).toBe(200);
    current = (await detail()).assignments[0];
    expect(current.acceptedAt).toBeNull();
    expect((await save({ ...assignment, expectedRevision: current.revision })).status).toBe(200);
    const store = createBudgetSimulationBindings(db, { proofKey, now });
    expect(store.resolve("connection-a", "fixture-model", now()).reason).toBe("budget_manager_acceptance_required");
    expect(count("budgetTariffs")).toBe(2);
    expect(count("budgetCommitments")).toBe(0);
    expect(count("inferenceAttempts")).toBe(0);
  });

  it("shows a server-computed projection with a frozen opening and known commitments", async () => {
    await save(entry);
    const repo = createBudgetReservationRepository(db, { now });
    repo.openDay("shared");
    const result = await detail();
    expect(result.diagnostics).toMatchObject({ monthly: { remaining: "60000000001", pending: "0" },
      daily: { allocation: "10000000000", remaining: "10000000000" } });
    expect(count("budgetCommitments")).toBe(0);
  });
});
