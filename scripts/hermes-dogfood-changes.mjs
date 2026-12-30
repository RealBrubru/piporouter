// Approved changes to the protected resources, shared by ./manage and the Dashboard.
// Each one is described first and applied only over the state that was described.
// The store of a changed resource must have no owner. No ledger entry is altered.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { automaticResourceRevision } from "./hermes-dogfood-automatic-policy.mjs";
import { creditFiles, openAiFiles, OPENROUTER_ROUTE, readSettings } from "./hermes-dogfood-status.mjs";

const STORES = { openrouter: "protected", openai: "openai", "openai-credits": "openai-credits" };
const refuse = code => { throw new Error(code); };
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const only = (input, keys) => { if (!Object.keys(input).every(key => ["type", ...keys].includes(key))) refuse("invalid_change"); };
export const provisioned = (state, resource) => existsSync(join(state, STORES[resource], "db/data.sqlite"));
export const automaticModel = (resource, settings) => resource === "openrouter" ? "openrouter/" + OPENROUTER_ROUTE.model
  : resource === "openai" ? settings.openai?.model : settings.openaiCredits?.model;

/** One writer at a time, and only over the exact settings that were read. */
export function updateSettings(state, change, commit = () => {}) {
  const file = join(state, "settings.json"), pending = file + ".automatic";
  try { writeFileSync(pending, "", { mode: 0o600, flag: "wx" }); } catch { refuse("settings_busy"); }
  try {
    const before = readFileSync(file, "utf8");
    writeFileSync(pending, JSON.stringify(change(JSON.parse(before)), null, 2) + "\n", { mode: 0o600 });
    if (readFileSync(file, "utf8") !== before) refuse("settings_busy");
    commit();
    renameSync(pending, file);
  } finally { rmSync(pending, { force: true }); }
}

async function reading(state, resource, read) {
  if (!provisioned(state, resource)) refuse("resource_not_provisioned");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(state, STORES[resource], "db/data.sqlite"), { readOnly: true });
  try {
    db.exec("BEGIN");
    return await read({ get: (sql, values = []) => db.prepare(sql).get(...values), all: (sql, values = []) => db.prepare(sql).all(...values) }, db);
  } finally { db.close(); }
}
/** Claims the store as its only owner. A running gateway or an unrecovered exit refuses it. */
export async function owning(state, resource, write) {
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { claimGuardPilotOwner } = await import("../src/lib/quota/guardPilotFiles.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const file = protectedGatewayFile(join(state, STORES[resource]));
  const release = claimGuardPilotOwner(file);
  let db;
  try {
    db = await openQuotaPilotWriter(file, { manageSignals: false });
    return await write(db);
  } finally { try { db?.close(); } finally { release(); } }
}

const automatic = {
  resource: () => null,
  describe(state, input, settings = readSettings(state)) {
    only(input, ["order"]);
    const { order } = input;
    if (!Array.isArray(order) || new Set(order).size !== order.length || !order.every(name => typeof name === "string" && Object.hasOwn(STORES, name))) refuse("invalid_change");
    const models = {}, revisions = {};
    for (const name of order) {
      if (!provisioned(state, name)) refuse("resource_not_provisioned");
      models[name] = automaticModel(name, settings);
      if (typeof models[name] !== "string" || !models[name].startsWith(name + "/")) refuse("resource_model_invalid");
      try { revisions[name] = automaticResourceRevision(state, name, settings); } catch { refuse("approval_inputs_unavailable"); }
    }
    const previous = settings.automatic ?? null;
    return { unchanged: !order.length && !previous, current: { order: Array.isArray(previous?.order) ? previous.order : [] }, proposed: { order, models },
      terms: order.length ? [...order.map(name => "automatic_" + name.replace("-", "_")), "automatic_conversation"] : ["automatic_off"],
      basis: digest([previous, models, revisions]), revisions };
  },
  async apply(state, input, plan, fresh) {
    const { AUTOMATIC_POLICY_VERSION } = await import("../src/lib/routing/operationalGateway.js");
    const { order, models } = plan.proposed;
    updateSettings(state, settings => {
      fresh();
      if (automatic.describe(state, input, settings).basis !== plan.basis) refuse("state_changed");
      const { automatic: _previous, ...others } = settings;
      return order.length ? { ...others, automatic: { version: AUTOMATIC_POLICY_VERSION,
        id: randomUUID(), order, models, revisions: plan.revisions, approvedAt: Date.now() } } : others;
    });
  },
};

const openAiPolicy = {
  resource: () => "openai",
  async describe(state, input) {
    only(input, ["usage", "localCap"]);
    const { guardCapAfterMargin } = await import("../src/lib/quota/quotaGuard.js");
    return reading(state, "openai", db => {
      const rows = db.all("SELECT organizationId,groupId,revision,basePolicyDigest,settings,acceptance FROM quotaGuardPolicies");
      const settings = rows.length === 1 ? JSON.parse(rows[0].settings) : null;
      if (settings?.source !== "local_only") refuse("policy_unsupported");
      const [{ organizationId, groupId, revision, acceptance }] = rows;
      const config = JSON.parse(db.get("SELECT config FROM quotaOrganizations WHERE id=?", [organizationId]).config);
      const allowance = String(config.groups.find(group => group.id === groupId).limit), margin = String(config.safetyMargin);
      const usage = settings.sharedAllowance === true ? "separate" : "combined";
      const next = { usage: input.usage ?? usage, localCap: input.localCap ?? settings.localCap };
      if (!["separate", "combined"].includes(next.usage) || typeof next.localCap !== "string" || !/^[1-9][0-9]{0,15}$/.test(next.localCap)) refuse("invalid_change");
      if (BigInt(next.localCap) > BigInt(allowance)) refuse("local_cap_above_allowance");
      const configured = String(readSettings(state).openai.localCap);
      const view = value => ({ ...value, usableCap: String(guardCapAfterMargin(BigInt(value.localCap), margin)) });
      return { unchanged: Boolean(acceptance) && next.usage === usage && next.localCap === settings.localCap && configured === settings.localCap,
        current: view({ usage, localCap: settings.localCap }), proposed: view(next),
        allowance: { nominal: allowance, usable: String(guardCapAfterMargin(BigInt(allowance), margin)), safetyMargin: config.safetyMargin },
        terms: ["openai_" + next.usage, ...(BigInt(next.localCap) > BigInt(settings.localCap) ? ["cap_increase"] : []), "openai_can_charge", "ledger_kept"],
        basis: digest([revision, acceptance, configured, config]), policy: { organizationId, groupId, revision, configured } };
    });
  },
  apply(state, _input, { proposed, policy: { organizationId, groupId, revision, configured } }, fresh) {
    return owning(state, "openai", async db => {
      const { createQuotaEnforcementRepository } = await import("../src/lib/db/repos/quotaEnforcementRepo.js");
      const { guardRiskVersion } = await import("../src/lib/quota/quotaGuard.js");
      const repository = createQuotaEnforcementRepository(db, { mode: "quota_guard" });
      const row = db.get("SELECT revision,settings,acceptance FROM quotaGuardPolicies WHERE organizationId=? AND groupId=?", [organizationId, groupId]);
      if (row?.revision !== revision) refuse("state_changed");
      const { sharedAllowance: _previous, ...kept } = JSON.parse(row.settings);
      const next = { ...kept, localCap: proposed.localCap, ...(proposed.usage === "separate" ? { sharedAllowance: true } : {}) };
      const { writeReservation } = await import("../src/lib/db/repos/reservationTransaction.js");
      updateSettings(state, settings => {
        if (String(settings.openai.localCap) !== configured) refuse("state_changed");
        return { ...settings, openai: { ...settings.openai, localCap: Number(proposed.localCap) } };
      }, () => writeReservation(db, () => {
        fresh();
        db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardPolicyHistory',?,?) ON CONFLICT DO NOTHING",
          [revision, JSON.stringify({ settings: JSON.parse(row.settings), acceptance: JSON.parse(row.acceptance), replacedAt: Date.now() })]);
        const accepted = repository.setGuardPolicy({ organizationId, groupId, ...next, expectedRevision: revision });
        repository.acceptGuardRisk({ organizationId, groupId, revision: accepted, version: guardRiskVersion(next), accepted: true, externalUnknownAccepted: true });
      }));
    });
  },
};

const LIMITS = ["dailyNanoUsd", "monthlyNanoUsd", "maxCompletionTokens", "dailySubmissionLimit"];
const openRouterLimits = {
  resource: () => "openrouter",
  async describe(state, input) {
    only(input, LIMITS);
    const { model, endpoint, scopeId } = OPENROUTER_ROUTE;
    const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
    const { BUDGET_EXECUTION_BINDINGS_SCOPE } = await import("../src/lib/budget/budgetExecutionConstants.js");
    return reading(state, "openrouter", db => {
      const { provider, model: listed, connectionIds } = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'").value);
      if (provider !== "openrouter" || listed !== model || connectionIds.length !== 1) refuse("route_not_approved");
      const policy = JSON.parse(db.get("SELECT configuration FROM budgetPolicies WHERE scopeId=? ORDER BY sequence DESC LIMIT 1", [scopeId]).configuration);
      const tariff = JSON.parse(db.get("SELECT tariff FROM budgetTariffs WHERE scopeId=? AND provider=? AND model=? ORDER BY sequence DESC LIMIT 1", [scopeId, provider, model]).tariff);
      const rows = db.all("SELECT value FROM kv WHERE scope=?", [BUDGET_EXECUTION_BINDINGS_SCOPE]).map(row => JSON.parse(row.value));
      const [binding] = rows, { reason } = createBudgetExecutionBindings(db, { provider, proofKey: readFileSync(join(state, STORES.openrouter, "proof-key")) })
        .resolve(connectionIds[0], model, Date.now());
      // A change interrupted after its new policy leaves the binding on the earlier one. Repeating the change completes it.
      const stale = reason === "budget_manager_policy_changed";
      if ((reason && !stale) || rows.length !== 1 || binding.scopeId !== scopeId || binding.route?.endpoint !== endpoint || binding.tariffRevision !== tariff.revision ||
          tariff.priceKind !== "standard" || Object.values(tariff.rates).some(rate => rate !== "0")) refuse("route_not_approved");
      const stored = db.get("SELECT value FROM kv WHERE scope='budgetDailySubmissionLimits' AND key=?", [scopeId])?.value;
      const current = { dailyNanoUsd: policy.dailyLimit, monthlyNanoUsd: policy.monthlyLimit,
        maxCompletionTokens: binding.profile.maxCompletionTokens, dailySubmissionLimit: JSON.parse(stored ?? "null") };
      const proposed = Object.fromEntries(LIMITS.map(key => [key, input[key] ?? current[key]]));
      const settings = readSettings(state);
      const amounts = [proposed.dailyNanoUsd, proposed.monthlyNanoUsd];
      if (!amounts.every(value => typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value)) || BigInt(amounts[0]) > BigInt(amounts[1]) ||
          !Number.isSafeInteger(proposed.maxCompletionTokens) || proposed.maxCompletionTokens < 1 || proposed.maxCompletionTokens > (settings.agent ? 4096 : 1024) ||
          !Number.isSafeInteger(proposed.dailySubmissionLimit) || proposed.dailySubmissionLimit < 1 || proposed.dailySubmissionLimit > 100_000) refuse("invalid_change");
      const configured = [settings.maxCompletionTokens, settings.dailySubmissionLimit];
      return { unchanged: !stale && LIMITS.every(key => proposed[key] === current[key]) && configured[0] === current.maxCompletionTokens && configured[1] === current.dailySubmissionLimit,
        current, proposed, terms: ["openrouter_zero_price", "ledger_kept"], basis: digest([policy, binding, stored, configured]),
        policy, binding, connectionId: connectionIds[0], configured };
    });
  },
  apply(state, _input, { current, proposed, policy, binding: { policyRevision, route, profile }, connectionId, configured }, fresh) {
    const { model, scopeId } = OPENROUTER_ROUTE;
    return owning(state, "openrouter", async db => {
      const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
      const { createBudgetReservationRepository } = await import("../src/lib/db/repos/budgetReservationRepo.js");
      const { BUDGET_EXECUTION_RISK_VERSION } = await import("../src/lib/budget/budgetExecutionConstants.js");
      const repository = createBudgetReservationRepository(db);
      const bindings = createBudgetExecutionBindings(db, { provider: "openrouter", proofKey: readFileSync(join(state, STORES.openrouter, "proof-key")) });
      const { writeReservation } = await import("../src/lib/db/repos/reservationTransaction.js");
      updateSettings(state, settings => {
        if (settings.maxCompletionTokens !== configured[0] || settings.dailySubmissionLimit !== configured[1]) refuse("state_changed");
        return { ...settings, maxCompletionTokens: proposed.maxCompletionTokens, dailySubmissionLimit: proposed.dailySubmissionLimit };
      }, () => writeReservation(db, () => {
        fresh();
        // The approved tariff and route are kept. A binding covers one policy revision and one profile.
        // A limits revision also invalidates an old automatic approval after A → B → A.
        const newPolicy = LIMITS.some(key => proposed[key] !== current[key]);
        if (newPolicy) repository.savePolicy({ ...policy, revision: "limits-" + randomUUID(), dailyLimit: proposed.dailyNanoUsd,
          monthlyLimit: proposed.monthlyNanoUsd }, { expectedRevision: policy.revision });
        if (newPolicy || policyRevision !== policy.revision) bindings.enable({ connectionId, scopeId, model, enabled: true,
          riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION, route, profile: { inputPaddingPercent: profile.inputPaddingPercent,
            maxBodyBytes: profile.maxBodyBytes, maxCompletionTokens: proposed.maxCompletionTokens } });
        repository.configureDailySubmissionLimit(scopeId, proposed.dailySubmissionLimit);
      }));
    });
  },
};

/** No configuration change: the same checks as a restart, for one resource. */
const reopen = {
  resource: input => input.resource,
  async describe(state, input) {
    only(input, ["resource"]);
    if (typeof input.resource !== "string" || !Object.hasOwn(STORES, input.resource)) refuse("invalid_change");
    if (!provisioned(state, input.resource)) refuse("resource_not_provisioned");
    return { unchanged: false, current: {}, proposed: { resource: input.resource }, terms: ["reopen"], basis: automaticResourceRevision(state, input.resource, readSettings(state)) };
  },
  async apply() {},
};

/**
 * Keeps the reservation of submissions without a conclusive result as estimated exposure, so they stop
 * blocking the resource. Nothing is settled, released or sent again, and every limit still applies.
 */
const retainUnresolved = {
  resource: input => input.resource,
  async describe(state, input) {
    only(input, ["resource"]);
    const { resource } = input;
    if (!["openai", "openai-credits"].includes(resource)) refuse("invalid_change");
    const { readUnresolvedSubmissions, retainedRecords } = await import("../src/lib/quota/retainedExposure.js");
    const { previewRetained } = await import("./hermes-dogfood-openai.mjs");
    return reading(state, resource, async (db, raw) => {
      const found = readUnresolvedSubmissions(db);
      // One submission that cannot be bounded keeps the whole resource blocked.
      const refusal = found.find(item => item.refusal)?.refusal;
      if (refusal) refuse(refusal);
      const settings = readSettings(state), files = resource === "openai"
        ? { ...openAiFiles(state), settings: settings.openai } : { ...creditFiles(state), settings: settings.openaiCredits };
      const submissions = found.map(({ dispatchAt, outcome, httpStatus, unit, reserved }) => ({ dispatchAt, outcome, httpStatus, unit, reserved }));
      return { unchanged: !found.length, current: { submissions },
        proposed: { resource, unit: resource === "openai" ? "tokens" : "nano_usd", retained: String(found.reduce((sum, item) => sum + BigInt(item.reserved), 0n)),
          after: found.length ? await previewRetained(raw, resource, retainedRecords(found, Date.now()), files) : null },
        terms: ["retain_exposure", resource === "openai" ? "retain_openai" : "retain_credits",
          // No tier in the answer is not a contradiction, but the price is then an assumption.
          ...(resource === "openai-credits" && found.some(item => item.serviceTier === null) ? ["retain_tier_unknown"] : []), "retain_not_resent"],
        basis: digest([resource, found]) };
    });
  },
  apply(state, { resource }, plan, fresh) {
    return owning(state, resource, async db => {
      const { insertRetained, readUnresolvedSubmissions, retainedRecords } = await import("../src/lib/quota/retainedExposure.js");
      const { writeReservation } = await import("../src/lib/db/repos/reservationTransaction.js");
      writeReservation(db, () => {
        fresh();
        const found = readUnresolvedSubmissions(db);
        if (digest([resource, found]) !== plan.basis || found.some(item => item.refusal)) refuse("state_changed");
        for (const { key, value } of retainedRecords(found, Date.now())) db.run(insertRetained, [key, value]);
      });
    });
  },
};

const CHANGES = { automatic, openai_policy: openAiPolicy, openrouter_limits: openRouterLimits, reopen, retain_unresolved: retainUnresolved };
const changeOf = input => input && typeof input === "object" && !Array.isArray(input) && typeof input.type === "string" &&
  Object.hasOwn(CHANGES, input.type) ? CHANGES[input.type] : refuse("invalid_change");

export const changedResource = input => changeOf(input).resource(input);
export const describeChange = (state, input) => changeOf(input).describe(state, input);
/** `basis` is what the owner reviewed. Anything else since then refuses the change. */
export async function applyChange(state, input, basis, fresh = () => {}) {
  const plan = await describeChange(state, input);
  if (plan.basis !== basis) refuse("state_changed");
  fresh();
  if (!plan.unchanged) await changeOf(input).apply(state, input, plan, fresh);
}
