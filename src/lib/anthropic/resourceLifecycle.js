import { createHash, randomUUID } from "node:crypto";
import { createAnthropicAnalyticsClient, isAnthropicAdminKey, isAnthropicDeveloperCredential,
  isAnthropicOrganization, isAnthropicWorkspace } from "./analyticsClient.js";
import { createResourceLifecycle, lifecycleIssue } from "../quota/resourceLifecycle.js";
import { createQuotaSecretResolver } from "../quota/secrets.js";
import { exactFields, validId } from "../routing/smartRouterPreferences.js";
import { writeImmediate } from "../db/repos/reservationTransaction.js";
import { readAnthropicResourceEconomics } from "../cost/anthropicResourceEconomics.js";

export const ANTHROPIC_ANALYTICS_JOB = "anthropic:analytics";
const SCOPE = "anthropicResources";
const reference = /^ref:(?!sk-|gh[pousr]_|github_pat_)[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,119}$/i;
const plan = /^(free|pro|max|ultra|team|enterprise)$/;
const accountId = /^(?!sk-|gh[pousr]_|github_pat_)[a-z0-9][a-z0-9-]{0,47}$/;
const amount = value => value === null || (typeof value === "string" && /^(?:0|[1-9]\d{0,26})$/.test(value));
const time = value => Number.isSafeInteger(value) && value > 0;
const boolean = value => value === null || typeof value === "boolean";
const shortList = (values, check, max) => Array.isArray(values) && values.length <= max &&
  values.every(check) && new Set(values).size === values.length;
const keysWithin = (object, allowed) => object && typeof object === "object" && !Array.isArray(object) &&
  Object.keys(object).every(key => allowed.includes(key));
const get = (db, id) => JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SCOPE, id])?.value ?? "null");
const all = db => db.all("SELECT key,value FROM kv WHERE scope=? ORDER BY key", [SCOPE])
  .map(row => ({ id: row.key, ...JSON.parse(row.value) }));
const digest = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const isAnthropicResourceId = value => typeof value === "string" &&
  (value.startsWith("console-") ? isAnthropicOrganization(value.slice(8))
    : /^(personal|organization)-[a-z0-9][a-z0-9-]{0,47}$/.test(value));

function secretResolver(env, prefix, validate) {
  return createQuotaSecretResolver({
    directory: env[prefix + "_SECRETS_DIR"], requirePrivate: true, validate,
    allowedRefs: (env[prefix + "_SECRET_REFS"] ?? "").split(",").map(value => value.trim()).filter(Boolean),
  });
}

function validCredits(credits) {
  return keysWithin(credits, ["included", "purchased", "promotional", "other"]) &&
    Object.values(credits).every(item => exactFields(item, ["grantedNanoUsd", "remainingNanoUsd", "expiresAt", "renewsAt", "validUntil"]) &&
      amount(item.grantedNanoUsd) && amount(item.remainingNanoUsd) && time(item.validUntil) &&
      (item.expiresAt === null || time(item.expiresAt)) && (item.renewsAt === null || time(item.renewsAt)));
}

function validTerms(kind, terms) {
  if (kind === "console") return keysWithin(terms, ["billingMode", "autoReload", "credits"]) &&
    (terms.billingMode == null || ["prepaid", "invoiced"].includes(terms.billingMode)) &&
    (terms.autoReload === undefined || boolean(terms.autoReload)) && (terms.credits === undefined || validCredits(terms.credits));
  return keysWithin(terms, ["plan", "extraUsage", "autoReload", "usageCredits", "linkedOrganizationId", "windows"]) &&
    (terms.plan == null || (typeof terms.plan === "string" && plan.test(terms.plan))) &&
    (terms.extraUsage === undefined || boolean(terms.extraUsage)) &&
    (terms.autoReload === undefined || boolean(terms.autoReload)) &&
    (terms.usageCredits === undefined || validCredits(terms.usageCredits)) &&
    (terms.linkedOrganizationId == null || isAnthropicOrganization(terms.linkedOrganizationId)) &&
    (terms.windows === undefined || (Array.isArray(terms.windows) && terms.windows.length <= 8 && terms.windows.every(window =>
      exactFields(window, ["product", "period", "renewsAt", "remaining", "limit", "unit", "validUntil"]) &&
      ["claude", "claude_code", "agent_sdk_subscription"].includes(window.product) &&
      ["rolling_5h", "weekly", "other"].includes(window.period) &&
      ["percent", "requests", "tokens"].includes(window.unit) && time(window.renewsAt) && time(window.validUntil) &&
      amount(window.remaining) && amount(window.limit))));
}

function declarationId(value) {
  if (!shortList(value?.connectionIds, validId, 50) || !validTerms(value.kind, value.terms)) return null;
  const common = ["kind", "connectionIds", "terms"];
  if (value.kind === "console" &&
      exactFields(value, [...common, "organizationId", "workspaceIds", "adminRef", "catalogRef"]) &&
      isAnthropicOrganization(value.organizationId) && shortList(value.workspaceIds, isAnthropicWorkspace, 12) &&
      typeof value.adminRef === "string" && reference.test(value.adminRef) &&
      (value.catalogRef === null || (typeof value.catalogRef === "string" && reference.test(value.catalogRef) && value.catalogRef !== value.adminRef))) {
    return "console-" + value.organizationId;
  }
  if (value.kind === "subscription" && exactFields(value, [...common, "accountId", "subscriptionScope"]) &&
      typeof value.accountId === "string" && accountId.test(value.accountId) &&
      ["personal", "organization"].includes(value.subscriptionScope) &&
      (value.terms.plan == null || (value.subscriptionScope === "personal"
        ? ["free", "pro", "max", "ultra"] : ["team", "enterprise"]).includes(value.terms.plan))) {
    return value.subscriptionScope + "-" + value.accountId;
  }
  return null;
}

export function createAnthropicLifecycle(db, { proofKey, now = Date.now,
  resolveAdmin = secretResolver(process.env, "ANTHROPIC_ADMIN", isAnthropicAdminKey),
  resolveCatalog = secretResolver(process.env, "ANTHROPIC_CATALOG", isAnthropicDeveloperCredential),
  client = createAnthropicAnalyticsClient({ now }) } = {}) {
  const lifecycle = createResourceLifecycle(db, {
    provider: "anthropic", namespace: "anthropicAnalytics", proofKey, now,
    resolveTarget(id) {
      const target = get(db, id);
      if (target?.kind !== "console") return null;
      // Reprovision with a new secret reference on rotation, including an optional catalog key.
      return { ...target, identity: digest([target.organizationId, target.adminRef, target.catalogRef, target.workspaceIds]) };
    },
    async observe({ target, previous, signal }) {
      let adminKey, catalogKey;
      try {
        adminKey = await resolveAdmin(target.adminRef);
        catalogKey = target.catalogRef ? await resolveCatalog(target.catalogRef) : null;
      } catch { throw lifecycleIssue("configuration"); }
      const snapshot = await client({ organizationId: target.organizationId, workspaceIds: target.workspaceIds, adminKey, catalogKey, signal });
      if ([snapshot.usage, snapshot.cost].some(report => report.state === "unavailable") &&
          (previous?.usage?.refreshedAt != null || previous?.cost?.refreshedAt != null)) throw lifecycleIssue("partial_response");
      const stable = rows => rows?.map(row => JSON.stringify(row)).sort() ?? null;
      const fingerprints = {
        usage: digest([snapshot.usage.window, snapshot.usage.state, stable(snapshot.usage.rows)]),
        cost: digest([snapshot.cost.window, snapshot.cost.state, stable(snapshot.cost.rows)]),
        limits: digest(snapshot.limits.map(item => [item.workspaceId, stable(item.rows)])),
        catalog: digest(stable(snapshot.catalog?.rows)),
      };
      const changes = Object.entries(fingerprints).filter(([field, value]) => previous?.fingerprints?.[field] !== value)
        .map(([field, revision]) => ({ kind: "evidence_changed", field, revision }));
      if (snapshot.catalog && previous?.catalog) {
        const old = new Map(previous.catalog.rows.map(model => [model.id, model]));
        const current = new Set();
        for (const model of snapshot.catalog.rows) {
          current.add(model.id);
          const prior = old.get(model.id);
          if (!prior) changes.push({ kind: "catalog_model_added", model: model.id });
          else if (model.lifecycle !== prior.lifecycle || model.retiresAt !== prior.retiresAt) {
            changes.push({ kind: "catalog_lifecycle_changed", model: model.id, lifecycle: model.lifecycle, retiresAt: model.retiresAt });
          }
        }
        for (const id of old.keys()) if (!current.has(id)) changes.push({ kind: "catalog_model_unlisted", model: id });
      }
      return { ...snapshot, fingerprints, changes };
    },
  });

  function declare(input, expectedRevision) {
    const id = declarationId(input);
    if (!id || (expectedRevision !== null && !validId(expectedRevision))) return null;
    return writeImmediate(db, () => {
      const previous = get(db, id);
      if ((previous?.revision ?? null) !== expectedRevision) return false;
      const resources = all(db);
      if ((!previous && resources.length >= 20) || resources.some(row => row.id !== id &&
          row.connectionIds.some(connection => input.connectionIds.includes(connection))) ||
          input.connectionIds.some(connection => !db.get("SELECT 1 FROM providerConnections WHERE id=? AND provider=? AND authType=?",
            [connection, input.kind === "console" ? "anthropic" : "claude", input.kind === "console" ? "apikey" : "oauth"]))) return null;
      const declaration = { ...input, revision: randomUUID(), declaredAt: now(),
        ...(input.kind === "console" ? { workspaceIds: [...input.workspaceIds].sort() } : {}) };
      db.run(`INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`,
        [SCOPE, id, JSON.stringify(declaration)]);
      return id;
    });
  }

  function status(id) {
    const resource = get(db, id);
    if (!resource) return null;
    const { previous, ...collector } = lifecycle.status(id) ?? {};
    const { adminRef, catalogRef, ...declaration } = resource;
    return { id, declaration, collector: resource.kind === "console" ? collector : null,
      economics: readAnthropicResourceEconomics(resource, previous, now()) };
  }

  return { status, declare, list: () => all(db).map(({ id, kind, revision }) => ({ id, kind, revision })),
    configure: lifecycle.configure, collect: lifecycle.collect, due: lifecycle.due };
}
