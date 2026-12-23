import { randomUUID } from "node:crypto";
import { budgetSimulationVerificationKey, getDashboardAuthSession } from "../auth/dashboardSession.js";
import { createNodeSqliteAdapter } from "../db/adapters/nodeSqliteAdapter.js";
import { getAdapter } from "../db/driver.js";
import { DATA_FILE } from "../db/paths.js";
import { fields, requireValue } from "../db/repos/attemptRegistryState.js";
import { createBudgetReservationRepository } from "../db/repos/budgetReservationRepo.js";
import { BUDGET_BINDINGS_SCOPE, BUDGET_RISK_VERSION, createBudgetSimulationBindings } from "./budgetSimulationBindings.js";
import { decimalBudgetRate } from "./budget.js";

import { hasGeminiDeveloperConnections } from "../gemini/inventory.js";

const LIMIT = 100;
const ID = /^[a-z0-9][a-z0-9_.:-]{0,159}$/i;
const sensitive = /(?:sk-(?:proj-|admin-|svcacct-)?[\w-]+|gh[pousr]_[\w-]+|github_pat_|bearer\s)/i;
const validId = value => typeof value === "string" && ID.test(value) && !sensitive.test(value);
const safeLabel = value => typeof value === "string" && !sensitive.test(value) ? value.slice(0, 80) : null;
const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
const revisions = value => value === null || validId(value);
const tariffFields = ["input", "cachedInput", "cacheWrite", "output", "reasoning"];

async function withWriter(fn) {
  const adapter = await getAdapter();
  if (!["node:sqlite", "better-sqlite3"].includes(adapter.driver)) throw Object.assign(new Error(), { code: "quota_storage_unavailable" });
  const writer = await createNodeSqliteAdapter(DATA_FILE, { manageSignals: false });
  try {
    writer.exec("PRAGMA synchronous=FULL");
    return fn(writer);
  } finally { writer.close(); }
}

async function jsonBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > 8192) {
      await reader.cancel();
      return null;
    }
    chunks.push(next.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sameOrigin(request) {
  const headers = request.headers;
  const host = headers.get("host") ?? new URL(request.url).host;
  const origin = headers.get("origin");
  return headers.get("x-budget-admin") === "1" && headers.get("sec-fetch-site") !== "cross-site" &&
    headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json" &&
    (origin === "https://" + host || origin === "http://" + host);
}

function amount(value) {
  const exact = decimalBudgetRate(value);
  requireValue(exact !== null, "invalid_budget_amount");
  return String(exact);
}

function diagnostics(policy, view) {
  const monthly = view.monthly;
  const total = monthly?.spent != null && monthly.pending != null ? String(BigInt(monthly.spent) + BigInt(monthly.pending)) : null;
  let projection = null;
  const calendar = view.calendar;
  const usable = view.state !== "paused" || view.reasons[0] === "missing_day_opening";
  if (policy.mode === "adaptive_daily" && usable && calendar && monthly?.remaining != null) {
    const remaining = calendar.eligibleDaysRemaining - Number(calendar.eligible);
    const next = new Date(calendar.day + "T00:00:00Z");
    if (remaining > 0) {
      do { next.setUTCDate(next.getUTCDate() + 1); } while (!policy.eligibleWeekdays.includes(next.getUTCDay()));
      projection = { day: next.toISOString().slice(0, 10), allocation: String(BigInt(monthly.remaining) / BigInt(remaining)) };
    }
  }
  return { ...view, exposure: total, projection, providerReportedCharge: null, providerCreditBalance: null };
}

function list(db) {
  const rows = db.all(`SELECT configuration FROM budgetPolicies p
    WHERE sequence=(SELECT max(sequence) FROM budgetPolicies WHERE scopeId=p.scopeId)
    ORDER BY scopeId LIMIT ?`, [LIMIT + 1]);
  const connections = availableConnections(db);
  return {
    ...(hasGeminiDeveloperConnections(db) && { geminiResources: true }),
    budgets: rows.slice(0, LIMIT).map(({ configuration }) => {
      const { scopeId, name, mode } = JSON.parse(configuration);
      return { scopeId, name: safeLabel(name), mode };
    }), connections: connections.slice(0, LIMIT), truncated: rows.length > LIMIT || connections.length > LIMIT,
  };
}

function availableConnections(db) {
  return db.all(`SELECT id, CASE WHEN
      instr(name, nullif(json_extract(data, '$.apiKey'), '')) > 0 OR
      instr(name, nullif(json_extract(data, '$.accessToken'), '')) > 0 THEN NULL ELSE name END AS name
    FROM providerConnections c
    WHERE provider='openai' AND authType='apikey' AND isActive=1 AND
    NOT EXISTS (SELECT 1 FROM quotaEnforcementConnections q WHERE q.connectionId=c.id)
    ORDER BY name,id LIMIT ?`, [LIMIT + 1]).filter(row => validId(row.id)).map(row => ({ id: row.id, name: safeLabel(row.name) }));
}

function detail(db, scopeId, now, proofKey) {
  const row = db.get("SELECT configuration FROM budgetPolicies WHERE scopeId=? ORDER BY sequence DESC LIMIT 1", [scopeId]);
  if (!row) return reply({ code: "budget_not_found" }, 404);
  const policy = JSON.parse(row.configuration);
  const at = now();
  const clock = () => at;
  const repository = createBudgetReservationRepository(db, { now: clock });
  const bindings = createBudgetSimulationBindings(db, { now: clock, proofKey });
  const revisions = db.all(`SELECT tariff FROM budgetTariffs t WHERE scopeId=? AND provider='openai' AND
    sequence=(SELECT max(sequence) FROM budgetTariffs WHERE scopeId=t.scopeId AND provider=t.provider AND model=t.model)
    ORDER BY model LIMIT ?`, [scopeId, LIMIT + 1]);
  const assignments = db.all(`SELECT key,value FROM kv WHERE scope=? AND json_extract(value,'$.scopeId')=?
    ORDER BY key LIMIT ?`, [BUDGET_BINDINGS_SCOPE, scopeId, LIMIT + 1]);
  return reply({
    policy: { ...policy, name: safeLabel(policy.name) }, diagnostics: diagnostics(policy, repository.inspect(scopeId)),
    tariffs: revisions.slice(0, LIMIT).map(row => JSON.parse(row.tariff)),
    assignments: assignments.slice(0, LIMIT).map(({ key, value }) => {
      const [connectionId, model] = key.split("/");
      const settings = JSON.parse(value);
      return { connectionId, model, revision: settings.revision, profile: settings.profile,
        tariffRevision: settings.tariffRevision, policyRevision: settings.policyRevision,
        ...bindings.status(connectionId, model, settings, at) };
    }), truncated: revisions.length > LIMIT || assignments.length > LIMIT,
    riskVersion: BUDGET_RISK_VERSION, transport: "simulated_only",
  });
}

function update(db, input, now, proofKey) {
  const generatedScope = input?.action === "save_policy" && input.scopeId === undefined && input.expectedRevision === null;
  const scopeId = generatedScope ? randomUUID() : input?.scopeId;
  requireValue(validId(scopeId), "invalid_budget_input");
  const repository = createBudgetReservationRepository(db, { now });
  if (input.action === "save_policy") {
    fields(input, ["action", "scopeId", "expectedRevision", "name", "mode", "monthlyAmount", "dailyAmount",
      "timeZone", "eligibleWeekdays", "zeroAdditionalChargesRequired"]);
    const name = typeof input.name === "string" ? input.name.trim() : "";
    requireValue(name && name.length <= 80 && safeLabel(name) && revisions(input.expectedRevision), "invalid_budget_input");
    const policy = { scopeId, revision: randomUUID(), currency: "USD", name, mode: input.mode,
      monthlyLimit: amount(input.monthlyAmount), timeZone: input.timeZone, eligibleWeekdays: input.eligibleWeekdays,
      zeroAdditionalChargesRequired: input.zeroAdditionalChargesRequired };
    if (input.mode === "fixed_daily") policy.dailyLimit = amount(input.dailyAmount);
    return { scopeId, ...repository.savePolicy(policy, { expectedRevision: input.expectedRevision }) };
  }
  if (input.action === "save_tariff") {
    fields(input, ["action", "scopeId", "model", "expectedRevision", "revision", "priceKind", "rates"]);
    fields(input.rates, tariffFields);
    requireValue(validId(input.model) && validId(input.revision) && revisions(input.expectedRevision) &&
      Object.values(input.rates).every(rate => decimalBudgetRate(rate) !== null), "invalid_budget_input");
    return repository.saveTariff({ scopeId, model: input.model, revision: input.revision, provider: "openai",
      currency: "USD", priceKind: input.priceKind, rates: input.rates }, { expectedRevision: input.expectedRevision });
  }
  requireValue(validId(input.connectionId) && validId(input.model), "invalid_budget_input");
  const bindings = createBudgetSimulationBindings(db, { now, proofKey });
  if (input.action === "save_assignment") {
    fields(input, ["action", "scopeId", "connectionId", "model", "expectedRevision", "profile"]);
    requireValue(revisions(input.expectedRevision), "invalid_budget_input");
    const { action: _, ...assignment } = input;
    return bindings.configure(assignment);
  }
  if (input.action === "accept_risk" || input.action === "revoke_risk") {
    fields(input, ["action", "scopeId", "connectionId", "model", "revision", "acceptanceVersion", "confirmed"]);
    const accept = input.action === "accept_risk";
    requireValue(validId(input.revision) && (!accept || input.confirmed === true), "invalid_budget_input");
    return bindings.updateConsent({ scopeId, model: input.model, connectionId: input.connectionId, revision: input.revision,
      accept, acceptanceVersion: input.acceptanceVersion });
  }
  throw Object.assign(new Error(), { code: "invalid_budget_input" });
}

const conflicts = new Set(["budget_revision_changed", "budget_assignment_conflict", "identity_conflict", "budget_time_zone_immutable",
  "budget_manager_credential_changed", "budget_manager_policy_changed", "budget_manager_tariff_changed", "zero_additional_charges_required"]);
const validation = new Set(["invalid_input", "invalid_budget_input", "invalid_budget_amount", "invalid_budget_policy", "invalid_budget_tariff",
  "invalid_budget_estimator", "budget_simulation_acceptance_required", "budget_policy_unavailable",
  "budget_simulation_credential_unavailable", "budget_simulation_policy_or_tariff_unavailable", "invalid_time_order"]);

export function createBudgetAdminApi({ resolveSession = getDashboardAuthSession, read = getAdapter, write = withWriter,
  verificationKey = budgetSimulationVerificationKey, now = Date.now } = {}) {
  return async request => {
    try {
      const session = await resolveSession(request.cookies?.get("auth_token")?.value);
      if (session?.authenticated !== true) return reply({ code: "authentication_required" }, 401);
      if (session.oidc || session.saml) return reply({ code: "local_admin_required" }, 403);
      const proofKey = verificationKey();
      if (!proofKey) return reply({ code: "budget_storage_unavailable" }, 503);
      if (request.method === "GET") {
        const params = new URL(request.url).searchParams;
        const scopeId = params.get("scopeId");
        if ([...params].length > 1 || (params.size && !validId(scopeId))) return reply({ code: "invalid_budget_input" }, 400);
        const db = await read();
        return (db.readTransaction ?? db.transaction).call(db, () => scopeId ? detail(db, scopeId, now, proofKey) : reply(list(db)));
      }
      if (request.method !== "POST" || !sameOrigin(request)) return reply({ code: "invalid_budget_origin" }, 403);
      const input = await jsonBody(request);
      return reply(await write(db => update(db, input, now, proofKey)));
    } catch (error) {
      if (conflicts.has(error.code)) return reply({ code: error.code }, 409);
      if (validation.has(error.code) || error instanceof SyntaxError) return reply({ code: error.code ?? "invalid_budget_input" }, 400);
      return reply({ code: "budget_storage_unavailable" }, 503);
    }
  };
}
