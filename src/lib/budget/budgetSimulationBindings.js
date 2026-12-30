import { ANTHROPIC_COUNTED_MODEL } from "../anthropic/countedPilot.js";
import { isAnthropicOrganization, isAnthropicWorkspace, isAnthropicDeveloperCredential } from "../anthropic/analyticsClient.js";
import { isGeminiModel } from "../modelCatalog/geminiCatalog.js";
import { exactOpenRouterModel, exactOpenRouterEndpoint } from "../modelCatalog/openRouterCatalog.js";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { fields, requireValue, textId, timestamp } from "../db/repos/attemptRegistryState.js";
import { assertQuotaCredentialAvailable } from "../db/repos/quotaCredentialIdentity.js";
import { writeReservation } from "../db/repos/reservationTransaction.js";
import { isDirectOpenAiConnection } from "../quota/openAiProtectedRequest.js";
import { BUDGET_EXECUTION_BINDINGS_SCOPE, BUDGET_EXECUTION_RISK_VERSION, BUDGET_LIVE_EPOCHS, BUDGET_LOOPBACK_EPOCHS } from "./budgetExecutionConstants.js";
import { AGENT_BODY_BYTES, AGENT_OUTPUT_TOKENS, isOpenAiGuardProfile } from "../quota/openAiGuardEstimate.js";

const LABEL = /^[a-z0-9][a-z0-9_.:-]{0,159}$/i;
export const BUDGET_RISK_VERSION = "estimated-spend-v1";
export const BUDGET_BINDINGS_SCOPE = "budgetSimulationBindings";
export function createBudgetSimulationBindings(db, options) {
  return createBindings(db, options, false);
}

export function createBudgetExecutionBindings(db, options) {
  return createBindings(db, options, true);
}

function createBindings(db, { proofKey, now = Date.now, provider = "openai" } = {}, live) {
  requireValue(Buffer.isBuffer(proofKey) && proofKey.length >= 32,
    live ? "budget_execution_proof_key_required" : "budget_simulation_proof_key_required");
  requireValue(provider === "openai" || (live && ["openrouter", "gemini", "anthropic"].includes(provider)), "unsupported_budget_provider");
  const openrouter = provider === "openrouter";
  const gemini = provider === "gemini";
  const anthropic = provider === "anthropic";
  const explicitRoute = openrouter || gemini || anthropic;
  const key = Buffer.from(proofKey);
  const scope = live ? BUDGET_EXECUTION_BINDINGS_SCOPE : BUDGET_BINDINGS_SCOPE;
  const riskVersion = live ? BUDGET_EXECUTION_RISK_VERSION : BUDGET_RISK_VERSION;
  const acceptanceRequired = live ? "budget_execution_acceptance_required" : "budget_simulation_acceptance_required";
  const identity = (connectionId, model) => `${connectionId}/${model}`;
  const mac = (secret, connectionId, model, settings) => createHmac("sha256", key).update(live
    ? JSON.stringify([riskVersion, connectionId, model, settings.scopeId, settings.policyRevision, settings.tariffRevision,
      settings.revision, settings.acceptedAt, settings.profile, ...(explicitRoute ? [provider, settings.route] : []), secret])
    : secret).digest();
  function scopeIsCompatible(scopeId) {
    const other = live ? BUDGET_BINDINGS_SCOPE : BUDGET_EXECUTION_BINDINGS_SCOPE;
    if (db.get("SELECT 1 FROM kv WHERE scope=? AND json_extract(value,'$.scopeId')=? LIMIT 1", [other, scopeId])) return false;
    const epochs = [...BUDGET_LIVE_EPOCHS, ...BUDGET_LOOPBACK_EPOCHS];
    return !db.get(`SELECT 1 FROM budgetCommitments b JOIN inferenceAttempts a ON a.id=b.attemptId
      JOIN inferenceCoverageEpochs e ON e.id=a.epochId WHERE b.scopeId=? AND
      (e.instrumentationVersion IN (${epochs.map(() => "?").join(",")})) <> ? LIMIT 1`,
    [scopeId, ...epochs, Number(live)]);
  }
  const readPolicy = scopeId => db.get("SELECT configuration,savedAt FROM budgetPolicies WHERE scopeId=? ORDER BY sequence DESC LIMIT 1", [scopeId]);
  const readTariff = (scopeId, model) => db.get(`SELECT tariff,savedAt FROM budgetTariffs WHERE scopeId=? AND provider=?
    AND model=? ORDER BY sequence DESC LIMIT 1`, [scopeId, provider, model]);

  function credential(connectionId) {
    const row = db.get(`SELECT data FROM providerConnections c WHERE c.id=? AND c.provider=? AND c.authType='apikey' AND c.isActive=1
      AND NOT EXISTS(SELECT 1 FROM quotaEnforcementConnections p WHERE p.connectionId=c.id)`, [connectionId, provider]);
    const data = row && JSON.parse(row.data);
    if (live && !isDirectOpenAiConnection(data)) return null;
    if (!live && db.get("SELECT 1 FROM kv WHERE scope=? AND substr(key,1,instr(key,'/')-1)=? LIMIT 1",
      [BUDGET_EXECUTION_BINDINGS_SCOPE, connectionId])) return null;
    const apiKey = data?.apiKey;
    if (typeof apiKey !== "string" || !apiKey || apiKey.trim() !== apiKey || (anthropic && !isAnthropicDeveloperCredential(apiKey))) return null;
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
    [scope, identity(connectionId, model)]);
  const decode = row => row && JSON.parse(row.value);
  const store = (connectionId, model, settings) => db.run(
    `INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`,
    [scope, identity(connectionId, model), JSON.stringify(settings)]);

  function build(connectionId, scopeId, model, profile, at, route) {
    for (const id of [connectionId, scopeId]) textId(id, LABEL);
    if (openrouter) {
      fields(route, ["endpoint", "noByok", "noPrivateRouting", "revision"]);
      requireValue(exactOpenRouterModel(model) && exactOpenRouterEndpoint(route.endpoint) && route.noByok === true &&
        route.noPrivateRouting === true && typeof route.revision === "string" && LABEL.test(route.revision), "openrouter_route_unapproved");
    } else if (gemini) {
      fields(route, ["projectNumber", "projectRevision", "revision", "conversation", "toolCalling", "thinkingLevels"]);
      requireValue(isGeminiModel(model) && /^[1-9]\d{0,19}$/.test(route.projectNumber ?? "") &&
        typeof route.projectNumber === "string" && typeof route.projectRevision === "string" && LABEL.test(route.projectRevision) &&
        typeof route.revision === "string" && LABEL.test(route.revision) &&
        (route.conversation === undefined || route.conversation === true) &&
        (route.toolCalling === undefined || (route.conversation === true && typeof route.toolCalling === "boolean")) &&
        (route.thinkingLevels === undefined || (route.conversation === true && Array.isArray(route.thinkingLevels) &&
          route.thinkingLevels.length > 0 && route.thinkingLevels.length <= 4 &&
          new Set(route.thinkingLevels).size === route.thinkingLevels.length &&
          route.thinkingLevels.every(level => ["minimal", "low", "medium", "high"].includes(level)))), "gemini_route_unapproved");
    } else if (anthropic) {
      fields(route, ["organizationId", "workspaceId", "revision"]);
      requireValue(["claude-sonnet-5-6", ANTHROPIC_COUNTED_MODEL].includes(model) && isAnthropicOrganization(route.organizationId) &&
        isAnthropicWorkspace(route.workspaceId) && typeof route.revision === "string" && LABEL.test(route.revision),
      "anthropic_route_unapproved");
    } else textId(model, LABEL);
    fields(profile, ["inputPaddingPercent", "maxBodyBytes", "maxCompletionTokens",
      ...(live && !explicitRoute ? ["conversation", "reasoningEffort", "serviceTier", "tools"] : [])]);
    const estimateProfile = { ...profile, model };
    requireValue(isOpenAiGuardProfile(openrouter ? { ...estimateProfile, model: "text-model" } : estimateProfile,
      openrouter ? { maxOutputTokens: AGENT_OUTPUT_TOKENS, maxBodyBytes: AGENT_BODY_BYTES }
        : gemini && route.conversation === true ? { maxOutputTokens: 1024 } : undefined), "invalid_budget_estimator");
    const apiKey = credential(connectionId);
    const policy = decodePolicy(scopeId);
    const tariff = readTariff(scopeId, model);
    requireValue(apiKey && compatibleCredential(connectionId, apiKey, at), "budget_simulation_credential_unavailable");
    requireValue(policy && tariff, "budget_simulation_policy_or_tariff_unavailable");
    requireValue(scopeIsCompatible(scopeId), "budget_execution_scope_conflict");
    requireValue(!policy.zeroAdditionalChargesRequired, "zero_additional_charges_required");
    return { revision: randomUUID(), scopeId, profile: estimateProfile, policyRevision: policy.revision,
      ...(explicitRoute ? { route } : {}),
      tariffRevision: JSON.parse(tariff.tariff).revision, credentialMac: live ? null : mac(apiKey).toString("hex"),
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
    fields(input, ["connectionId", "scopeId", "model", "profile", "enabled", "riskAccepted", "acceptanceVersion", ...(explicitRoute ? ["route"] : [])]);
    const { connectionId, scopeId, model, profile } = input;
    requireValue(input.enabled === true && input.riskAccepted === true &&
      input.acceptanceVersion === riskVersion, acceptanceRequired);
    return writeReservation(db, () => {
      assignmentForScope(connectionId, model, scopeId);
      const at = timestamp(now());
      const settings = build(connectionId, scopeId, model, profile, at, input.route);
      const accepted = { ...settings, acceptanceVersion: riskVersion, acceptedAt: at };
      if (live) accepted.credentialMac = mac(credential(connectionId), connectionId, model, accepted).toString("hex");
      store(connectionId, model, accepted);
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
    return writeReservation(db, () => db.run("DELETE FROM kv WHERE scope=? AND key=?", [scope, identity(connectionId, model)]));
  }

  function resolve(connectionId, model, at, expectedKey) {
    const settings = decode(bindingRow(connectionId, model));
    if (!settings || settings.acceptanceVersion !== riskVersion ||
        !Number.isSafeInteger(settings.acceptedAt) || settings.acceptedAt < 0 || settings.acceptedAt > at) {
      return { reason: live ? acceptanceRequired : "budget_manager_acceptance_required" };
    }
    return currentBinding(connectionId, model, at, settings, expectedKey);
  }

  function currentBinding(connectionId, model, at, settings, expectedKey) {
    const apiKey = credential(connectionId);
    const stored = Buffer.from(settings.credentialMac ?? "", "hex");
    if (!apiKey || (expectedKey !== undefined && expectedKey !== apiKey) || stored.length !== 32 ||
        !timingSafeEqual(mac(apiKey, connectionId, model, settings), stored) || !compatibleCredential(connectionId, apiKey, at)) {
      return { reason: "budget_manager_credential_changed" };
    }
    if (!scopeIsCompatible(settings.scopeId)) return { reason: "budget_execution_scope_conflict" };
    const active = readPolicy(settings.scopeId);
    const policy = active && JSON.parse(active.configuration);
    if (!policy || policy.zeroAdditionalChargesRequired) return { reason: "zero_additional_charges_required" };
    if (active.savedAt > at || policy.revision !== settings.policyRevision) return { reason: "budget_manager_policy_changed" };
    const price = readTariff(settings.scopeId, model);
    const tariff = price && JSON.parse(price.tariff);
    if (!tariff || price.savedAt > at || tariff.revision !== settings.tariffRevision) return { reason: "budget_manager_tariff_changed" };
    return { revision: settings.revision, scopeId: settings.scopeId, profile: settings.profile, tariff, timeZone: policy.timeZone, ...(explicitRoute ? { route: settings.route } : {}) };
  }

  function status(connectionId, model, settings, at) {
    const current = currentBinding(connectionId, model, at, settings);
    return { credential: current.reason === "budget_manager_credential_changed" ? "changed" : "configured",
      reason: current.reason ?? null,
      accepted: !current.reason && settings.acceptanceVersion === BUDGET_RISK_VERSION && settings.acceptedAt <= at,
      acceptedAt: settings.acceptanceVersion === BUDGET_RISK_VERSION ? settings.acceptedAt : null };
  }

  function revoke(connectionId, model) {
    return writeReservation(db, () => {
      const saved = decode(bindingRow(connectionId, model));
      requireValue(saved, "budget_execution_binding_unavailable");
      store(connectionId, model, { ...saved, revision: randomUUID(), acceptanceVersion: null, acceptedAt: null });
    });
  }

  return live ? { enable, resolve, revoke } : { enable, disable, resolve, configure, updateConsent, status };
}
