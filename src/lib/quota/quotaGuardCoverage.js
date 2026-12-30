import { createHash } from "node:crypto";
import { readOpenAiBudgetIssuance } from "./openAiGuardBinding.js";
import { reviewedSql } from "./retainedExposure.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const GUARD_NATIVE_EPOCH = "quota-guard-native-v1";
export const GUARD_NATIVE_LIVE_EPOCH = "quota-guard-native-live-v1";
export const GUARD_ADMISSION_KIND = "exclusive-openai-json-admission-v1";

function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

/** A narrow inventory for a deployment with one enforced OpenAI population. */
export function readGuardCoverageInventory(db, organizationId, at, connectionIds, budget = null) {
  let rows = db.all(`SELECT c.id, c.provider, c.authType, c.updatedAt, p.mode,
      b.organizationId, b.apiKeyId, b.projectId, b.validFrom, b.validTo
    FROM providerConnections c
    LEFT JOIN quotaEnforcementConnections p ON p.connectionId=c.id
    LEFT JOIN quotaConnectionBindings b ON b.connectionId=c.id AND b.validFrom<=?
      AND (b.validTo IS NULL OR b.validTo>?)
    WHERE c.isActive=1 AND (c.provider='openai' OR c.provider GLOB 'openai-compatible-*')
    ORDER BY c.id`, [at, at]);

  let budgetIdentities;
  if (budget) {
    const members = new Set(budget.connectionIds);
    const permitted = rows.filter(row => members.has(row.id));
    if (permitted.length !== members.size) return null;
    budgetIdentities = permitted.map(row => [row.id, readOpenAiBudgetIssuance(db, { connectionId: row.id, model: budget.model, at })]);
    if (budgetIdentities.some(([, identity]) => !identity)) return null;
    rows = rows.filter(row => !members.has(row.id));
    const organizations = rows.map(row => db.get("SELECT externalId FROM quotaOrganizations WHERE provider='openai' AND id=?", [row.organizationId])?.externalId);
    const all = [...organizations, ...budgetIdentities.map(([, identity]) => identity.externalId)];
    if (all.some(id => !id) || new Set(all).size !== all.length) return null;
  }
  if (!rows.length || rows.some(row => row.provider !== "openai" || row.authType !== "apikey" || row.mode !== "quota_guard")) return null;
  if (connectionIds) {
    const members = new Set(connectionIds);
    if (rows.length !== members.size || rows.some(row => !members.has(row.id) || !row.organizationId) ||
        new Set(rows.map(row => row.organizationId)).size !== rows.length) return null;
    const own = rows.filter(row => row.organizationId === organizationId);
    if (own.length !== 1) return null;
    // Seal membership for the sole owner and seal each account's revision separately.
    const fleet = rows.map(row => [row.id, row.organizationId]);
    return { rows: own, revision: createHash("sha256").update(JSON.stringify(budget ? [fleet, own, budgetIdentities] : [fleet, own])).digest("hex") };
  }
  if (rows.some(row => row.organizationId !== organizationId)) return null;
  return { rows, revision: createHash("sha256").update(JSON.stringify(rows)).digest("hex") };
}

export const PRIOR_USAGE_MAX_AGE = 30 * 60_000;

/**
 * Admission inside a running UTC day needs the organization's usage as the
 * provider last reported it for that same day. It is never assumed to be zero.
 */
export function validPriorUsage(prior, window, sealedAt) {
  const quantity = value => typeof value === "string" && /^(?:0|[1-9][0-9]{0,18})$/.test(value);
  return quantity(prior?.externalTokens) && quantity(prior?.credentialTokens) && quantity(prior?.previousTokens) &&
    Number.isSafeInteger(prior.observedAt) && prior.observedAt >= window.start && prior.observedAt <= sealedAt &&
    sealedAt < window.end && sealedAt - prior.observedAt <= PRIOR_USAGE_MAX_AGE;
}

/** Attribute the newest report to the configured organization and credential. */
export function reportedGuardUsage(db, config, inventory, at) {
  const day = 86_400_000;
  const start = Math.floor(at / day) * day;
  try {
    const { externalId, projectId, apiKeyId } = db.get(`SELECT o.externalId,b.projectId,b.apiKeyId
      FROM quotaConnectionBindings b JOIN quotaOrganizations o ON o.id=b.organizationId
      WHERE b.connectionId=? AND b.validTo IS NULL`, [config.connectionIds[0]]);
    const digest = value => createHash("sha256").update(value).digest("hex");
    const organization = digest(externalId), key = digest(JSON.stringify([projectId, apiKeyId]));
    const previousTokens = config.previousUsage?.windowStart === start ? config.previousUsage.tokens : "0";
    const candidates = inventory?.usage?.filter(item => item.organizationDigest === organization && item.windowStart === start)
      .sort((a, b) => b.observedAt - a.observedAt) ?? [];
    const [latest] = candidates;
    if (!latest || !Number.isSafeInteger(latest.observedAt)) return null;
    const reports = candidates.filter(item => item.observedAt === latest.observedAt).map(({ observedAt, counts }) => {
      if (!counts || typeof counts !== "object" || Array.isArray(counts) ||
          Object.entries(counts).some(([id, count]) => !/^[a-f0-9]{64}$/.test(id) ||
            typeof count !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/.test(count))) return null;
      const external = Object.entries(counts).reduce((total, [id, count]) => id === key ? total : total + BigInt(count), 0n);
      const usage = { externalTokens: String(external), credentialTokens: counts[key] ?? "0", previousTokens, observedAt,
        counts: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) };
      return validPriorUsage(usage, { start, end: start + day }, at) ? usage : null;
    });
    return reports[0] && reports.every(item => JSON.stringify(item) === JSON.stringify(reports[0])) ? reports[0] : null;
  } catch { return null; }
}

/** Reported usage of one day never decreases, even if a later report omits part of it. */
export function keepUsageFloor(previous, next) {
  const floor = { ...next };
  for (const field of ["externalTokens", "credentialTokens", "previousTokens"]) {
    if (previous && BigInt(previous[field]) > BigInt(floor[field])) floor[field] = previous[field];
  }
  return floor;
}

const SHARED_USAGE = "quotaGuardSharedUsage";
const sharedUsageKey = (organizationId, start) => JSON.stringify([organizationId, start]);

/** The latest reported usage of the whole organization today, or null when absent or older than 30 minutes. */
export function readSharedUsage(db, organizationId, window, at) {
  const saved = parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SHARED_USAGE, sharedUsageKey(organizationId, window.start)])?.value);
  return validPriorUsage(saved, window, at) ? saved : null;
}

/** "current", "new", or null for an out-of-order, conflicting or incomplete report. Read-only. */
export function checkSharedUsage(db, organizationId, start, usage) {
  const previous = parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SHARED_USAGE, sharedUsageKey(organizationId, start)])?.value);
  if (!previous) return "new";
  if (usage.observedAt < previous.observedAt) return null;
  for (const field of ["externalTokens", "credentialTokens", "previousTokens"]) {
    if (BigInt(usage[field]) < BigInt(previous[field])) return null;
  }
  for (const [id, count] of Object.entries(previous.counts ?? {})) {
    if (BigInt(usage.counts[id] ?? "0") < BigInt(count)) return null;
  }
  if (previous.observedAt < usage.observedAt) return "new";
  return JSON.stringify(previous) === JSON.stringify(usage) ? "current" : null;
}

/** Only the store's owner publishes. A refused report never advances freshness. */
export function recordSharedUsage(db, organizationId, start, usage) {
  const state = checkSharedUsage(db, organizationId, start, usage);
  if (state === "new") db.run("INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value",
    [SHARED_USAGE, sharedUsageKey(organizationId, start), JSON.stringify(usage)]);
  return state !== null;
}

export const guardCoverageKey = ({ organizationId, groupId, unit }, start) =>
  JSON.stringify([organizationId, groupId, unit, start]);

/**
 * Verify a trusted admission controller's persisted receipt. Creating a policy
 * or an Attempt Registry epoch cannot issue a receipt. No HTTP writer exists.
 */
export function readGuardProtectedCoverage(db, { scope, window, at, epochId, ownerId }) {
  const denied = reason => ({ complete: false, reason });
  if (!UUID.test(epochId ?? "") || !UUID.test(ownerId ?? "")) return denied("admission_owner_unverified");
  const receipt = parse(db.get("SELECT value FROM kv WHERE scope='quotaGuardAdmission' AND key=?",
    [guardCoverageKey(scope, window.start)])?.value);
  const sameDay = receipt?.priorUsage !== undefined;
  if (!receipt || receipt.kind !== GUARD_ADMISSION_KIND || !UUID.test(receipt.evidenceId ?? "") ||
      receipt.epochId !== epochId || receipt.ownerId !== ownerId ||
      receipt.policyRevision !== scope.policyRevision ||
      !Number.isSafeInteger(receipt.sealedAt) || receipt.sealedAt < 0 ||
      (sameDay ? !validPriorUsage(receipt.priorUsage, window, receipt.sealedAt) || !validPriorUsage(receipt.priorUsage, window, at) : receipt.sealedAt > window.start) || at < window.start || at >= window.end) return denied("admission_receipt_unavailable");
  const epoch = db.get("SELECT * FROM inferenceCoverageEpochs WHERE id=?", [epochId]);
  if (epoch?.instanceId !== ownerId ||
      ![GUARD_NATIVE_EPOCH, GUARD_NATIVE_LIVE_EPOCH].includes(epoch.instrumentationVersion) ||
      epoch.route !== "chat_completions" || epoch.operation !== "chat" || epoch.transport !== "http" ||
      epoch.barrierCertified !== 1 || epoch.openedAt > receipt.sealedAt || epoch.closedAt !== null ||
      epoch.gapAt !== null || epoch.ownerExitKnownAt !== null) return denied("admission_epoch_unavailable");
  const fleet = receipt.connectionIds;
  const budget = receipt.budget;
  if (budget !== undefined && (!Array.isArray(fleet) || !Array.isArray(budget?.connectionIds) ||
      !budget.connectionIds.length || budget.connectionIds.length + fleet.length > 8 ||
      typeof budget.model !== "string" || budget.connectionIds.some(id => !UUID.test(id) || fleet.includes(id)) ||
      new Set(budget.connectionIds).size !== budget.connectionIds.length)) return denied("admission_inventory_changed");
  if (fleet !== undefined && (!Array.isArray(fleet) || fleet.length < 1 || fleet.length > 8 ||
      fleet.some(id => !UUID.test(id)) || new Set(fleet).size !== fleet.length)) return denied("admission_inventory_changed");
  const inventory = readGuardCoverageInventory(db, scope.organizationId, at, fleet, budget);
  if (!inventory || inventory.revision !== receipt.inventoryRevision) return denied("admission_inventory_changed");

  if (guardAdmissionHasUnresolved(db, { scope, window, at, epochId, sameDay })) return denied("admission_submissions_unreconciled");
  return { complete: true, reason: null, evidenceId: receipt.evidenceId, priorUsage: receipt.priorUsage ?? null };
}

export function guardAdmissionHasUnresolved(db, { scope, window, at, epochId, sameDay = false }) {
  // Previous uncertain submissions survive renewal. A historical event can
  // exclude an attempt only when its terminal and usage evidence support this,
  // or when the owner approved keeping its reservation as exposure.
  return Boolean(db.get(`SELECT 1 FROM inferenceAttempts a
    LEFT JOIN quotaEnforcementDecisions d ON d.attemptId=a.id
    WHERE a.dispatchAt IS NOT NULL AND (a.organizationId=? OR a.connectionId IN
      (SELECT connectionId FROM quotaConnectionBindings WHERE organizationId=?))
    AND NOT (d.mode IS 'quota_guard' AND ${reviewedSql("a.id")})
    AND (
      (a.dispatchAt < ? AND (a.outcome IS NOT 'completed' OR NOT EXISTS (
        SELECT 1 FROM inferenceAttemptEvents e WHERE e.attemptId=a.id AND e.kind='finish' AND e.occurredAt < ?
      ) OR NOT EXISTS (
        SELECT 1 FROM inferenceAttemptEvents e WHERE e.attemptId=a.id AND e.kind='usage'
          AND json_extract(e.details,'$.quality')='measured' AND json_extract(e.details,'$.completeness')='complete'
          AND e.recordedAt <= ? AND e.version = (SELECT MAX(version) FROM inferenceAttemptEvents
            WHERE attemptId=a.id AND kind='usage')
      )))
      OR (a.dispatchAt >= ? AND ((a.epochId<>? AND NOT (? AND d.state IS 'measured')) OR d.attemptId IS NULL OR d.mode<>'quota_guard'
        OR d.organizationId IS NOT ? OR d.windowStart IS NOT ? OR d.state NOT IN ('dispatch_possible','measured')))
    ) LIMIT 1`, [scope.organizationId, scope.organizationId, window.start, window.start, at,
    window.start, epochId, sameDay ? 1 : 0, scope.organizationId, window.start]));
}
