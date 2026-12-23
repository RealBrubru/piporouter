import { join } from "node:path";
import { readFileSync } from "node:fs";
import { createBudgetReservationRepository } from "../db/repos/budgetReservationRepo.js";
import { exactOpenRouterEndpoint, exactOpenRouterModel, decimalShift } from "../modelCatalog/openRouterCatalog.js";
import { createOpenRouterEvidenceStore } from "../openrouter/budgetProvider.js";
import { describeFreeDiscovery } from "../openrouter/freeDiscovery.js";
import { createOpenRouterLifecycle } from "../openrouter/resourceLifecycle.js";
import { privateGatewayFile, protectedGatewayFile } from "../routing/protectedGatewayStore.js";
import { createBudgetExecutionBindings } from "./budgetSimulationBindings.js";
import { BUDGET_EXECUTION_BINDINGS_SCOPE } from "./budgetExecutionConstants.js";

const HISTORY_LIMIT = 50;
const refusals = "protectedPlanningRefusals";
const reasonCode = value => typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;
const count = value => typeof value === "string" && /^(0|[1-9][0-9]{0,39})$/.test(value) ? value : null;
const displayModel = value => {
  const model = typeof value === "string" ? value.replace(/^openrouter\//, "") : null;
  return exactOpenRouterModel(model) && !/(?:^|\/)(?:sk-|gh[pousr]_|github_pat_)/i.test(model) ? model : null;
};

function readRefusals(db, model) {
  return JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [refusals, model])?.value ?? "[]");
}

// Advisory only. Execution, reserves and money never depend on this history.
export function recordProtectedPlanningRefusal(db, model, { at, status, code }) {
  if (!exactOpenRouterModel(model) || !reasonCode(code) || !Number.isSafeInteger(at)) return;
  db.transaction(() => {
    const events = readRefusals(db, model);
    const value = JSON.stringify([{ at, status, code }, ...events].slice(0, HISTORY_LIMIT));
    db.run(`INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`,
      [refusals, model, value]);
  });
}

function recentAttempts(db) {
  return db.all(`SELECT q.receivedAt AS createdAt, a.dispatchAt, a.state, a.outcome, COALESCE(b.model,q.requestedModel) AS requested,
      a.connectionId, a.provider, b.state AS settlement,b.reserved,b.measured,
      json_extract(b.estimateInput,'$.priceEvidence.endpoint') AS endpoint,
      COALESCE(json_extract(m.details,'$.returnedModel'),json_extract(e.details,'$.returnedModel')) AS returnedModel,
      json_extract(u.details,'$.inputTokens') AS inputTokens, json_extract(u.details,'$.outputTokens') AS outputTokens,
      json_extract(u.details,'$.reasoningTokens') AS reasoningTokens,
      json_extract(e.details,'$.httpStatus') AS upstreamStatus,
      json_extract(f.details,'$.finishReason') AS finishReason,
      json_extract(r.details,'$.providerReceipt.reportedCostUsd') AS reportedUsd
    FROM inferenceAttempts a JOIN inferenceRequests q ON q.id=a.requestId
    LEFT JOIN budgetCommitments b ON b.attemptId=a.id
    LEFT JOIN inferenceAttemptEvents m ON m.rowid=(SELECT rowid FROM inferenceAttemptEvents
      WHERE attemptId=a.id AND kind='returned_model' ORDER BY version DESC LIMIT 1)
    LEFT JOIN inferenceAttemptEvents e ON e.attemptId=a.id AND e.kind='acknowledge'
    LEFT JOIN inferenceAttemptEvents f ON f.rowid=(SELECT rowid FROM inferenceAttemptEvents
      WHERE attemptId=a.id AND kind='finish' ORDER BY version DESC LIMIT 1)
    LEFT JOIN inferenceAttemptEvents u ON u.rowid=(SELECT rowid FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='usage' ORDER BY version DESC LIMIT 1)
    LEFT JOIN inferenceAttemptEvents r ON r.rowid=(SELECT rowid FROM inferenceAttemptEvents WHERE attemptId=a.id
      AND json_extract(details,'$.providerReceipt.attributable')=1
      AND json_extract(details,'$.providerReceipt.reportedCostUsd') IS NOT NULL ORDER BY version DESC LIMIT 1)
    WHERE a.provider='openrouter' ORDER BY q.receivedAt DESC,a.id DESC LIMIT ?`, [HISTORY_LIMIT]).map(row => ({
      at: row.createdAt, dispatchAt: row.dispatchAt, state: reasonCode(row.state), outcome: reasonCode(row.outcome), finishReason: reasonCode(row.finishReason),
      model: displayModel(row.requested), returnedModel: displayModel(row.returnedModel),
      endpoint: exactOpenRouterEndpoint(row.endpoint) ? row.endpoint : null,
      connection: /^[a-f0-9-]{36}$/.test(row.connectionId) ? "OpenRouter · " + row.connectionId.slice(-8) : "OpenRouter",
      settlement: reasonCode(row.settlement), estimateNanoUsd: count(row.reserved), calculatedNanoUsd: count(row.measured),
      reportedUsd: decimalShift(row.reportedUsd), upstreamStatus: row.upstreamStatus,
      inputTokens: count(row.inputTokens), outputTokens: count(row.outputTokens), reasoningTokens: count(row.reasoningTokens),
    }));
}

export function readProtectedOperations(db, { now = Date.now(), proofKey }) {
  const inventory = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'")?.value ?? "null");
  if (inventory?.provider !== "openrouter" || inventory.connectionIds?.length !== 1 || !exactOpenRouterModel(inventory.model)) return null;
  const { model, connectionIds: [id] } = inventory;
  const setting = JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [BUDGET_EXECUTION_BINDINGS_SCOPE, id + "/" + model])?.value ?? "null");
  if (!setting) return null;
  const scope = setting.scopeId;
  const policy = JSON.parse(db.get("SELECT configuration FROM budgetPolicies WHERE scopeId=? ORDER BY sequence DESC LIMIT 1", [scope])?.configuration ?? "null");
  if (policy?.timeZone !== "UTC") return null;
  const day = new Date(now).toISOString().slice(0, 10);
  const limit = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetDailySubmissionLimits' AND key=?", [scope])?.value ?? "null");
  const used = db.get("SELECT COUNT(*) AS count FROM budgetCommitments WHERE scopeId=? AND day=? AND barrierEventId IS NOT NULL", [scope, day]).count;
  const pending = db.get("SELECT COUNT(*) AS count FROM budgetCommitments WHERE scopeId=? AND state='dispatch_possible'", [scope]).count;
  const owner = db.get("SELECT gapAt FROM inferenceCoverageEpochs WHERE closedAt IS NULL ORDER BY openedAt DESC LIMIT 1");
  const view = createBudgetReservationRepository(db, { now: () => now }).inspect(scope);
  const store = createOpenRouterEvidenceStore(db, { proofKey });
  const binding = createBudgetExecutionBindings(db, { provider: "openrouter", proofKey }).resolve(id, model, now);
  const observed = store.read(id, model);
  const discovery = describeFreeDiscovery(model, observed, now);
  const evidence = discovery.routes.find(route => route.tag === setting.route?.endpoint);
  const collector = createOpenRouterLifecycle(db, { proofKey, now: () => now }).status(id);
  return {
    submissions: { day, used, limit, remaining: limit == null ? null : Math.max(0, limit - used),
      renewsAt: Date.parse(day + "T00:00:00Z") + 86_400_000 },
    pending, execution: !owner ? "stopped" : owner.gapAt !== null ? "coverage_gap" : "owner_open",
    budget: { dailyLimit: count(policy.dailyLimit), monthlyLimit: count(policy.monthlyLimit),
      dailyRemaining: view.daily?.remaining ?? null, monthlyRemaining: view.monthly?.remaining ?? null },
    route: { model, endpoint: exactOpenRouterEndpoint(setting.route?.endpoint) ? setting.route.endpoint : null,
      tariffRevision: reasonCode(setting.tariffRevision?.replaceAll("-", "_")) ? setting.tariffRevision : null,
      tariffAccepted: !binding.reason, maxOutputTokens: setting.profile?.maxCompletionTokens ?? null,
      freeAdvertised: discovery.freeAdvertised, pricing: evidence?.pricing ?? "indeterminate",
      endpointState: evidence?.availability ?? "indeterminate", validUntil: evidence?.evidence?.validUntil ?? null,
      freshness: !evidence?.evidence ? "indeterminate" : now >= evidence.evidence.validUntil ? "expired"
        : evidence.evidence.observedAt <= now ? "current" : "indeterminate",
      keyRemainingUsd: discovery.keySpendLimit?.remainingUsd ?? null,
      refresh: store.refreshStatus(id, model)?.state ?? null },
    collector: { enabled: collector?.enabled ?? null, intervalMinutes: collector?.intervalMinutes ?? null,
      state: collector?.credentialChanged ? "credential_changed" : collector?.inProgress ? "collecting" : reasonCode(collector?.lastAttempt?.code),
      lastSuccess: collector?.lastSuccess ?? null, nextAt: collector?.nextAt ?? null },
    attempts: recentAttempts(db), refusals: readRefusals(db, model), refusalCoverage: "planning_since_upgrade",
  };
}

export function readProtectedOperationsFromDirectory(dir) {
  const file = protectedGatewayFile(dir);
  const proofKey = readFileSync(privateGatewayFile(join(dir, "proof-key")));
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    raw.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN");
    const db = {
      all: (sql, args = []) => raw.prepare(sql).all(...args),
      get: (sql, args = []) => raw.prepare(sql).get(...args),
      readTransaction: fn => fn(),
    };
    return readProtectedOperations(db, { proofKey });
  } finally { raw.close(); }
}
