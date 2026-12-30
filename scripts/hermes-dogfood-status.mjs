// The state of every protected resource, for ./manage status and for the Dashboard. Read-only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { automaticResourceRevision } from "./hermes-dogfood-automatic-policy.mjs";

export const OPENROUTER_ROUTE = { model: "nvidia/nemotron-3.5-lightning:free", endpoint: "nvidia/nvfp4", scopeId: "hermes-dogfood" };
const { model, endpoint } = OPENROUTER_ROUTE;
export const readSettings = state => JSON.parse(readFileSync(join(state, "settings.json"), "utf8"));
export const openAiFiles = state => ({ root: join(state, "openai"), inventoryFile: join(state, "conventional-inventory.json"),
  admissionFile: join(state, "openai-admission.json") });
export const creditFiles = state => ({ root: join(state, "openai-credits"), inventoryFile: join(state, "conventional-inventory.json"),
  admissionFile: join(state, "openai-credits-admission.json") });

/** What can be used now and what automatic selection would do, from the same evidence as each lane's status. */
async function summarizeResources(state, settings, reasons) {
  const { automaticOrder } = await import("../src/lib/routing/operationalGateway.js");
  const models = { openrouter: "openrouter/" + model, ...(settings.openai ? { openai: settings.openai.model } : {}),
    ...(settings.openaiCredits ? { "openai-credits": settings.openaiCredits.model } : {}) };
  const resources = Object.entries(models).map(([resource, name]) => ({ resource, model: name,
    available: reasons[resource] === null, reason: reasons[resource] }));
  const approved = automaticOrder(settings.automatic, Object.fromEntries(resources.map(item => [item.resource, item])));
  const order = approved?.filter(name => {
    try { return automaticResourceRevision(state, name, settings) === settings.automatic.revisions[name]; }
    catch { return false; }
  });
  const current = order?.length ? order : null;
  return { resources, automatic: { state: current ? "approved" : settings.automatic ? "approval_required" : "off", order: current,
    next: current?.find(name => reasons[name] === null) ?? null } };
}
const laneReason = status => status.admission === "open" ? null : status.admission.replace(/^closed: /, "");

export async function readOperationalStatus(state, root = join(state, "protected")) {
  const settings = readSettings(state), file = join(root, "db/data.sqlite");
  const { openai, openaiCredits, automatic: _automatic, ...openRouterSettings } = settings;
  const { readOpenAiCreditsStatus, readOpenAiStatus } = await import("./hermes-dogfood-openai.mjs");
  // An unreadable OpenAI store must not hide the OpenRouter diagnostics.
  const openAiStatus = openai ? { openai: await readOpenAiStatus({ ...openAiFiles(state), settings: openai })
    .catch(() => ({ model: openai.model, admission: "closed: status unavailable" })) } : {};
  if (openaiCredits) openAiStatus.openaiCredits = await readOpenAiCreditsStatus({ ...creditFiles(state), settings: openaiCredits })
    .catch(() => ({ model: openaiCredits.model, admission: "closed: status unavailable" }));
  const summarize = openrouter => summarizeResources(state, settings, { openrouter,
    ...(openai ? { openai: laneReason(openAiStatus.openai) } : {}),
    ...(openaiCredits ? { "openai-credits": laneReason(openAiStatus.openaiCredits) } : {}) });
  if (!existsSync(file)) {
    return { state:"provisioning_required", ...await summarize("provisioning_required"),
      model, endpoint, ...openRouterSettings, ...openAiStatus };
  }
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(file, { readOnly:true });
  const all = (sql, ...params) => reader.prepare(sql).all(...params);
  try {
    const policy = all("SELECT configuration FROM budgetPolicies ORDER BY sequence DESC LIMIT 1")[0];
    const collections = all("SELECT json_extract(value,'$.lastAttempt.code') AS result, json_extract(value,'$.lastSuccess') AS lastSuccess, json_extract(value,'$.nextAt') AS nextAt FROM kv WHERE scope='openRouterLifecycleState'");
    const evidence = all(`SELECT json_extract(value,'$.payload.model.provenance.validUntil') AS validUntil
      FROM kv WHERE scope='openRouterResourceEvidence'`);
    const day = new Date().toISOString().slice(0, 10);
    const count = all("SELECT value FROM kv WHERE scope='budgetDailySubmissionLimits' AND key='hermes-dogfood'")[0];
    const submissions = { day, limit: count ? JSON.parse(count.value) : null,
      used: all("SELECT COUNT(*) AS used FROM budgetCommitments WHERE scopeId='hermes-dogfood' AND day=? AND barrierEventId IS NOT NULL", day)[0].used };
    const exposure = (column, value) => String(all(`SELECT state,reserved,measured FROM budgetCommitments
      WHERE scopeId='hermes-dogfood' AND ${column}=? AND state NOT IN ('released','provider_rejected')`, value)
      .reduce((sum, row) => sum + BigInt(row.state === "measured" ? row.measured : row.reserved), 0n));
    const refresh = all("SELECT json_extract(value,'$.payload.state') AS state FROM kv WHERE scope='openRouterResourceRefreshStatus'");
    const latest = all(`SELECT a.outcome, a.dispatchAt, b.state AS settlement, b.reserved, b.measured,
      json_extract(ack.details,'$.httpStatus') AS upstreamStatus,
      json_extract(receipt.details,'$.providerReceipt.reportedCostUsd') AS reportedUsd,
      json_extract(used.details,'$.inputTokens') AS inputTokens,
      json_extract(used.details,'$.outputTokens') AS outputTokens
      FROM budgetCommitments b JOIN inferenceAttempts a ON a.id=b.attemptId
      LEFT JOIN inferenceAttemptEvents ack ON ack.attemptId=a.id AND ack.kind='acknowledge'
      LEFT JOIN inferenceAttemptEvents receipt ON receipt.rowid=(SELECT rowid FROM inferenceAttemptEvents WHERE attemptId=a.id
        AND json_extract(details,'$.providerReceipt.generationId') IS NOT NULL ORDER BY version DESC LIMIT 1)
      LEFT JOIN inferenceAttemptEvents used ON used.rowid=(SELECT rowid FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='usage' ORDER BY version DESC LIMIT 1)
      ORDER BY b.createdAt DESC LIMIT 10`);
    const ownerMarker = existsSync(join(root,"db/.quota-guard-owner"));
    const { count: unsettled } = all("SELECT COUNT(*) AS count FROM budgetCommitments WHERE state='dispatch_possible'")[0];
    const current = evidence.length > 0 && evidence.every(row => row.validUntil > Date.now());
    const reason = !ownerMarker ? "not_running" : unsettled ? "unresolved_submission"
      : submissions.limit === null || submissions.used >= submissions.limit ? "daily_submission_limit_reached"
      : refresh[0]?.state === "rate_limited" && !current ? "openrouter_rate_limited" : !current ? "openrouter_evidence_expired" : null;
    return { ...await summarize(reason), model, endpoint, ...openRouterSettings, ...openAiStatus, policy: policy ? JSON.parse(policy.configuration) : null,
      ownerMarker,
      openEpochs:all("SELECT COUNT(*) AS count FROM inferenceCoverageEpochs WHERE closedAt IS NULL")[0].count,
      unsettled,
      catalog:collections, executionEvidence:evidence, executionRefresh:refresh, submissions,
      budgetUsedNanoUsd: { daily: exposure("day", day), monthly: exposure("period", day.slice(0, 7)) }, latest };
  } finally { reader.close(); }
}
