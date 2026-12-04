import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { fields, requireValue, textId, timestamp } from "../db/repos/attemptRegistryState.js";
import { assertQuotaCredentialAvailable } from "../db/repos/quotaCredentialIdentity.js";
import { writeReservation } from "../db/repos/reservationTransaction.js";
import { isOpenAiGuardProfile } from "../quota/openAiGuardEstimate.js";

const LABEL = /^[a-z0-9][a-z0-9_.:-]{0,159}$/i;
export const BUDGET_RISK_VERSION = "estimated-spend-v1";
export const BUDGET_BINDINGS_SCOPE = "budgetSimulationBindings";
/** Simulation configuration. This store cannot issue a transport permit. */
export function createBudgetSimulationBindings(db, { proofKey, now = Date.now } = {}) {
  requireValue(Buffer.isBuffer(proofKey) && proofKey.length >= 32, "budget_simulation_proof_key_required");
  const key = Buffer.from(proofKey);
  const identity = (connectionId, model) => `${connectionId}/${model}`;
  const mac = secret => createHmac("sha256", key).update(secret).digest();
  const readPolicy = scopeId => db.get("SELECT configuration,savedAt FROM budgetPolicies WHERE scopeId=? ORDER BY sequence DESC LIMIT 1", [scopeId]);
  const readTariff = (scopeId, model) => db.get(`SELECT tariff,savedAt FROM budgetTariffs WHERE scopeId=? AND provider='openai'
    AND model=? ORDER BY sequence DESC LIMIT 1`, [scopeId, model]);

  function credential(connectionId) {
    const row = db.get(`SELECT data FROM providerConnections c WHERE c.id=? AND c.provider='openai' AND c.authType='apikey' AND c.isActive=1
      AND NOT EXISTS(SELECT 1 FROM quotaEnforcementConnections p WHERE p.connectionId=c.id)`, [connectionId]);
    const apiKey = row && JSON.parse(row.data).apiKey;
    if (typeof apiKey !== "string" || !apiKey || apiKey.trim() !== apiKey) return null;
    return apiKey;
  }

  function compatibleCredential(connectionId, apiKey, at) {
    try {
      assertQuotaCredentialAvailable(db, connectionId, at);
    } catch (error) {
      if (error.code === "QUOTA_CREDENTIAL_CONFLICT") return false;
      throw error;
    }
    return !db.get(`SELECT 1 FROM providerConnections WHERE id<>? AND
      (trim(json_extract(data,'$.apiKey'))=? OR trim(json_extract(data,'$.accessToken'))=?) LIMIT 1`,
    [connectionId, apiKey, apiKey]);
  }

  const bindingRow = (connectionId, model) => db.get("SELECT value FROM kv WHERE scope=? AND key=?",
    [BUDGET_BINDINGS_SCOPE, identity(connectionId, model)]);
  const decode = row => row && JSON.parse(row.value);
  const store = (connectionId, model, settings) => db.run(
    `INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`,
    [BUDGET_BINDINGS_SCOPE, identity(connectionId, model), JSON.stringify(settings)]);

  function build(connectionId, scopeId, model, profile, at) {
    for (const id of [connectionId, scopeId, model]) textId(id, LABEL);
    fields(profile, ["inputPaddingPercent", "maxBodyBytes", "maxCompletionTokens"]);
    const estimateProfile = { ...profile, model };
    requireValue(isOpenAiGuardProfile(estimateProfile), "invalid_budget_estimator");
    const apiKey = credential(connectionId);
    const policy = decodePolicy(scopeId);
    const tariff = readTariff(scopeId, model);
    requireValue(apiKey && compatibleCredential(connectionId, apiKey, at), "budget_simulation_credential_unavailable");
    requireValue(policy && tariff, "budget_simulation_policy_or_tariff_unavailable");
    requireValue(!policy.zeroAdditionalChargesRequired, "zero_additional_charges_required");
    return { revision: randomUUID(), scopeId, profile: estimateProfile, policyRevision: policy.revision,
      tariffRevision: JSON.parse(tariff.tariff).revision, credentialMac: mac(apiKey).toString("hex"),
      acceptanceVersion: null, acceptedAt: null };
  }

  function decodePolicy(scopeId) {
    const active = readPolicy(scopeId);
    return active && JSON.parse(active.configuration);
  }

  function assignmentForScope(connectionId, model, scopeId) {
    const previous = decode(bindingRow(connectionId, model));
    requireValue(!previous || previous.scopeId === scopeId, "budget_assignment_conflict");
    return previous;
  }

  function enable(input) {
    fields(input, ["connectionId", "scopeId", "model", "profile", "enabled", "riskAccepted", "acceptanceVersion"]);
    const { connectionId, scopeId, model, profile } = input;
    requireValue(input.enabled === true && input.riskAccepted === true &&
      input.acceptanceVersion === BUDGET_RISK_VERSION, "budget_simulation_acceptance_required");
    return writeReservation(db, () => {
      assignmentForScope(connectionId, model, scopeId);
      const at = timestamp(now());
      const settings = build(connectionId, scopeId, model, profile, at);
      store(connectionId, model, { ...settings, acceptanceVersion: BUDGET_RISK_VERSION, acceptedAt: at });
      return { revision: settings.revision };
    });
  }

  function configure({ connectionId, scopeId, model, profile, expectedRevision }) {
    return writeReservation(db, () => {
      const previous = assignmentForScope(connectionId, model, scopeId);
      requireValue((previous?.revision ?? null) === expectedRevision, "budget_revision_changed");
      const settings = build(connectionId, scopeId, model, profile, timestamp(now()));
      store(connectionId, model, settings);
      return { revision: settings.revision };
    });
  }

  function updateConsent({ connectionId, scopeId, model, revision, accept, acceptanceVersion }) {
    return writeReservation(db, () => {
      const previous = decode(bindingRow(connectionId, model));
      requireValue(previous && previous.scopeId === scopeId && previous.revision === revision, "budget_revision_changed");
      const at = timestamp(now());
      if (accept) {
        requireValue(acceptanceVersion === BUDGET_RISK_VERSION, "budget_simulation_acceptance_required");
        const status = currentBinding(connectionId, model, at, previous);
        requireValue(!status.reason, status.reason);
      }
      const next = { ...previous, revision: randomUUID(), acceptanceVersion: accept ? BUDGET_RISK_VERSION : null, acceptedAt: accept ? at : null };
      store(connectionId, model, next);
      return { revision: next.revision };
    });
  }

  function disable(connectionId, model) {
    textId(connectionId, LABEL);
    textId(model, LABEL);
    return writeReservation(db, () => db.run("DELETE FROM kv WHERE scope=? AND key=?", [BUDGET_BINDINGS_SCOPE, identity(connectionId, model)]));
  }

  function resolve(connectionId, model, at, expectedKey) {
    const settings = decode(bindingRow(connectionId, model));
    if (!settings || settings.acceptanceVersion !== BUDGET_RISK_VERSION ||
        !Number.isSafeInteger(settings.acceptedAt) || settings.acceptedAt < 0 || settings.acceptedAt > at) {
      return { reason: "budget_manager_acceptance_required" };
    }
    return currentBinding(connectionId, model, at, settings, expectedKey);
  }

  function currentBinding(connectionId, model, at, settings, expectedKey) {
    const apiKey = credential(connectionId);
    const stored = Buffer.from(settings.credentialMac, "hex");
    if (!apiKey || (expectedKey !== undefined && expectedKey !== apiKey) || stored.length !== 32 ||
        !timingSafeEqual(mac(apiKey), stored) || !compatibleCredential(connectionId, apiKey, at)) {
      return { reason: "budget_manager_credential_changed" };
    }
    const active = readPolicy(settings.scopeId);
    const policy = active && JSON.parse(active.configuration);
    if (!policy || policy.zeroAdditionalChargesRequired) return { reason: "zero_additional_charges_required" };
    if (active.savedAt > at || policy.revision !== settings.policyRevision) return { reason: "budget_manager_policy_changed" };
    const price = readTariff(settings.scopeId, model);
    const tariff = price && JSON.parse(price.tariff);
    if (!tariff || price.savedAt > at || tariff.revision !== settings.tariffRevision) return { reason: "budget_manager_tariff_changed" };
    return { revision: settings.revision, scopeId: settings.scopeId, profile: settings.profile, tariff, timeZone: policy.timeZone };
  }

  function status(connectionId, model, settings, at) {
    const current = currentBinding(connectionId, model, at, settings);
    return { credential: current.reason === "budget_manager_credential_changed" ? "changed" : "configured",
      reason: current.reason ?? null,
      accepted: !current.reason && settings.acceptanceVersion === BUDGET_RISK_VERSION && settings.acceptedAt <= at,
      acceptedAt: settings.acceptanceVersion === BUDGET_RISK_VERSION ? settings.acceptedAt : null };
  }

  return { enable, disable, resolve, configure, updateConsent, status };
}
