import { externalGatewayCredentials } from "../../routing/protectedGatewayStore.js";
import { parseJson } from "../helpers/jsonCol.js";
import { BUDGET_EXECUTION_BINDINGS_SCOPE } from "../../budget/budgetExecutionConstants.js";

const credentialFields = (data) => [data?.apiKey, data?.accessToken]
  .filter(value => typeof value === "string" && value.trim()).map(value => value.trim());

export class QuotaCredentialConflict extends Error {
  constructor(identity = "private_comparison") {
    super("A credencial está em conflito com uma conexão protegida. Resolva o conflito explicitamente antes de prosseguir.");
    this.code = "QUOTA_CREDENTIAL_CONFLICT";
    this.identity = identity;
  }
}

const hasSettings = db => Boolean(db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kv'"));

function protectedConnections(db) {
  const quota = "SELECT c.id,c.data FROM quotaEnforcementConnections p JOIN providerConnections c ON c.id=p.connectionId";
  if (!hasSettings(db)) return db.all(quota);
  return db.all(`${quota} UNION SELECT c.id,c.data FROM kv b
    JOIN providerConnections c ON c.id=substr(b.key,1,instr(b.key,'/')-1) WHERE b.scope=?`, [BUDGET_EXECUTION_BINDINGS_SCOPE]);
}

function administrativeConflicts(db, id, at) {
  // A matching configured binding is enough to quarantine a potential conflict.
  // It never upgrades a credential to a confirmed binding for authorization.
  return db.all(`SELECT other.connectionId AS id, own.organizationId,
      own.validFrom, own.validTo, other.validFrom AS otherFrom, other.validTo AS otherTo
    FROM quotaConnectionBindings own JOIN quotaConnectionBindings other
      ON own.organizationId = other.organizationId AND own.apiKeyId = other.apiKeyId
      AND (own.validTo IS NULL OR other.validFrom < own.validTo)
      AND (other.validTo IS NULL OR own.validFrom < other.validTo)
    JOIN providerConnections c ON c.id = other.connectionId
    WHERE own.connectionId = ? AND other.connectionId <> own.connectionId
      AND (own.validTo IS NULL OR own.validTo > ?)
      AND (other.validTo IS NULL OR other.validTo > ?)`, [id, at, at]);
}

function hasConfirmedObservation(db, id, organizationId, from, to, at) {
  return db.get(`SELECT 1 FROM inferenceAttempts a JOIN inferenceAttemptEvents e ON e.attemptId = a.id
    WHERE a.connectionId = ? AND a.organizationId = ? AND a.dispatchAt >= ? AND a.dispatchAt < ?
      AND e.kind = 'dispatch' AND e.recordedAt <= ?
      AND json_extract(e.details, '$.binding.status') = 'confirmed'
      AND json_extract(e.details, '$.binding.validFrom') = ? LIMIT 1`,
  [id, organizationId, from, to ?? Number.MAX_SAFE_INTEGER, at, from]) != null;
}

// No secret, digest or identity of a conflicting row leaves this module.
export function assertQuotaCredentialAvailable(db, id, at = Date.now()) {
  const protectedRows = protectedConnections(db);
  if (!protectedRows.length) return;
  const protectedIds = new Set(protectedRows.map(row => row.id));
  const isProtected = protectedIds.has(id);
  const candidates = isProtected ? db.all("SELECT id, data FROM providerConnections") : protectedRows;
  const row = db.get("SELECT data FROM providerConnections WHERE id = ?", [id]);
  const values = new Set(credentialFields(parseJson(row?.data, {})));
  const bindingConflicts = administrativeConflicts(db, id, at).filter(other => isProtected || protectedIds.has(other.id));
  if (bindingConflicts.some(binding =>
    hasConfirmedObservation(db, id, binding.organizationId, binding.validFrom, binding.validTo, at) ||
    hasConfirmedObservation(db, binding.id, binding.organizationId, binding.otherFrom, binding.otherTo, at))) {
    throw new QuotaCredentialConflict("administrative_observation");
  }
  if (candidates.some(other => other.id !== id &&
      credentialFields(parseJson(other.data, {})).some(value => values.has(value)))) {
    throw new QuotaCredentialConflict();
  }
  if (bindingConflicts.length) throw new QuotaCredentialConflict("configured_binding");
}

export function assertProtectedCredentialUnchanged(db, id, before, after) {
  const quota = db.get("SELECT 1 FROM quotaEnforcementConnections WHERE connectionId=?", [id]);
  if (!quota && !(hasSettings(db) && db.get("SELECT 1 FROM kv WHERE scope=? AND substr(key,1,instr(key,'/')-1)=? LIMIT 1",
    [BUDGET_EXECUTION_BINDINGS_SCOPE, id]))) return;
  if (!after || before.provider !== after.provider || before.authType !== after.authType ||
      before.apiKey !== after.apiKey || before.accessToken !== after.accessToken) {
    throw new QuotaCredentialConflict();
  }
}

export function filterLegacyQuotaConnections(db, rows, protectedRows = protectedConnections(db)) {
  const external = externalGatewayCredentials(db);
  if (!protectedRows.length && !external?.size) return rows;
  const at = Date.now();
  const blockedIds = new Set(protectedRows.flatMap(row => [row.id, ...administrativeConflicts(db, row.id, at).map(other => other.id)]));
  const secrets = new Set([...(external ?? []), ...protectedRows.flatMap(row => credentialFields(parseJson(row.data, {})))]);
  return rows.filter(row => !blockedIds.has(row.id) &&
    !credentialFields(parseJson(row.data, {})).some(value => secrets.has(value)));
}

// Revalidate the selected row and the final wire headers. The transport
// invokes this synchronously after dispatcher preparation.
export function assertLegacyQuotaDispatch(db, id, headers) {
  return (db.readTransaction ?? db.transaction)(() => {
    const protectedRows = protectedConnections(db);
    const external = externalGatewayCredentials(db);
    if (!protectedRows.length && !external?.size) return;
    const current = db.get("SELECT id, data, isActive FROM providerConnections WHERE id = ?", [id]);
    if (!current?.isActive || !filterLegacyQuotaConnections(db, [current], protectedRows).length) {
      throw new QuotaCredentialConflict();
    }
    const outbound = new Headers(headers);
    const headerValues = name => (outbound.get(name) ?? "").split(",").map(value => value.trim());
    const bearers = headerValues("authorization").map(value => value.match(/^Bearer[ \t]+(.+)$/i)?.[1]);
    const submitted = new Set([...bearers, ...headerValues("x-api-key"), ...headerValues("api-key")]);
    if ((external && [...submitted].some(value => external.has(value))) ||
        protectedRows.some(row => credentialFields(parseJson(row.data, {})).some(value => submitted.has(value)))) {
      throw new QuotaCredentialConflict();
    }
  });
}
