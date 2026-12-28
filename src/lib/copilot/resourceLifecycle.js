import { createHash, randomUUID } from "node:crypto";
import { createCopilotBillingClient, githubAccountId, githubLogin, billingDecimal, billingMonth, copilotBillingToken } from "./billingClient.js";
import { createResourceLifecycle, lifecycleIssue } from "../quota/resourceLifecycle.js";
import { createQuotaSecretResolver } from "../quota/secrets.js";
import { readCopilotResourceEconomics } from "../cost/copilotResourceEconomics.js";
import { exactFields, validId } from "../routing/smartRouterPreferences.js";
import { writeImmediate } from "../db/repos/reservationTransaction.js";

export const COPILOT_BILLING_JOB = "github:copilot-billing";
const ACCOUNTS = "copilotBillingAccounts";
const accountLimit = 20;
const plans = {
  personal: ["free", "student", "pro", "pro_plus", "max"],
  organization: ["business", "enterprise"],
  enterprise: ["business", "enterprise"],
};
const reference = /^ref:(?!github_pat_|gh[pousr]_|sk-)[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,119}$/i;
const corporateId = value => typeof value === "string" && /^\d{1,20}$/.test(value);
const nullableAmount = value => value === null || billingDecimal(value) === value;
const terms = ["plan", "baseCredits", "flexCredits", "subscriptionUsd", "additionalSpend", "remainingCredits"];
const declarationKeys = ["accountId", "username", "billingScope", "billingEntityId", "credentialRef", "connectionIds", "legacyMonth", ...terms];

export function copilotBillingSecrets(env = process.env) {
  return createQuotaSecretResolver({
    directory: env.COPILOT_BILLING_SECRETS_DIR,
    allowedRefs: (env.COPILOT_BILLING_SECRET_REFS || "").split(",").map(value => value.trim()).filter(Boolean),
    validate: copilotBillingToken, requirePrivate: true,
  });
}

function keyFor({ accountId, billingScope, billingEntityId }) {
  return billingScope === "personal" ? "personal-" + accountId : billingScope + "-" + billingEntityId;
}

function validDeclaration(input, now) {
  if (!exactFields(input, declarationKeys) || !githubAccountId(input.accountId) || !githubLogin(input.username) ||
      !Object.hasOwn(plans, input.billingScope) || (input.plan !== null && !plans[input.billingScope].includes(input.plan)) ||
      ![input.baseCredits, input.flexCredits, input.subscriptionUsd].every(nullableAmount) ||
      (input.additionalSpend !== null && typeof input.additionalSpend !== "boolean") ||
      !Array.isArray(input.connectionIds) || input.connectionIds.length > 50 || !input.connectionIds.every(validId) ||
      new Set(input.connectionIds).size !== input.connectionIds.length ||
      (input.legacyMonth !== null && !billingMonth(input.legacyMonth))) return false;
  if (input.billingScope === "personal" ? input.billingEntityId !== null || typeof input.credentialRef !== "string" || !reference.test(input.credentialRef)
    : !corporateId(input.billingEntityId) || input.credentialRef !== null || input.legacyMonth !== null) return false;
  const balance = input.remainingCredits;
  return balance === null || (exactFields(balance, ["amount", "month", "validUntil"]) &&
    typeof balance.amount === "string" && nullableAmount(balance.amount) && billingMonth(balance.month) &&
    Number.isSafeInteger(balance.validUntil) && balance.validUntil > 0 && balance.validUntil <= now + 31 * 86_400_000);
}

const get = (db, id) => JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [ACCOUNTS, id])?.value ?? "null");
const all = db => db.all("SELECT key,value FROM kv WHERE scope=? ORDER BY key", [ACCOUNTS])
  .map(row => ({ id: row.key, ...JSON.parse(row.value) }));
function ratesChanged(before, after) {
  const index = rows => {
    const prices = new Map();
    for (const row of rows) {
      const key = JSON.stringify([row.model, row.sku]);
      if (!prices.has(key)) prices.set(key, new Set());
      prices.get(key).add(row.pricePerUnit);
    }
    return prices;
  };
  const old = index(before);
  for (const [key, prices] of index(after)) {
    const prior = old.get(key);
    if (prior && (prior.size !== prices.size || [...prices].some(price => !prior.has(price)))) return true;
  }
  return false;
}

export function createCopilotLifecycle(db, { proofKey, now = Date.now, resolveCredential = copilotBillingSecrets(),
  client = createCopilotBillingClient({ now }) } = {}) {
  const lifecycle = createResourceLifecycle(db, {
    provider: "github", namespace: "copilotBilling", proofKey, now,
    resolveTarget(id) {
      const account = get(db, id);
      if (account?.billingScope !== "personal") return null;
      return { ...account, identity: account.accountId };
    },
    async observe({ target, previous, manual, signal }) {
      const token = await resolveCredential(target.credentialRef);
      const reports = await client({ ...target, token, includeHistory: manual, signal });
      const changes = [];
      const declaredTerms = Object.fromEntries(terms.map(key => [key, target[key]]));
      for (const key of terms) {
        if (JSON.stringify(previous?.declaredTerms?.[key]) !== JSON.stringify(declaredTerms[key])) {
          changes.push({ kind: "declaration_changed", field: key, before: previous?.declaredTerms?.[key] ?? null, after: declaredTerms[key] });
        }
      }
      function observeReport(key, prior, current) {
        if (prior?.month !== current.month || (prior?.availability ?? prior?.state) !== current.state) {
          changes.push({ kind: "report_changed", report: key, month: current.month, before: prior?.availability ?? prior?.state ?? null, after: current.state });
        }
        if (current.state === "observed" && prior?.state === "observed" && current.month === prior.month &&
            ratesChanged(prior.rows, current.rows)) {
          changes.push({ kind: "report_rates_changed", report: key, month: current.month });
        }
        if (current.rows) {
          const digest = createHash("sha256").update(JSON.stringify(current.rows.map(row => JSON.stringify(row)).sort())).digest("hex");
          current.revision = digest;
          if (prior?.revision !== digest) changes.push({ kind: "usage_evidence_changed", report: key,
            month: current.month, source: current.source, observedAt: current.observedAt, validUntil: current.validUntil,
            rowCount: current.rows.length, revision: digest });
        }
        if (current.state === "unavailable" && prior?.month === current.month && ["observed", "empty"].includes(prior.state)) {
          return { ...prior, availability: "unavailable", ...(current.code && { code: current.code }) };
        }
        return current;
      }
      const previousReports = previous?.reports;
      for (const key of ["credits", "premiumRequests"]) {
        reports[key] = observeReport(key, previousReports?.[key], reports[key]);
        if (reports.history) {
          reports.history[key] = reports.history[key].map(current => observeReport(key,
            previousReports?.history?.[key]?.find(item => item.month === current.month), current));
        }
      }
      if (!reports.history && previousReports?.history) reports.history = previousReports.history;
      return { reports, declaredTerms, changes,
        partial: Boolean(manual && Object.values(reports.history ?? {}).some(rows => rows.some(row => row.code))) };
    },
  });

  function declare(input, expectedRevision) {
    const at = now();
    if (!validDeclaration(input, at) || (expectedRevision !== null && !validId(expectedRevision))) return null;
    return writeImmediate(db, () => {
      const id = keyFor(input), previous = get(db, id);
      if ((previous?.revision ?? null) !== expectedRevision) return false;
      const accounts = all(db);
      if ((!previous && accounts.length >= accountLimit) ||
          accounts.some(row => row.id !== id && row.connectionIds.some(connection => input.connectionIds.includes(connection))) ||
          input.connectionIds.some(connection => !db.get("SELECT 1 FROM providerConnections WHERE id=? AND provider='github'", [connection]))) return null;
      const stored = { ...input, username: input.username.toLowerCase(), revision: randomUUID(), declaredAt: at };
      db.run(`INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`,
        [ACCOUNTS, id, JSON.stringify(stored)]);
      return id;
    });
  }

  function status(id) {
    const account = get(db, id);
    if (!account) return null;
    const lifecycleStatus = lifecycle.status(id);
    const { previous, ...collector } = lifecycleStatus ?? {};
    const { credentialRef, ...declaration } = account;
    return { id, declaration, collector: lifecycleStatus ? collector : null,
      economics: readCopilotResourceEconomics(account, previous, now()), dispatch: "not_authorized" };
  }

  function list() {
    return all(db).map(({ id, username, billingScope, plan, connectionIds }) => ({ id, username, billingScope, plan, connectionIds }));
  }

  return { ...lifecycle, declare, list, status };
}
