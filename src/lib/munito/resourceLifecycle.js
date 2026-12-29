import { createHash, randomUUID } from "node:crypto";
import { createMunitoClient } from "./client.js";
import { readMunitoResourceEconomics } from "../cost/munitoResourceEconomics.js";
import { createResourceLifecycle, lifecycleCredential, lifecycleIssue } from "../quota/resourceLifecycle.js";
import { createQuotaSecretResolver } from "../quota/secrets.js";
import { writeImmediate } from "../db/repos/reservationTransaction.js";
import { exactFields, validId } from "../routing/smartRouterPreferences.js";

export const MUNITO_LIFECYCLE_JOB = "munito:resources";
const SCOPE = "munitoResources";
const DEFAULTS = { region: "global", adminRef: null, declaredTier: null, validUntil: null };
const reference = /^ref:(?!munitoai_)[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}$/i;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const validMunitoDeclaration = value => exactFields(value, Object.keys(DEFAULTS)) &&
  ["global", "eu"].includes(value.region) &&
  (value.adminRef === null || (typeof value.adminRef === "string" && reference.test(value.adminRef))) &&
  (value.declaredTier === null ? value.validUntil === null
    : ["free", "paid"].includes(value.declaredTier) && Number.isSafeInteger(value.validUntil) && value.validUntil > 0);

function adminResolver(env) {
  return createQuotaSecretResolver({
    directory: env.MUNITO_ADMIN_SECRETS_DIR, requirePrivate: true,
    validate: value => /^[A-Za-z0-9_-]{16,200}$/.test(value),
    allowedRefs: (env.MUNITO_ADMIN_SECRET_REFS ?? "").split(",").map(value => value.trim()).filter(Boolean),
  });
}

export function createMunitoLifecycle(db, { proofKey, now = Date.now, resolveAdmin = adminResolver(process.env),
  client = createMunitoClient({ now }) } = {}) {
  const declarationOf = id => JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SCOPE, id])?.value ?? "null") ??
    { ...DEFAULTS, revision: null };
  const connected = id => validId(id) &&
    Boolean(db.get("SELECT 1 FROM providerConnections WHERE id=? AND provider='munito' AND authType='apikey'", [id]));
  const lifecycle = createResourceLifecycle(db, {
    provider: "munito", namespace: "munitoResources", proofKey, now,
    resolveTarget(id) {
      const credential = lifecycleCredential(db, id, proofKey, "munito");
      if (!credential) return null;
      const declaration = declarationOf(id);
      // A rotated key or a new declaration fences earlier evidence.
      return { apiKey: credential.apiKey, declaration, identity: digest([credential.identity, declaration.revision]) };
    },
    async observe({ target, previous, signal }) {
      const { region, adminRef } = target.declaration;
      let adminKey = null;
      if (adminRef) {
        try { adminKey = await resolveAdmin(adminRef); } catch { throw lifecycleIssue("configuration"); }
      }
      const models = await client.models({ apiKey: target.apiKey, region, signal });
      const account = adminKey ? await client.account({ adminKey, signal }) : null;
      const changes = [];
      if (previous?.models) {
        for (const model of models) if (!previous.models.includes(model)) changes.push({ kind: "catalog_model_added", model });
        for (const model of previous.models) if (!models.includes(model)) changes.push({ kind: "catalog_model_unlisted", model });
      }
      if (previous?.account && account && previous.account.organization.usageTier !== account.organization.usageTier) {
        changes.push({ kind: "usage_tier_changed", usageTier: account.organization.usageTier });
      }
      return { models, account, observedAt: now(), changes };
    },
  });

  function declare(id, input, expectedRevision) {
    if (!connected(id) || !validMunitoDeclaration(input) || (expectedRevision !== null && !validId(expectedRevision))) return null;
    return writeImmediate(db, () => {
      if (declarationOf(id).revision !== expectedRevision) return false;
      db.run(`INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`,
        [SCOPE, id, JSON.stringify({ ...input, revision: randomUUID(), declaredAt: now() })]);
      return true;
    });
  }

  function status(id) {
    if (!connected(id)) return null;
    const { previous, ...collector } = lifecycle.status(id) ?? {};
    const declaration = declarationOf(id);
    const { adminRef, ...visible } = declaration;
    return { connectionId: id, declaration: { ...visible, adminConfigured: Boolean(adminRef) },
      collector: lifecycle.status(id) ? collector : null,
      economics: readMunitoResourceEconomics(declaration, previous, previous?.observedAt, now()) };
  }

  return { status, declare, configure: lifecycle.configure, collect: lifecycle.collect, due: lifecycle.due };
}
