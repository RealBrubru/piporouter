import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { creditExposure, readCreditAuthorization } from "../budget/openAiCredits.js";
import { decimalShift } from "../modelCatalog/openRouterCatalog.js";
import { retainedSql } from "../quota/retainedExposure.js";
import { privateGatewayFile, protectedGatewayFile } from "../routing/protectedGatewayStore.js";

// Read-only daily closing. It reports the gateway ledgers next to what the provider
// reported, and never settles, releases or corrects an attempt.
export const SUMMARY_DAY_MS = 86_400_000;
export const SUMMARY_LANES = [
  { lane: "openrouter", store: "protected", provider: "openrouter", control: "budget_manager" },
  { lane: "openai", store: "openai", provider: "openai", control: "quota_guard" },
  { lane: "openai-credits", store: "openai-credits", provider: "openai", control: "budget_manager" },
];
const FOLDER = "daily-summary";
const SCALE = 30;
const count = value => (typeof value === "number" ? Number.isSafeInteger(value) && value >= 0
  : typeof value === "string" && /^(0|[1-9]\d{0,39})$/.test(value)) ? BigInt(value) : null;
const text = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value) &&
  !/(?:^|[:/])(?:sk-|gh[pousr]_|github_pat_)/i.test(value) ? value : null;
const dateLabel = at => new Date(at).toISOString().slice(0, 10);

/** Epoch milliseconds of a UTC date, or null. */
export function summaryDay(label) {
  if (typeof label !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(label)) return null;
  const start = Date.parse(label + "T00:00:00Z");
  return Number.isSafeInteger(start) && start >= 0 && dateLabel(start) === label ? start : null;
}

// Amounts add up as exact decimals. Unknown amounts stay out of the sum and are counted.
function units(value) {
  const negative = typeof value === "string" && value.startsWith("-");
  const shifted = decimalShift(negative ? value.slice(1) : value, SCALE);
  if (shifted === null || shifted.includes(".")) return null;
  return BigInt(shifted) * (negative ? -1n : 1n);
}
function decimal(amount) {
  const digits = String(amount < 0n ? -amount : amount).padStart(SCALE + 1, "0");
  return (amount < 0n ? "-" : "") + (digits.slice(0, -SCALE) + "." + digits.slice(-SCALE)).replace(/\.?0+$/, "");
}
const nano = value => count(value) === null ? null : BigInt(value) * 10n ** BigInt(SCALE - 9);

/** Null when nothing is known, so an absent value never becomes zero. */
function total(values, render = String) {
  const known = values.filter(value => value !== null && value !== undefined);
  return { value: known.length ? render(known.reduce((sum, value) => sum + value, 0n)) : null, unknown: values.length - known.length };
}
const group = (rows, key) => {
  const groups = new Map();
  for (const row of rows) {
    const id = JSON.stringify(key(row));
    groups.set(id, [...groups.get(id) ?? [], row]);
  }
  return [...groups.values()];
};

/** One gateway store. Provider identifiers leave this function only for matching, never in the report. */
export function readLedgerDay(db, { lane, provider, control }, dayStart, at) {
  const end = dayStart + SUMMARY_DAY_MS;
  const quotaOrganizations = control === "quota_guard" ? db.all("SELECT id, externalId, config FROM quotaOrganizations") : [];
  const resources = lane === "openai-credits" ? db.all("SELECT key, value FROM kv WHERE scope='openAiCreditResources'")
    .map(row => ({ connectionId: row.key, ...JSON.parse(row.value) })) : [];
  // Only the attribution recorded with the attempt counts. Anything else stays unknown.
  const attributed = row => (control === "quota_guard" ? quotaOrganizations.find(item => item.id === row.localOrganization)?.externalId
    : resources.find(item => item.connectionId === row.connectionId)?.organizationId) ?? null;
  const attempts = db.all(`SELECT a.connectionId, COALESCE(a.organizationId,d.organizationId) AS localOrganization, a.dispatchAt, a.state, a.outcome, COALESCE(b.state,d.state) AS settlement, ${retainedSql("a.id")} AS retained,
      b.model AS budgetModel, b.reserved, b.measured AS budgetMeasured, d.measured AS quotaMeasured,
      json_extract(d.submission,'$.estimate.tokens') AS estimatedTokens, d.groupId,
      json_extract(p.details,'$.sentModel') AS sentModel, json_extract(m.details,'$.returnedModel') AS returnedModel,
      u.details AS usage, json_extract(r.details,'$.providerReceipt.reportedCostUsd') AS reportedUsd
    FROM inferenceAttempts a JOIN inferenceRequests q ON q.id=a.requestId
    LEFT JOIN budgetCommitments b ON b.attemptId=a.id
    LEFT JOIN quotaEnforcementDecisions d ON d.attemptId=a.id
    LEFT JOIN inferenceAttemptEvents p ON p.sequence=(SELECT MAX(sequence) FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='dispatch')
    LEFT JOIN inferenceAttemptEvents m ON m.sequence=(SELECT MAX(sequence) FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='returned_model')
    LEFT JOIN inferenceAttemptEvents u ON u.sequence=(SELECT MAX(sequence) FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='usage')
    LEFT JOIN inferenceAttemptEvents r ON r.sequence=(SELECT MAX(sequence) FROM inferenceAttemptEvents WHERE attemptId=a.id
      AND json_extract(details,'$.providerReceipt.attributable')=1 AND json_extract(details,'$.providerReceipt.reportedCostUsd') IS NOT NULL)
    WHERE a.provider=? AND COALESCE(a.dispatchAt,q.receivedAt)>=? AND COALESCE(a.dispatchAt,q.receivedAt)<?
      AND (a.dispatchAt IS NOT NULL OR COALESCE(b.state,d.state) IN ('reserved','dispatch_possible') OR a.state='uncertain')`,
  [provider, dayStart, end]).map(row => {
    const usage = JSON.parse(row.usage ?? "null");
    const closed = ["released", "provider_rejected"].includes(row.settlement);
    return { ...row, usage, organizationId: attributed(row), kind: row.settlement === "measured" ? "settled" : closed ? "closed" : "pending",
      model: text(row.returnedModel) ?? text(row.sentModel) ?? text(row.budgetModel) };
  });
  const rows = group(attempts, row => [row.organizationId, row.model]).map(items => {
    // Observed usage is independent of settlement: showing it never settles a pending submission.
    const measured = items.filter(row => row.usage?.quality === "measured" || row.kind === "settled");
    const pending = items.filter(row => row.kind === "pending");
    const estimated = items.filter(row => row.kind !== "settled" && row.usage?.quality === "estimated");
    // Known subtotals always travel with the number of submissions that are missing from them or only partly in them.
    const tokens = list => {
      const side = field => ({ value: total(list.map(row => count(row.usage?.[field]))).value,
        unknown: list.filter(row => row.usage?.completeness !== "complete" || count(row.usage[field]) === null).length });
      const input = side("inputTokens"), output = side("outputTokens");
      return { submissions: list.length, inputTokens: input.value, inputTokensUnknown: input.unknown,
        outputTokens: output.value, outputTokensUnknown: output.unknown,
        totalTokens: !list.length || input.unknown || output.unknown ? null : String(BigInt(input.value) + BigInt(output.value)) };
    };
    const calculated = total(items.filter(row => row.kind !== "closed").map(row => nano(row.budgetMeasured)), decimal);
    const reported = total(items.filter(row => row.kind !== "closed" || row.reportedUsd !== null).map(row => units(row.reportedUsd)), decimal);
    const estimate = total(pending.map(row => count(row.estimatedTokens)));
    const reserve = total(pending.map(row => nano(row.reserved)), decimal);
    return {
      organizationId: items[0].organizationId, model: items[0].model, tier: null, submissions: items.length,
      settled: items.filter(row => row.kind === "settled").length,
      measured: tokens(measured), estimated: tokens(estimated),
      // Each lane reserves in one unit: tokens under Quota Guard, dollars under the Budget Manager.
      // Approved exposure is still pending: it never becomes measured usage.
      pending: { submissions: pending.length, retained: pending.filter(row => row.retained).length, ...(control === "quota_guard"
        ? { estimatedTokens: estimate.value, estimatedTokensUnknown: estimate.unknown }
        : { reservedUsd: reserve.value, reservedUsdUnknown: reserve.unknown }) },
      releasedOrRejected: items.filter(row => row.kind === "closed").length,
      calculatedCostUsd: calculated.value, calculatedCostUnknown: calculated.unknown,
      reportedChargeUsd: reported.value, reportedChargeUnknown: reported.unknown,
    };
  });
  const open = db.get(`SELECT COUNT(*) AS count, COALESCE(SUM(${retainedSql("a.id")}),0) AS retained FROM inferenceAttempts a LEFT JOIN budgetCommitments b ON b.attemptId=a.id
    LEFT JOIN quotaEnforcementDecisions d ON d.attemptId=a.id JOIN inferenceRequests q ON q.id=a.requestId
    WHERE a.provider=? AND COALESCE(a.dispatchAt,q.receivedAt)<? AND COALESCE(b.state,d.state) IN ('reserved','dispatch_possible')`,
  [provider, dayStart]);
  const gaps = db.get(`SELECT COUNT(*) AS count FROM inferenceCoverageEpochs
    WHERE gapAt<? AND (closedAt>? OR gapAt>=?)`, [end, dayStart, dayStart]).count;
  const bindings = provider !== "openai" ? [] : control === "quota_guard"
    ? db.all(`SELECT o.id AS label, o.externalId AS organizationId, b.projectId, b.apiKeyId FROM quotaConnectionBindings b
        JOIN quotaOrganizations o ON o.id=b.organizationId WHERE b.validFrom<? AND (b.validTo IS NULL OR b.validTo>?)`, [end, dayStart])
    : resources;
  const allowances = [];
  if (control === "quota_guard") {
    for (const { id, externalId, config } of quotaOrganizations) {
      for (const item of JSON.parse(config).groups ?? []) {
        const policy = JSON.parse(db.get("SELECT settings FROM quotaGuardPolicies WHERE organizationId=? AND groupId=?", [id, item.id])?.settings ?? "null");
        allowances.push({ kind: "token_allowance", organizationId: externalId, group: text(item.id), models: item.models.map(text).filter(Boolean),
          nominalTokens: String(item.limit), localCapTokens: count(policy?.localCap)?.toString() ?? null });
      }
    }
  }
  if (lane === "openai-credits") {
    const listener = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'")?.value ?? "null");
    const grant = listener?.credits && readCreditAuthorization(db, listener.connectionIds[0]);
    if (grant) {
      // Exposure of the whole grant when the summary was read, not of this day alone.
      allowances.push({ kind: "credit_grant", source: grant.source === "local_budget" ? "local_budget" : "owner_declaration", declaredBalanceUsd: grant.observedBalanceNanoUsd === undefined ? null : decimal(nano(grant.observedBalanceNanoUsd)),
        approvedLimitUsd: decimal(nano(grant.limitNanoUsd)), usedOrReservedUsd: decimal(nano(String(creditExposure(db, listener.credits.scopeId, grant)))),
        declaredExpiry: grant.declaredExpiresAt == null ? null : dateLabel(grant.declaredExpiresAt),
        approvalCurrent: at < grant.validUntil, providerBalanceUsd: null });
    }
  }
  return { state: "read", rows, pendingBefore: open.count - open.retained, retainedBefore: open.retained, coverageGaps: gaps, allowances, bindings };
}

const coversDay = (window, dayStart) => Boolean(window) && window.start * 1000 < dayStart + SUMMARY_DAY_MS && window.end * 1000 > dayStart;

function evidence(source, organization, dayStart, at) {
  const item = organization[source];
  const end = dayStart + SUMMARY_DAY_MS;
  const attempt = item?.lastAttempt, success = item?.lastSuccess;
  const covers = window => coversDay(window, dayStart);
  const reasons = [];
  let data = null;
  try { data = item?.data == null ? null : JSON.parse(item.data); } catch { reasons.push("observation_invalid"); }
  // The current day can arrive as a bucket that ends when it was collected.
  const observedThrough = Math.min(data?.window?.end * 1000, (item?.bucketEnd ?? Infinity) * 1000);
  if (data && (!Array.isArray(data.rows) || !Number.isSafeInteger(item.collectedAt) || item.collectedAt > at ||
      !Number.isSafeInteger(observedThrough) || data.window.start * 1000 > dayStart)) {
    data = null;
    reasons.push("observation_invalid");
  } else if (data && success?.collectionId !== item.collectionId && covers(success?.window)) {
    data = null;
    reasons.push("omitted_by_later_collection");
  }
  if (!data && !reasons.length) reasons.push(attempt ? "day_not_reported" : "never_collected");
  if (attempt && attempt.outcome !== "success" && covers(attempt.window)) reasons.push("last_collection_failed");
  // The provider supplies no completeness watermark, so even a collection made after the day can still change.
  const afterClose = Boolean(data) && observedThrough >= end;
  return { rows: data?.rows ?? null, view: { source, state: !data ? "missing" : afterClose ? "collected_after_close" : "partial_day",
    collectedAt: data ? item.collectedAt : null, lastSuccessAt: success?.collectedAt ?? null, observedThrough: data ? Math.min(observedThrough, end) : null,
    providerCompleteness: "unknown", reasons } };
}

/**
 * One view per organization when several Collectors read it. The store that last collected this day decides,
 * even when that collection omitted the bucket: an older bucket elsewhere must not replace it.
 */
function newest(organizations, dayStart) {
  return group(organizations, row => row.externalId).map(items => {
    const latest = source => {
      const stores = items.map(row => row[source]).filter(Boolean);
      const collected = item => Math.max(item.collectedAt ?? -1, coversDay(item.lastSuccess?.window, dayStart) ? item.lastSuccess.collectedAt : -1);
      const attempted = item => item.lastAttempt?.finishedAt ?? item.lastAttempt?.startedAt ?? -1;
      if (!stores.length) return undefined;
      const chosen = stores.reduce((best, item) => collected(item) > collected(best) ? item : best);
      // A later failure in any store is still reported, without discarding the last successful observation.
      const attempt = stores.filter(item => coversDay(item.lastAttempt?.window, dayStart))
        .reduce((best, item) => !best || attempted(item) > attempted(best) ? item : best, null);
      // An attempt for other days says nothing about this one, so it cannot hide a failure that covers it.
      return { ...chosen, lastAttempt: (attempt ?? chosen).lastAttempt };
    };
    return { ...items[0], usage: latest("usage"), costs: latest("costs") };
  });
}

/** No evidence, no rows and a reported zero are three different answers. */
function incentivized(rows) {
  const sum = total((rows ?? []).map(row => count(row.totalTokens)));
  return { observedIncentivizedTokens: sum.value, observedIncentivizedUnknown: sum.unknown,
    observation: !rows ? "not_collected" : rows.length ? "reported" : "no_rows" };
}

/** Provider rows by resource, group, model and tier, with charges kept apart because Costs has no tier or key. */
function providerDay(organization, ledgers, dayStart, at) {
  const lanes = ledgers.flatMap(({ lane, bindings }) => bindings.filter(row => row.organizationId === organization.externalId)
    .map(row => ({ lane, ...row })));
  const usage = evidence("usage", organization, dayStart, at);
  const costs = evidence("costs", organization, dayStart, at);
  const label = text(organization.id);
  const keyLane = row => lanes.find(item => item.projectId === row.project_id && item.apiKeyId === row.api_key_id)?.lane ?? null;
  const projectLane = row => lanes.find(item => item.projectId === row.project_id)?.lane ?? null;
  const configured = organization.groups.map(item => ({ ...item, source: "collector" }));
  const approved = ledgers.flatMap(ledger => ledger.allowances
    .filter(item => item.kind === "token_allowance" && item.organizationId === organization.externalId)
      .map(item => ({ id: item.group, limit: item.nominalTokens, models: item.models, source: "gateway" })));
  const groupOf = model => [...configured, ...approved].find(item => item.models?.includes(model)) ?? null;
  const usageRows = group(usage.rows ?? [], row => [keyLane(row), row.model, row.service_tier]).map(items => {
    const [row] = items;
    const sum = field => total(items.map(item => count(item[field])));
    const value = field => { const result = sum(field); return result.unknown ? null : result.value; };
    const input = value("input_tokens"), output = value("output_tokens");
    return { resource: keyLane(row) ?? "outside_gateway", group: text(groupOf(row.model)?.id), model: text(row.model),
      tier: text(row.service_tier), incentive: ["incentivized", "other"].includes(row.incentive) ? row.incentive : "unknown",
      requests: value("num_model_requests"), inputTokens: input, outputTokens: output, cachedInputTokens: value("input_cached_tokens"),
      totalTokens: input === null || output === null ? null : String(BigInt(input) + BigInt(output)) };
  });
  const modelOf = row => typeof row.line_item === "string" && row.line_item.includes(", ") ? row.line_item.split(", ")[0] : null;
  const charges = group(costs.rows ?? [], row => [row.project_id ?? null, modelOf(row), modelOf(row) ? null : row.line_item ?? null]).map(items => {
    const [row] = items;
    const model = modelOf(row);
    const amount = total(items.map(item => item.amount?.currency?.toLowerCase() === "usd" ? units(item.amount.value) : null), decimal);
    const quantities = total(items.map(item => item.quantity_unit === "tokens" ? count(item.quantity) : null));
    const matching = usage.rows?.filter(item => item.project_id === row.project_id && item.model === model) ?? null;
    const reported = matching?.length ? total(matching.flatMap(item => [count(item.input_tokens), count(item.output_tokens)])) : null;
    const lane = projectLane(row);
    return { resource: lane ?? "outside_gateway", model: text(model), lineItem: model ? null : row.line_item?.slice(0, 200) ?? null,
      lines: items.length, chargeUsd: amount.value, unknownLines: amount.unknown,
      explicitZero: amount.value !== null && !amount.unknown && items.every(item => units(item.amount.value) === 0n),
      chargedQuantityTokens: quantities.unknown ? null : quantities.value,
      // A project total is not a per-request charge. Say whether another key used the same project and model.
      basis: !lane ? "project" : matching?.length && matching.every(item => keyLane(item) === lane) ? "project_used_only_by_gateway" : "project_shared_or_unknown",
      quantityCheck: !model || quantities.unknown || !reported || reported.unknown ? "unknown"
        : quantities.value === reported.value ? "matches_usage" : "differs_from_usage" };
  });
  // Nothing for the day and no gateway lane, such as an organization that is no longer collected.
  const idle = !usage.rows && !costs.rows && !lanes.length;
  return { id: label, externalId: organization.externalId, lanes, idle, usageRows: usage.rows && usageRows, charges: costs.rows && charges,
    totalCharge: costs.rows ? total(costs.rows.map(row => row.amount?.currency?.toLowerCase() === "usd" ? units(row.amount.value) : null), decimal) : null,
    evidence: [usage.view, costs.view],
    allowances: [...configured, ...approved].map(item => {
      const observed = usageRows.filter(row => row.incentive === "incentivized" && groupOf(row.model)?.id === item.id);
      return { kind: "token_allowance", organization: label, group: text(item.id), nominalTokens: String(item.limit), source: item.source,
        ...incentivized(usage.rows && observed) };
    }) };
}

/** One organization of a lane. `ledger.rows` holds only the submissions attributed to it. */
function comparison(ledger, { organization, label, attributed }) {
  // The ledger was read, so a lane without measured submissions has a known zero. An unknown part has no total.
  const sum = field => {
    const measured = ledger.rows.filter(row => row.measured.submissions);
    return measured.some(row => row.measured[field + "Unknown"]) ? null
      : String(measured.reduce((value, row) => value + BigInt(row.measured[field]), 0n));
  };
  const local = { requests: String(ledger.rows.reduce((value, row) => value + row.measured.submissions, 0)),
    inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens") };
  const pending = ledger.rows.reduce((value, row) => value + row.pending.submissions, 0);
  const base = { lane: ledger.lane, organization: label, ledger: local, provider: null, pendingSubmissions: pending };
  if (!attributed) return { ...base, status: "attribution_unknown" };
  if (!organization) return { ...base, status: "organization_not_collected" };
  if (!organization.usageRows) return { ...base, status: "provider_usage_missing" };
  const rows = organization.usageRows.filter(row => row.resource === ledger.lane);
  if (!rows.length) {
    return { ...base, status: local.requests === "0" && !pending ? "no_rows_on_either_side" : "provider_reported_no_rows" };
  }
  const reported = field => { const result = total(rows.map(row => count(row[field]))); return result.unknown ? null : result.value; };
  const provider = { requests: reported("requests"), inputTokens: reported("inputTokens"), outputTokens: reported("outputTokens") };
  const difference = Object.fromEntries(Object.keys(local).map(field =>
    [field, provider[field] === null || local[field] === null ? null : String(BigInt(provider[field]) - BigInt(local[field]))]));
  const values = Object.values(difference);
  return { ...base, provider, difference, status: Object.values(local).includes(null) ? "ledger_usage_incomplete" : values.includes(null) ? "provider_usage_incomplete"
    : values.every(value => value === "0") ? (pending ? "matched_with_pending_submissions" : "matched") : pending ? "differs_with_pending_submissions" : "differs" };
}

/** Pure. `collected` holds raw Collector rows and `ledgers` the result of each gateway store. */
export function buildDailySummary({ dayStart, at, collected, ledgers }) {
  if (!Number.isSafeInteger(dayStart) || dayStart % SUMMARY_DAY_MS || !Number.isSafeInteger(at) || dayStart > at) {
    throw new TypeError("Invalid summary day");
  }
  const end = dayStart + SUMMARY_DAY_MS;
  const available = ledgers.filter(ledger => ledger.state === "read");
  const organizations = newest(collected.organizations ?? [], dayStart).map(item => providerDay(item, available, dayStart, at));
  // Collector label first, then the label in the gateway store. Provider identifiers are never shown.
  const labelOf = (ledger, id) => organizations.find(item => item.externalId === id)?.id ??
    text(ledger.bindings.find(item => item.organizationId === id)?.label);
  const notices = [];
  const notice = (code, subject = null) => notices.push({ code, subject });
  if (collected.unavailableStores) notice("collector_store_unavailable");
  if (!organizations.length) notice("no_collected_organization");
  for (const ledger of ledgers) {
    if (ledger.state === "unavailable") notice("ledger_unavailable", ledger.lane);
    if (ledger.pendingBefore) notice("earlier_submissions_unresolved", ledger.lane);
    if (ledger.retainedBefore) notice("earlier_submissions_retained", ledger.lane);
    if (ledger.coverageGaps) notice("ledger_coverage_gap", ledger.lane);
    if (ledger.rows?.some(row => row.pending.submissions > row.pending.retained)) notice("submissions_unresolved", ledger.lane);
    if (ledger.rows?.some(row => row.pending.retained)) notice("submissions_retained", ledger.lane);
  }
  const comparisons = available.filter(ledger => ledger.provider === "openai").flatMap(ledger =>
    [...new Set([...ledger.bindings, ...ledger.rows].map(item => item.organizationId))].map(id => comparison(
      { ...ledger, rows: ledger.rows.filter(row => row.organizationId === id) },
      { organization: organizations.find(item => item.externalId === id), label: labelOf(ledger, id), attributed: id !== null })));
  for (const item of comparisons) {
    if (!["matched", "matched_with_pending_submissions", "no_rows_on_either_side"].includes(item.status)) {
      notice("usage_" + item.status, [item.lane, item.organization].filter(Boolean).join(" · "));
    }
  }
  for (const item of organizations) {
    if (item.idle) { notice("no_evidence_for_day", item.id); continue; }
    for (const view of item.evidence) for (const reason of view.reasons) notice(view.source + "_" + reason, item.id);
    if (item.charges?.some(row => row.quantityCheck === "differs_from_usage")) notice("charge_quantity_differs_from_usage", item.id);
    if (item.usageRows?.some(row => row.incentive === "incentivized" && !row.group)) notice("incentivized_model_without_group", item.id);
  }
  return {
    version: 1, day: dateLabel(dayStart), window: { start: dayStart, end, timeZone: "UTC", status: at >= end ? "closed" : "open" }, generatedAt: at,
    ledger: ledgers.map(ledger => ({ lane: ledger.lane, provider: ledger.provider, control: ledger.control, state: ledger.state,
      rows: ledger.rows?.map(({ organizationId, ...row }) => ({ ...row, organization: labelOf(ledger, organizationId),
        attribution: ledger.provider !== "openai" ? "not_applicable" : organizationId === null ? "unknown" : "recorded" })) ?? null,
      pendingBefore: ledger.pendingBefore ?? null })),
    provider: organizations.map(item => ({ provider: "openai", organization: item.id, idle: item.idle, usage: item.usageRows, charges: item.charges,
      totalChargeUsd: item.totalCharge?.value ?? null, unknownChargeLines: item.totalCharge?.unknown ?? null, evidence: item.evidence })),
    allowances: [...organizations.filter(item => !item.idle).flatMap(item => item.allowances),
      ...available.flatMap(ledger => ledger.allowances.map(({ models: _models, organizationId, ...item }) => ({ ...item, lane: ledger.lane,
        organization: organizationId ? labelOf(ledger, organizationId) : null })))
        .filter(item => item.kind === "credit_grant" || item.localCapTokens)],
    comparisons, notices,
  };
}

/** Reads the gateway stores side by side. One unreadable store does not hide the others. */
export function readLedgers(root, dayStart, at) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  return SUMMARY_LANES.map(({ store, ...lane }) => {
    if (!existsSync(join(root, store))) return { ...lane, state: "not_provisioned" };
    let raw;
    try {
      raw = new DatabaseSync(protectedGatewayFile(join(root, store)), { readOnly: true });
      raw.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN");
      const db = { all: (sql, args = []) => raw.prepare(sql).all(...args), get: (sql, args = []) => raw.prepare(sql).get(...args) };
      return { ...lane, ...readLedgerDay(db, lane, dayStart, at) };
    } catch {
      return { ...lane, state: "unavailable" };
    } finally {
      raw?.close();
    }
  });
}

/**
 * The report has no credentials or provider identifiers. It sits next to the store the Dashboard already reads.
 * That directory must exist: creating it here would make a later provisioning refuse to start.
 */
export function saveDailySummary(directory, summary) {
  privateGatewayFile(directory, true);
  const folder = join(directory, FOLDER);
  try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  privateGatewayFile(folder, true);
  const file = join(folder, summary.day + ".json");
  // Every run is process 1 of its own container, so a process number is not unique.
  const temporary = join(folder, "." + summary.day + "." + randomUUID() + ".tmp");
  try {
    writeFileSync(temporary, JSON.stringify(summary), { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function readSavedSummary(directory, day = null) {
  const folder = join(directory, FOLDER);
  if (!existsSync(folder)) return { days: [], summary: null };
  privateGatewayFile(folder, true);
  const days = readdirSync(folder).filter(name => name.endsWith(".json") && summaryDay(name.slice(0, -5)) !== null)
    .map(name => name.slice(0, -5)).sort().reverse().slice(0, 62);
  const selected = day ?? days[0];
  return { days, summary: days.includes(selected) ? JSON.parse(readFileSync(privateGatewayFile(join(folder, selected + ".json")), "utf8")) : null };
}
