// OpenAI lanes of the Hermes gateway: the personal daily allowance and a second
// organization's API credits. Each store, ledger and admission is separate, and nothing
// here can stop or widen another lane.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DAY = 86_400_000;
const SUBMISSION_TIMEOUT_MS = 90_000;
// No dispatch in the last ten minutes of a UTC day, so an answer cannot cross midnight.
const DRAIN_MARGIN_MS = 600_000;
export const OPENAI_CLOSED = "openai_daily_admission_closed";
export const CREDITS_CLOSED = "openai_credits_admission_closed";
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

function recordAdmission(admissionFile, label) {
  let last;
  const record = state => {
    const text = JSON.stringify(state);
    if (text === last) return;
    last = text;
    try { writeFileSync(admissionFile, text, { mode: 0o600 }); } catch { /* Status only. */ }
    console.log(label + " admission: " + (state.reason ? "closed, " + state.reason
      : state.admission ? "window " + new Date(state.admission.start).toISOString().slice(0, 10) : "open"));
  };
  // Replaces what the previous process left, such as "stopped".
  record({ reason: "starting", admission: null });
  return record;
}

/** The same inventory rules as the gateway, for a status that never reports a refused lane as open. */
async function inventoryStatus(inventory, required, rows, at) {
  const { currentCredentialInventory, inventoryHasCredential } = await import("../src/lib/routing/protectedGatewayStore.js");
  const current = required ? currentCredentialInventory(inventory, required, at) : null;
  return { current: Boolean(current), problem: !current ? "conventional inventory unavailable"
    : inventoryHasCredential(current, rows) ? "conventional_credential_conflict" : null };
}
const bodyLimitProblem = async settings => (await import("../src/lib/routing/operationalGateway.js")).validBodyLimit(settings.bodyBytes)
  ? null : "lane_body_limit_invalid";

/** `readSettings` lets an approved change take effect when the lane opens again. */
export async function createOpenAiLane({ root, inventoryFile, admissionFile, settings: initial, readSettings = () => initial }) {
  const { createRetryingLane } = await import("../src/lib/routing/operationalGateway.js");
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createProtectedGateway } = await import("../src/lib/routing/protectedGateway.js");
  const lane = createRetryingLane({
    closedCode: OPENAI_CLOSED,
    onChange: recordAdmission(admissionFile, "OpenAI"),
    async open() {
      const settings = readSettings();
      const db = await openQuotaPilotWriter(protectedGatewayFile(root), { manageSignals: false });
      try {
        const fleet = JSON.parse(db.get("SELECT value FROM kv WHERE scope='quotaGuardPilot' AND key='routerFleet'")?.value ?? "null");
        const policy = JSON.parse(db.get("SELECT settings FROM quotaGuardPolicies LIMIT 1")?.settings ?? "null");
        if (settings.model !== initial.model || fleet?.connectionIds.length !== 1 || "openai/" + fleet.profile.model !== settings.model || !fleet.credentialInventory ||
            fleet.profile.maxCompletionTokens !== settings.maxCompletionTokens || policy?.localCap !== String(settings.localCap)) {
          throw new Error("settings_do_not_match_provisioning");
        }
        const gateway = await createProtectedGateway({ db, conventionalCredentialInventory: () => readJson(inventoryFile),
          mode: "quota_guard", expectedKeyId: "pilot-local", timeoutMs: SUBMISSION_TIMEOUT_MS, drainMarginMs: DRAIN_MARGIN_MS });
        return { ...gateway, async close() { try { await gateway.close(); } finally { db.close(); } } };
      } catch (error) {
        db.close();
        throw error;
      }
    },
  });
  return { ...lane, model: initial.model, maxBodyBytes: initial.bodyBytes };
}

/** Room left today under each limit, by the ledger's own rules. The shortest turn with a full-size answer must fit. */
async function guardCapacity(db, { priorUsage, acceptedUsage, at }) {
  const { estimateOpenAiGuardSubmission } = await import("../src/lib/quota/openAiGuardEstimate.js");
  const { createQuotaEnforcementRepository } = await import("../src/lib/db/repos/quotaEnforcementRepo.js");
  const { organizationId, groupId, settings } = db.get("SELECT organizationId,groupId,settings FROM quotaGuardPolicies LIMIT 1");
  const { estimator } = JSON.parse(settings);
  const shortest = BigInt(estimateOpenAiGuardSubmission(JSON.stringify({ model: estimator.model, messages: [{ role: "user", content: "" }],
    max_completion_tokens: estimator.maxCompletionTokens, stream: false, n: 1, reasoning_effort: estimator.reasoningEffort }), estimator, at).estimate.tokens);
  const { reason, local = null, organization = null } = createQuotaEnforcementRepository(db, { now: () => at, mode: "quota_guard" })
    .inspectGuardCapacity({ organizationId, groupId, priorUsage, acceptedUsage }, at);
  const full = room => room !== null && BigInt(room.available) < shortest;
  return { separate: JSON.parse(settings).sharedAllowance === true, local, organization,
    reason: reason ?? (full(local) ? "quota_exhausted" : full(organization) ? "shared_allowance_exhausted" : null) };
}

export async function readOpenAiStatus({ root, inventoryFile, admissionFile, settings }, at = Date.now()) {
  const output = { model: settings.model, control: "estimated local cap; not the official OpenAI balance and not a no-charge guarantee" };
  const file = join(root, "db/data.sqlite");
  if (!existsSync(file)) return { ...output, admission: "closed: provisioning required" };
  let inventory = null, state = null;
  try { inventory = readJson(inventoryFile); } catch { /* The service is not running. */ }
  try { state = readJson(admissionFile); } catch { /* Never started. */ }
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(file, { readOnly: true });
  const all = (sql, ...params) => reader.prepare(sql).all(...params);
  const db = { get: (sql, values = []) => reader.prepare(sql).get(...values), all: (sql, values = []) => reader.prepare(sql).all(...values) };
  try {
    const today = at - at % DAY, window = state?.admission;
    const rows = all(`SELECT state, submission, measured FROM quotaEnforcementDecisions
      WHERE windowStart=? AND state NOT IN ('denied','released')`, today);
    const sum = (kind, value) => String(rows.filter(row => row.state === kind).reduce((total, row) => total + BigInt(value(row)), 0n));
    const receipt = all("SELECT value FROM kv WHERE scope='quotaGuardAdmission' AND json_extract(value,'$.sealedAt')<=? AND key LIKE ?",
      at, `%,${today}]`).map(row => JSON.parse(row.value))[0];
    const unresolved = all("SELECT COUNT(*) AS count FROM quotaEnforcementDecisions WHERE state='dispatch_possible'")[0].count;
    const fleet = JSON.parse(all("SELECT value FROM kv WHERE scope='quotaGuardPilot' AND key='routerFleet'")[0]?.value ?? "null");
    const observed = await inventoryStatus(inventory, fleet?.credentialInventory, all("SELECT data FROM providerConnections"), at);
    const issued = all("SELECT json_extract(value,'$.expiresAt') AS expiresAt FROM kv WHERE scope='quotaGuardOpenAiIssuance'");
    const credentialProblem = !issued.length ? "credential evidence missing"
      : issued.some(row => row.expiresAt !== null && row.expiresAt <= at) ? "credential_expired" : null;
    const bodyProblem = await bodyLimitProblem(settings);
    const prior = receipt?.priorUsage;
    let currentSharedUsage = true, usageReportedAt = prior?.observedAt ?? null, acceptedUsage = null;
    const shared = db.get("SELECT organizationId FROM quotaGuardPolicies WHERE json_extract(settings,'$.sharedAllowance')=1 LIMIT 1");
    if (shared) {
      // The report that the gateway would publish and count at the next request, by the same check.
      const { checkSharedUsage, reportedGuardUsage } = await import("../src/lib/quota/quotaGuardCoverage.js");
      const observation = reportedGuardUsage(db, fleet, inventory, at);
      usageReportedAt = observation?.observedAt ?? null;
      currentSharedUsage = Boolean(observation && checkSharedUsage(db, shared.organizationId, today, observation));
      if (currentSharedUsage) acceptedUsage = observation;
    }
    const capacity = await guardCapacity(db, { priorUsage: prior, acceptedUsage, at });
    return { ...output,
      admission: unresolved ? "closed: unresolved submission" : state?.reason ? "closed: " + state.reason
        : bodyProblem || credentialProblem ? "closed: " + (bodyProblem ?? credentialProblem) : !window ? "closed: not started"
        : observed.problem === "conventional_credential_conflict" ? "closed: " + observed.problem
        : at < window.start ? "closed until " + new Date(window.start).toISOString()
        : observed.problem ? "closed: " + observed.problem
        : !receipt ? "closed: admission evidence missing"
        : prior && at - prior.observedAt > 30 * 60_000 ? "closed: prior usage expired"
        : at >= window.end - DRAIN_MARGIN_MS ? "closed until " + new Date(window.end).toISOString()
        : !currentSharedUsage ? "closed: shared_usage_unavailable"
        : capacity.reason ? "closed: " + capacity.reason : "open",
      conventionalInventory: observed.current
        ? `current, ${inventory.stores} store(s)` : "unavailable",
      localCapTokens: String(settings.localCap), safetyMargin: settings.safetyMargin,
      capacity: { policy: capacity.separate ? "local cap and organization allowance counted separately"
        : "one cap; usage by other keys counts only if admission opened during the day",
        localTokens: capacity.local, organizationTokens: capacity.organization, basis: "local estimate over nominal limits, after the margin" },
      usageReportedAt,
      today: { reportedBeforeAdmissionTokens: receipt?.priorUsage ? String(BigInt(receipt.priorUsage.externalTokens) + BigInt(receipt.priorUsage.credentialTokens)) : null, measuredTokens: sum("measured", row => row.measured),
        unresolvedEstimatedTokens: sum("dispatch_possible", row => JSON.parse(row.submission).estimate.tokens), submissions: rows.length },
      unresolvedAllTime: unresolved };
  } finally {
    reader.close();
  }
}

/** API credits of a second organization, under the Budget Manager and one approval per credit grant. */
export async function createOpenAiCreditsLane({ root, personalRoot, inventoryFile, admissionFile, settings }) {
  const { createRetryingLane } = await import("../src/lib/routing/operationalGateway.js");
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createProtectedGateway } = await import("../src/lib/routing/protectedGateway.js");
  const { assertCreditIdentity } = await import("../src/lib/budget/openAiCredits.js");
  const { DatabaseSync } = await import("node:sqlite");
  const lane = createRetryingLane({
    closedCode: CREDITS_CLOSED,
    onChange: recordAdmission(admissionFile, "OpenAI credits"),
    async open() {
      const db = await openQuotaPilotWriter(protectedGatewayFile(root), { manageSignals: false });
      try {
        const listener = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'")?.value ?? "null");
        const policy = JSON.parse(db.get("SELECT configuration FROM budgetPolicies ORDER BY sequence DESC LIMIT 1")?.configuration ?? "null");
        if (!listener?.credits || "openai-credits/" + listener.model !== settings.model || policy?.scopeId !== listener.credits.scopeId ||
            listener.profile.maxCompletionTokens !== settings.maxCompletionTokens || listener.maxBodyBytes !== settings.bodyBytes ||
            policy.dailyLimit !== settings.dailyNanoUsd || policy.monthlyLimit !== settings.monthlyNanoUsd) {
          throw new Error("settings_do_not_match_provisioning");
        }
        const identity = assertCreditIdentity(db, listener.connectionIds[0], Date.now());
        const personal = new DatabaseSync(join(personalRoot, "db/data.sqlite"), { readOnly: true });
        try {
          const binding = personal.prepare(`SELECT o.externalId, b.projectId, b.apiKeyId FROM quotaConnectionBindings b
            JOIN quotaOrganizations o ON o.id=b.organizationId WHERE b.validFrom<=? AND (b.validTo IS NULL OR b.validTo>?)`)
            .all(Date.now(), Date.now());
          if (binding.length !== 1 || binding[0].externalId === identity.organizationId ||
              binding[0].projectId === identity.projectId || binding[0].apiKeyId === identity.apiKeyId) {
            throw new Error("credit_organization_conflict");
          }
        } finally {
          personal.close();
        }
        const gateway = await createProtectedGateway({ db, conventionalCredentialInventory: () => readJson(inventoryFile),
          mode: "budget_manager", expectedKeyId: "budget-pilot-local", budgetProofKey: readFileSync(join(root, "proof-key")),
          timeoutMs: SUBMISSION_TIMEOUT_MS });
        return { ...gateway, async close() { try { await gateway.close(); } finally { db.close(); } } };
      } catch (error) {
        db.close();
        throw error;
      }
    },
  });
  return { ...lane, model: settings.model, maxBodyBytes: settings.bodyBytes, forwardAs: "openai" };
}

const usd = nano => {
  const digits = String(nano).padStart(10, "0");
  return (digits.slice(0, -9) + "." + digits.slice(-9)).replace(/\.?0+$/, "");
};

export async function readOpenAiCreditsStatus({ root, inventoryFile, admissionFile, settings }, at = Date.now()) {
  const output = { model: settings.model, control: "local estimate; not the credit balance and not a no-charge guarantee",
    providerBalance: "unknown", providerReportedCharge: "unknown" };
  const file = join(root, "db/data.sqlite");
  if (!existsSync(file)) return { ...output, admission: "closed: provisioning required" };
  const { creditExposure, creditRefusal, readCreditAuthorization } = await import("../src/lib/budget/openAiCredits.js");
  let inventory = null, state = null;
  try { inventory = readJson(inventoryFile); } catch { /* The service is not running. */ }
  try { state = readJson(admissionFile); } catch { /* Never started. */ }
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(file, { readOnly: true });
  const db = { get: (sql, values = []) => reader.prepare(sql).get(...values), all: (sql, values = []) => reader.prepare(sql).all(...values) };
  try {
    const { connectionIds: [connectionId], credits: { scopeId }, credentialInventory } = JSON.parse(
      db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'").value);
    const approval = readCreditAuthorization(db, connectionId);
    const { count: unresolved } = db.get("SELECT COUNT(*) AS count FROM budgetCommitments WHERE state='dispatch_possible'");
    const refusal = await bodyLimitProblem(settings) ?? creditRefusal(db, { connectionId, scopeId, at });
    // Unlike the grant, a period limit is full once nothing is left of it.
    const period = (column, value, limit) => db.all(`SELECT state,reserved,measured FROM budgetCommitments
      WHERE ${column}=? AND state NOT IN ('released','provider_rejected')`, [value])
      .reduce((sum, row) => sum + BigInt(row.state === "measured" ? row.measured : row.reserved), 0n) >= BigInt(limit);
    const { problem } = await inventoryStatus(inventory, credentialInventory, db.all("SELECT data FROM providerConnections"), at);
    const day = new Date(at).toISOString().slice(0, 10);
    const full = period("day", day, settings.dailyNanoUsd) ? "daily_limit_reached"
      : period("period", day.slice(0, 7), settings.monthlyNanoUsd) ? "monthly_limit_reached" : null;
    const total = rows => usd(rows.reduce((sum, row) => sum + BigInt(row.amount), 0n));
    const calculated = (column, value) => total(db.all(
      `SELECT measured AS amount FROM budgetCommitments WHERE state='measured' AND ${column}=?`, [value]));
    return { ...output,
      admission: unresolved ? "closed: unresolved submission" : !state ? "closed: not started" : state.reason ? "closed: " + state.reason
        : refusal ?? problem ?? full ? "closed: " + (refusal ?? problem ?? full) : "open",
      limitsUsd: { daily: usd(settings.dailyNanoUsd), monthly: usd(settings.monthlyNanoUsd) },
      calculatedUsd: { today: calculated("day", day), month: calculated("period", day.slice(0, 7)) },
      unresolvedReservedUsd: total(db.all("SELECT reserved AS amount FROM budgetCommitments WHERE state='dispatch_possible'")),
      submissionsToday: db.get("SELECT COUNT(*) AS count FROM budgetCommitments WHERE day=? AND barrierEventId IS NOT NULL", [day]).count,
      unresolvedAllTime: unresolved,
      grant: approval && { source: approval.source === "local_budget" ? "local budget approved by the owner" : "declared by the owner", kind: approval.kind ?? "unknown",
        declaredBalanceUsd: approval.observedBalanceNanoUsd === undefined ? null : usd(approval.observedBalanceNanoUsd),
        declaredRenewal: approval.declaredRenewal ?? "unknown",
        declaredExpiry: approval.declaredExpiresAt == null ? "unknown" : new Date(approval.declaredExpiresAt).toISOString().slice(0, 10),
        approvedAt: new Date(approval.acceptedAt).toISOString(), approvedUntil: new Date(approval.validUntil).toISOString(),
        limitUsd: usd(approval.limitNanoUsd), usedOrReservedUsd: usd(creditExposure(db, scopeId, approval)) } };
  } finally {
    reader.close();
  }
}
