import { createHash } from "node:crypto";
import { writeReservation } from "../db/repos/reservationTransaction.js";

// API credits of one OpenAI organization, spent through the Budget Manager.
// The balance, expiry and renewal are never inferred: the owner copies them from
// the provider for one grant, and each later grant needs a new authorization.
const DAY = 86_400_000;
// A submission lasts at most 90 s. It must settle in the UTC day and grant that admitted it.
const CLOSING_MARGIN = 120_000;
const MAX_APPROVAL = 31 * DAY;
const RESOURCES = "openAiCreditResources";
const AUTHORIZATIONS = "openAiCreditAuthorizations";
const HISTORY = "openAiCreditAuthorizationHistory";
export const OPENAI_ISSUANCE = "openai-project-service-account-issuance-v1";
const ID = /^[A-Za-z0-9_-]{1,120}$/;
const MODEL = /^[a-z0-9][a-z0-9_.:-]{0,100}$/i;
const AMOUNT = /^[1-9][0-9]{0,17}$/;
const time = value => Number.isSafeInteger(value) && value >= 0;
const read = (db, scope, key) => JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [scope, key])?.value ?? "null");
const write = (db, scope, key, value) => db.run(`INSERT INTO kv(scope,key,value) VALUES (?,?,?)
  ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`, [scope, key, JSON.stringify(value)]);

/** One explicit approval for one observed grant. */
export function validCreditAuthorization(value) {
  return Boolean(value) && typeof value.grantRef === "string" && ID.test(value.grantRef) &&
    time(value.grantStartsAt) && value.grantStartsAt <= value.acceptedAt &&
    ["monthly", "none", "unknown"].includes(value.declaredRenewal) &&
    (value.declaredExpiresAt === null || time(value.declaredExpiresAt) && value.validUntil <= value.declaredExpiresAt) &&
    ["promotional", "purchased", "unknown"].includes(value.kind) &&
    AMOUNT.test(value.observedBalanceNanoUsd ?? "") && AMOUNT.test(value.limitNanoUsd ?? "") &&
    typeof value.observedBalanceNanoUsd === "string" && typeof value.limitNanoUsd === "string" &&
    BigInt(value.limitNanoUsd) <= BigInt(value.observedBalanceNanoUsd) &&
    time(value.acceptedAt) && time(value.validUntil) && value.validUntil > value.acceptedAt && value.validUntil <= value.acceptedAt + MAX_APPROVAL &&
    value.source === "owner_declaration" && value.riskAccepted === true;
}

export function saveCreditIdentity(db, connectionId, identity) {
  const { method, organizationId, projectId, apiKeyId, serviceAccountId, model, checkedAt, credentialExpiresAt } = identity ?? {};
  if (method !== OPENAI_ISSUANCE || !time(checkedAt) ||
      (credentialExpiresAt !== null && (!time(credentialExpiresAt) || credentialExpiresAt <= checkedAt)) ||
      typeof model !== "string" || !MODEL.test(model) ||
      ![organizationId, projectId, apiKeyId, serviceAccountId].every(value => typeof value === "string" && ID.test(value))) {
    throw new Error("credit_identity_unverified");
  }
  const { apiKey } = JSON.parse(db.get("SELECT data FROM providerConnections WHERE id=?", [connectionId]).data);
  write(db, RESOURCES, connectionId, { method, organizationId, projectId, apiKeyId, serviceAccountId, model, checkedAt, credentialExpiresAt,
    credentialDigest: createHash("sha256").update(apiKey).digest("hex") });
}

export function assertCreditIdentity(db, connectionId, at) {
  const identity = read(db, RESOURCES, connectionId);
  const row = db.get("SELECT data FROM providerConnections WHERE id=?", [connectionId]);
  if (!row || identity?.method !== OPENAI_ISSUANCE || !time(identity.checkedAt) || identity.checkedAt > at ||
      (identity.credentialExpiresAt !== null && (!time(identity.credentialExpiresAt) || at >= identity.credentialExpiresAt)) ||
      identity.credentialDigest !== createHash("sha256").update(JSON.parse(row.data).apiKey ?? "").digest("hex")) {
    throw new Error("credit_identity_unverified");
  }
  return identity;
}

/** A new consent timestamp never resets the grant's measured usage. */
export function saveCreditAuthorization(db, { connectionId, scopeId, authorization, now = Date.now }) {
  return writeReservation(db, () => {
    const at = now();
    const identity = assertCreditIdentity(db, connectionId, at);
    if (!validCreditAuthorization(authorization) || authorization.acceptedAt > at || authorization.validUntil <= at ||
        !currentTerms(db, scopeId, identity, authorization)) {
      throw new Error("invalid_credit_authorization");
    }
    if (db.get("SELECT 1 FROM budgetCommitments WHERE scopeId=? AND state IN ('reserved','dispatch_possible') LIMIT 1", [scopeId])) {
      throw new Error("unresolved_submission");
    }
    const previous = read(db, AUTHORIZATIONS, connectionId);
    if (previous) {
      if (!validCreditAuthorization(previous) || authorization.acceptedAt <= previous.acceptedAt) {
        throw new Error("invalid_credit_authorization");
      }
      if (authorization.grantRef === previous.grantRef) {
        if (authorization.grantStartsAt !== previous.grantStartsAt || authorization.kind !== previous.kind ||
            authorization.declaredExpiresAt !== previous.declaredExpiresAt) {
          throw new Error("credit_grant_changed");
        }
      } else if (previous.declaredExpiresAt === null || authorization.grantStartsAt < previous.declaredExpiresAt ||
          db.get(`SELECT 1 FROM kv WHERE scope=? AND key LIKE ?
            AND json_extract(value,'$.grantRef')=? LIMIT 1`, [HISTORY, connectionId + "/%", authorization.grantRef])) {
        throw new Error("credit_grant_overlap");
      }
      write(db, HISTORY, `${connectionId}/${previous.acceptedAt}`, previous);
    }
    write(db, AUTHORIZATIONS, connectionId, authorization);
  });
}

function currentTerms(db, scopeId, identity, authorization) {
  const config = JSON.parse(db.get("SELECT configuration FROM budgetPolicies WHERE scopeId=? ORDER BY sequence DESC LIMIT 1",
    [scopeId])?.configuration ?? "null");
  const tariff = JSON.parse(db.get(`SELECT tariff FROM budgetTariffs WHERE scopeId=? AND provider='openai'
    AND model=? ORDER BY sequence DESC LIMIT 1`, [scopeId, identity.model])?.tariff ?? "null");
  if (!config || !tariff) return false;
  const rates = authorization.approvedRates;
  return config.revision === authorization.policyRevision && tariff.revision === authorization.tariffRevision &&
    config.currency === "USD" && config.mode === "fixed_daily" && config.timeZone === "UTC" &&
    config.zeroAdditionalChargesRequired === false && tariff.priceKind === "standard" &&
    config.dailyLimit === authorization.approvedDailyNanoUsd && config.monthlyLimit === authorization.approvedMonthlyNanoUsd &&
    BigInt(authorization.limitNanoUsd) <= BigInt(config.monthlyLimit) &&
    typeof rates?.input === "string" && typeof rates?.output === "string" &&
    [tariff.rates.input, tariff.rates.cachedInput, tariff.rates.cacheWrite].every(rate => rate === rates.input) &&
    [tariff.rates.output, tariff.rates.reasoning].every(rate => rate === rates.output);
}

/** Exposure for the full grant window, including reservations before the barrier. */
export function creditExposure(db, scopeId, authorization) {
  return db.all(`SELECT state,reserved,measured FROM budgetCommitments
    WHERE scopeId=? AND createdAt>=? AND state NOT IN ('released','provider_rejected')`, [scopeId, authorization.grantStartsAt])
    .reduce((total, row) => total + BigInt(row.state === "measured" ? row.measured : row.reserved), 0n);
}

/** Null when one more submission may proceed. Read before planning and again inside the dispatch transaction. */
export function creditRefusal(db, { connectionId, scopeId, at }) {
  const authorization = read(db, AUTHORIZATIONS, connectionId);
  if (!validCreditAuthorization(authorization) || authorization.acceptedAt > at) return "credit_authorization_required";
  let identity;
  try { identity = assertCreditIdentity(db, connectionId, at); }
  catch { return "credit_identity_unverified"; }
  if (!currentTerms(db, scopeId, identity, authorization)) return "credit_terms_changed";
  if (at >= authorization.validUntil - CLOSING_MARGIN) return "credit_authorization_expired";
  if (at % DAY >= DAY - CLOSING_MARGIN) return "credit_day_closing";
  // At the barrier the current reservation is already part of the exposure.
  return creditExposure(db, scopeId, authorization) > BigInt(authorization.limitNanoUsd) ? "credit_grant_limit_reached" : null;
}

export const readCreditAuthorization = (db, connectionId) => read(db, AUTHORIZATIONS, connectionId);
