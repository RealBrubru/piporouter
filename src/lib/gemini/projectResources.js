import { createHmac, randomUUID } from "node:crypto";
import { decimalBudgetRate } from "../budget/budget.js";
import { writeImmediate } from "../db/repos/reservationTransaction.js";
import { GEMINI_DEPRECATIONS, GEMINI_PRICING, isGeminiModel } from "../modelCatalog/geminiCatalog.js";
import { geminiQuotaWindow, readGeminiProjectQuota } from "../quota/geminiProjectQuota.js";
import { lifecycleCredential } from "../quota/resourceLifecycle.js";
import { exactFields, validId } from "../routing/smartRouterPreferences.js";

const PROJECT = "geminiEconomicProjects";
const BINDING = "geminiEconomicBindings";
const BILLING = "https://ai.google.dev/gemini-api/docs/billing";
const LIMITS = "https://ai.google.dev/gemini-api/docs/rate-limits";
const AI_STUDIO = "https://aistudio.google.com/rate-limit";
const count = value => Number.isSafeInteger(value) && value >= 0;
const date = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const validRevision = value => value === null || validId(value);
const validProject = value => typeof value === "string" && /^[1-9]\d{0,19}$/.test(value);
const only = (object, keys) => object && typeof object === "object" && !Array.isArray(object) &&
  Object.keys(object).every(key => keys.includes(key));
const get = (db, scope, key) => JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [scope, key])?.value ?? "null");
const set = (db, scope, key, data) => db.run(`INSERT INTO kv(scope,key,value) VALUES (?,?,?)
  ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`, [scope, key, JSON.stringify(data)]);

function validLimits(input) {
  return input === null || only(input, ["rpm", "tpm", "rpd", "tpd"]) && Object.values(input).every(count);
}

function validTariff(tariff) {
  return tariff === null || exactFields(tariff, ["input", "output", "cachedInput", "maxInputTokens"]) &&
    count(tariff.maxInputTokens) && tariff.maxInputTokens > 0 &&
    decimalBudgetRate(tariff.input) !== null && decimalBudgetRate(tariff.output) !== null &&
    (tariff.cachedInput === null || decimalBudgetRate(tariff.cachedInput) !== null);
}

function validModel(row, at) {
  return exactFields(row, ["model", "freeTier", "nominalLimits", "projectLimits", "tariff", "earliestShutdown", "providerDaily"]) &&
    isGeminiModel(row.model) && [null, true, false].includes(row.freeTier) &&
    validLimits(row.nominalLimits) && validLimits(row.projectLimits) && validTariff(row.tariff) &&
    (row.earliestShutdown === null || date(row.earliestShutdown)) &&
    (row.providerDaily === null || exactFields(row.providerDaily, ["day", "rpd", "observedAt"]) &&
      date(row.providerDaily.day) && count(row.providerDaily.rpd) && count(row.providerDaily.observedAt) &&
      row.providerDaily.observedAt <= at && geminiQuotaWindow(row.providerDaily.observedAt)?.day === row.providerDaily.day);
}

export function createGeminiProjectResources(db, { proofKey, now = Date.now } = {}) {
  const credential = id => lifecycleCredential(db, id, proofKey, "gemini");
  function verifiedBinding(id) {
    const row = get(db, BINDING, id);
    return row && credential(id)?.identity === row.identity ? row : null;
  }

  function bind(connectionId, projectNumber, expectedRevision) {
    if (!validId(connectionId) || !validProject(projectNumber) || !validRevision(expectedRevision)) return null;
    return writeImmediate(db, () => {
      const target = credential(connectionId);
      if (!target) return null;
      const old = get(db, BINDING, connectionId);
      if ((old?.revision ?? null) !== expectedRevision) return false;
      const fingerprint = createHmac("sha256", proofKey).update(JSON.stringify(["gemini-project-binding", target.apiKey])).digest("hex");
      const rows = db.all("SELECT key,value FROM kv WHERE scope=? AND json_extract(value,'$.fingerprint')=?", [BINDING, fingerprint]);
      if (rows.some(({ key, value }) => key !== connectionId && JSON.parse(value).projectNumber !== projectNumber)) return null;
      const revision = randomUUID();
      const from = old?.projectNumber === projectNumber && old?.identity === target.identity ? old.from : now();
      set(db, BINDING, connectionId, { identity: target.identity, fingerprint, projectNumber, revision, from });
      return { revision };
    });
  }

  function declare(connectionId, input) {
    const at = now();
    if (!exactFields(input, ["expectedRevision", "tier", "billingMode", "validUntil", "models"]) ||
        !validRevision(input.expectedRevision) || !["free", "paid", "unknown"].includes(input.tier) ||
        !["none", "prepay", "postpay", "unknown"].includes(input.billingMode) ||
        (input.billingMode === "none" && input.tier === "paid") ||
        (input.tier === "free" && ["prepay", "postpay"].includes(input.billingMode)) ||
        !count(input.validUntil) || input.validUntil <= at || input.validUntil - at > 30 * 86_400_000 ||
        !Array.isArray(input.models) || input.models.length > 24 || !input.models.every(row => validModel(row, at)) ||
        new Set(input.models.map(row => row.model)).size !== input.models.length) return null;
    return writeImmediate(db, () => {
      const binding = verifiedBinding(connectionId);
      if (!binding) return null;
      const old = get(db, PROJECT, binding.projectNumber);
      if ((old?.revision ?? null) !== input.expectedRevision) return false;
      const revision = randomUUID();
      const { expectedRevision: _, ...evidence } = input;
      const changes = [];
      if (old?.tier !== input.tier) changes.push({ kind: "project_tier_declared", tier: input.tier });
      if (old?.billingMode !== input.billingMode) changes.push({ kind: "billing_mode_declared", billingMode: input.billingMode });
      const previous = new Map(old?.models.map(row => [row.model, row]));
      for (const model of input.models) {
        const prior = previous.get(model.model);
        if (JSON.stringify(prior?.tariff) !== JSON.stringify(model.tariff)) changes.push({ kind: "reference_tariff_declared", model: model.model });
        if (prior?.earliestShutdown !== model.earliestShutdown) changes.push({ kind: "lifecycle_declared", model: model.model });
      }
      const history = [{ revision, declaredAt: at, changes }, ...(old?.history ?? [])].slice(0, 20);
      set(db, PROJECT, binding.projectNumber, { ...evidence, revision, declaredAt: at, history });
      return { revision };
    });
  }

  function status(connectionId, model) {
    if (!credential(connectionId) || (model !== undefined && !isGeminiModel(model))) return null;
    const raw = get(db, BINDING, connectionId);
    const binding = verifiedBinding(connectionId);
    const { revision = null } = raw ?? {};
    if (!binding) return { binding: { revision, state: raw ? "credential_changed" : "unknown" }, project: null };
    const project = get(db, PROJECT, binding.projectNumber);
    const at = now();
    const current = project && at >= project.declaredAt && at < project.validUntil;
    const members = db.all("SELECT key FROM kv WHERE scope=? AND json_extract(value,'$.projectNumber')=?", [BINDING, binding.projectNumber])
      .flatMap(({ key }) => {
        const row = verifiedBinding(key);
        return row ? [{ id: key, from: new Date(row.from).toISOString() }] : [];
      });
    const declaration = project?.models.find(row => row.model === model);
    const earliestShutdown = declaration?.earliestShutdown ?? null;
    const lifecycle = !earliestShutdown ? "unknown" : !current ? "expired"
      : geminiQuotaWindow(at).day >= earliestShutdown ? "earliest_shutdown_date_reached" : "shutdown_announced";
    const reference = declaration?.tariff && { ...declaration.tariff, currency: "USD", unit: "per_million_tokens",
      revision: project.revision, tier: project.tier, source: GEMINI_PRICING, quality: "administrator_transcribed",
      status: current ? "declared" : "expired", validUntil: project.validUntil };
    return {
      binding: { revision, state: "declared", projectNumber: binding.projectNumber, connectionCount: members.length },
      project: project && { ...project, status: current ? "declared" : "expired", source: BILLING },
      ...(model && { quotas: readGeminiProjectQuota(db, { project, model, members, at }),
        resourceEconomics: { tier: current ? project.tier : "unknown", billingMode: current ? project.billingMode : "unknown",
          freeTierPublished: current ? declaration?.freeTier ?? null : null, reference, earliestShutdown, lifecycle,
          lifecycleSource: declaration?.earliestShutdown ? GEMINI_DEPRECATIONS : null, limitsSource: LIMITS,
          effectiveLimitsSource: AI_STUDIO, reportedCharge: null, additionalChargeExclusion: "unproven",
          monetaryAuthorization: "not_authorized", priceEvidenceUsableForReservation: false } }),
    };
  }
  return { bind, declare, status };
}
