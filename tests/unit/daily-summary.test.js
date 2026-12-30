import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TABLES, buildCreateTableSql } from "@/lib/db/schema.js";
import { buildDailySummary, readLedgers, readSavedSummary, saveDailySummary, summaryDay } from "@/lib/cost/dailySummary.js";
import { formatDailySummary } from "@/lib/cost/dailySummaryText.js";

const session = vi.hoisted(() => ({ value: { authenticated: true } }));
vi.mock("@/lib/auth/dashboardSession.js", () => ({ dashboardAuthCookieName: () => "c", getDashboardAuthSession: async () => session.value }));

const DAY = 86_400_000, day = Date.UTC(2027, 0, 14), at = day + DAY + 3_600_000, model = "gpt-5.6-luna";
let root;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "daily-summary-")); session.value = { authenticated: true }; });
afterEach(() => { rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs(); });

/** A private store with the real schema. Foreign keys are off so that only the relevant rows are needed. */
function store(name) {
  mkdirSync(join(root, name, "db"), { recursive: true, mode: 0o700 });
  chmodSync(join(root, name), 0o700);
  const file = join(root, name, "db/data.sqlite");
  const raw = new DatabaseSync(file);
  raw.exec("PRAGMA foreign_keys=OFF");
  for (const [table, definition] of Object.entries(TABLES)) raw.exec(buildCreateTableSql(table, definition));
  writeFileSync(join(root, name, "db/.quota-guard-isolated"), "", { mode: 0o600 });
  chmodSync(file, 0o600);
  const insert = (table, row) => raw.prepare(`INSERT INTO ${table}(${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`).run(...Object.values(row));
  return { raw, insert, attempt(id, { provider = "openai", when = day + 1000, state = "closed", usage, receipt, sent = model, connectionId = null } = {}) {
    insert("inferenceRequests", { id: "r" + id, route: "x", receivedAt: when });
    insert("inferenceAttempts", { id, requestId: "r" + id, epochId: "e", provider, connectionId, purpose: "primary", dispatchAt: when, state,
      outcome: state === "closed" ? "completed" : state === "uncertain" ? "timeout" : null, version: 1 });
    [["dispatch", { sentModel: sent }], ["acknowledge", receipt && { providerReceipt: receipt }], ["usage", usage]].forEach(([kind, details], index) => {
      if (details) insert("inferenceAttemptEvents", { attemptId: id, eventId: kind, version: index + 1, kind, state: "closed",
        occurredAt: when, knownAt: when, recordedAt: when, details: JSON.stringify(details) });
    });
  } };
}
const measured = (inputTokens, outputTokens) => ({ quality: "measured", completeness: "complete", inputTokens: String(inputTokens), outputTokens: String(outputTokens) });
function guardStore(entries, prepare = () => {}) {
  const db = store("openai");
  db.insert("quotaOrganizations", { id: "pilot", provider: "openai", externalId: "org_personal", credentialRef: "ref:x", enabled: 0,
    config: JSON.stringify({ groups: [{ id: "lane-group", limit: 10_000_000, models: [model] }] }) });
  db.insert("quotaConnectionBindings", { organizationId: "pilot", connectionId: "c", apiKeyId: "key_gateway", projectId: "proj_gateway", validFrom: 0 });
  db.insert("quotaGuardPolicies", { organizationId: "pilot", groupId: "lane-group", revision: "1", basePolicyDigest: "d", settings: '{"localCap":"1000000"}' });
  entries.forEach(({ usage, state = "measured", when = day + 1000, estimate = "5000", owner = "pilot" }, index) => {
    db.attempt("a" + index, { usage, when, state: state === "dispatch_possible" ? "uncertain" : "closed" });
    db.insert("quotaEnforcementDecisions", { attemptId: "a" + index, organizationId: owner, groupId: "lane-group", unit: "tokens", windowStart: when - when % DAY,
      policyDigest: "d", mode: "quota_guard", guardPolicyRevision: "1", guardEvidenceRevision: "1", submission: JSON.stringify({ estimate: { tokens: estimate } }),
      decidedAt: when, state, ...(state === "measured" ? { measured: "714", usageEventId: "usage", attributionEvidenceId: "x" } : {}) });
  });
  prepare(db);
  db.raw.close();
}
function budgetStore(name, provider, entries, prepare = () => {}) {
  const db = store(name);
  entries.forEach(({ usage, receipt, state = "measured", amount = "0", reserved = "2000000" }, index) => {
    db.attempt("b" + index, { provider, usage, receipt, sent: "vendor/model", connectionId: "c" });
    db.insert("budgetCommitments", { attemptId: "b" + index, scopeId: "s", period: "2027-01", day: "2027-01-14", policyRevision: "1", provider, model: "vendor/model",
      tariffRevision: "1", estimateInput: "{}", reserved, createdAt: day, updatedAt: day, state, ...(state !== "released" ? { barrierEventId: "dispatch" } : {}),
      ...(state === "measured" ? { measured: amount, usageEventId: "usage", attributionEvidenceId: "x" } : {}) });
  });
  prepare(db);
  db.raw.close();
}

const seconds = { start: day / 1000 - 86400, end: at / 1000 };
const usageRow = (extra = {}) => ({ model, service_tier: "incentivized-tier", incentive: "incentivized", project_id: "proj_gateway", api_key_id: "key_gateway",
  input_tokens: 702, output_tokens: 12, input_cached_tokens: 0, num_model_requests: 1, ...extra });
const costRow = (kind, quantity, value = "0", extra = {}) => ({ line_item: `${model}, ${kind}`, project_id: "proj_gateway", quantity, quantity_unit: "tokens",
  amount: value === null ? null : { value, currency: "usd" }, ...extra });
const observed = (rows, { window = seconds, collectedAt = window.end * 1000, collectionId = "now", last = "now", outcome = "success" } = {}) => ({
  data: rows && JSON.stringify({ rows, window, dataAsOf: null }), collectedAt: rows && collectedAt, collectionId: rows && collectionId,
  lastAttempt: { outcome, window }, lastSuccess: { collectionId: last, window, collectedAt } });
const organization = (usage, costs, extra = {}) => ({ id: "personal", externalId: "org_personal", groups: [], usage, costs, ...extra });
const build = (organizations, options = {}) => buildDailySummary({ dayStart: day, at, collected: { organizations, unavailableStores: 0 }, ledgers: readLedgers(root, day, at), ...options });
const codes = summary => summary.notices.map(item => item.code);
const lane = (summary, name) => summary.ledger.find(item => item.lane === name);

describe("daily summary", () => {
  it("closes a day where the ledger, the usage and an explicit zero charge agree", () => {
    guardStore([{ usage: measured(702, 12) }]);
    const summary = build([organization(observed([usageRow(), usageRow({ model: "gpt-other", project_id: "proj_other", api_key_id: "key_other", input_tokens: 100 })]),
      observed([costRow("input", 702), costRow("output", 12)]))]);
    expect(summary.window.status).toBe("closed");
    expect(lane(summary, "openai").rows[0]).toMatchObject({ model, measured: { inputTokens: "702", outputTokens: "12", totalTokens: "714" },
      calculatedCostUsd: null, reportedChargeUsd: null, reportedChargeUnknown: 1 });
    expect(summary.comparisons).toMatchObject([{ lane: "openai", status: "matched" }]);
    const [provider] = summary.provider;
    expect(provider.usage).toMatchObject([{ resource: "openai", tier: "incentivized-tier", group: "lane-group", totalTokens: "714" },
      { resource: "outside_gateway", model: "gpt-other", group: null }]);
    expect(provider.charges).toEqual([expect.objectContaining({ resource: "openai", chargeUsd: "0", explicitZero: true,
      basis: "project_used_only_by_gateway", quantityCheck: "matches_usage" })]);
    expect(provider.evidence.map(item => [item.state, item.providerCompleteness])).toEqual([["collected_after_close", "unknown"], ["collected_after_close", "unknown"]]);
    expect(summary.allowances).toContainEqual(expect.objectContaining({ group: "lane-group", nominalTokens: "10000000", observedIncentivizedTokens: "714" }));
    expect(JSON.stringify(summary)).not.toMatch(/proj_|key_|org_personal/);
  });

  it("keeps an absent or empty charge, and a missing day, as unknown instead of zero", () => {
    guardStore([{ usage: measured(702, 12) }]);
    for (const costs of [observed(null), observed([]), observed([costRow("input", 702, null)])]) {
      const summary = build([organization(observed([usageRow()]), costs)]);
      expect(summary.provider[0].totalChargeUsd).toBeNull();
      expect(summary.provider[0].charges?.some(row => row.explicitZero) ?? false).toBe(false);
      expect(formatDailySummary(summary)).not.toContain("USD 0");
    }
    const missing = build([organization(observed(null), undefined)]);
    expect(missing.provider[0]).toMatchObject({ usage: null, charges: null, totalChargeUsd: null });
    expect(missing.comparisons[0]).toMatchObject({ status: "provider_usage_missing", provider: null });
    expect(codes(missing)).toEqual(expect.arrayContaining(["usage_day_not_reported", "costs_never_collected"]));
  });

  it("marks a partial total, adjustments and charged quantities that lag behind usage", () => {
    guardStore([{ usage: measured(702, 12) }]);
    const summary = build([organization(observed([usageRow()]), observed([costRow("input", 600, "0.0001"), costRow("output", 12, "-0.00004"), costRow("cached input", 0, null)]))]);
    expect(summary.provider[0].charges[0]).toMatchObject({ chargeUsd: "0.00006", unknownLines: 1, explicitZero: false, quantityCheck: "differs_from_usage" });
    expect(codes(summary)).toContain("charge_quantity_differs_from_usage");
    expect(formatDailySummary(summary)).toContain("USD 0.00006 (partial, 1 unknown)");
  });

  it("reports pending submissions as reservations and never as usage, without changing the ledger", () => {
    guardStore([{ usage: measured(702, 12) }, { state: "dispatch_possible" }, { state: "dispatch_possible", when: day - 1000 }]);
    const file = join(root, "openai/db/data.sqlite"), before = readFileSync(file);
    // The aggregate would explain the pending submission. It still does not settle it.
    const summary = build([organization(observed([usageRow({ input_tokens: 1702, num_model_requests: 2 })]), observed(null))]);
    expect(lane(summary, "openai")).toMatchObject({ pendingBefore: 1, rows: [{ submissions: 2, measured: { submissions: 1, totalTokens: "714" },
      pending: { submissions: 1, retained: 0, estimatedTokens: "5000" } }] });
    expect(summary.comparisons[0]).toMatchObject({ status: "differs_with_pending_submissions", difference: { requests: "1", inputTokens: "1000", outputTokens: "0" } });
    expect(codes(summary)).toEqual(expect.arrayContaining(["submissions_unresolved", "earlier_submissions_unresolved"]));
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("separates calculated cost, reported charge and reservations in the budget lanes", () => {
    budgetStore("protected", "openrouter", [
      { usage: measured(10, 5), amount: "1500", receipt: { attributable: true, reportedCostUsd: "1.239e-8" } },
      { usage: measured(20, 5), amount: "2500" },
      { state: "dispatch_possible", receipt: { attributable: true, reportedCostUsd: "0.5" } }, { state: "released" }]);
    const summary = build([]);
    expect(lane(summary, "openrouter").rows).toEqual([expect.objectContaining({ submissions: 4, settled: 2, releasedOrRejected: 1, calculatedCostUsd: "0.000004", calculatedCostUnknown: 1,
      reportedChargeUsd: "0.50000001239", reportedChargeUnknown: 1, pending: { submissions: 1, retained: 0, reservedUsd: "0.002", reservedUsdUnknown: 0 } })]);
    expect(lane(summary, "openai").state).toBe("not_provisioned");
    expect(codes(summary)).toContain("no_collected_organization");
  });

  it("shows a credit grant as a declaration, with the organization still uncollected", () => {
    budgetStore("openai-credits", "openai", [{ usage: measured(10, 5), amount: "1500" }], db => {
      const kv = (scope, key, value) => db.insert("kv", { scope, key, value: JSON.stringify(value) });
      kv("budgetExecutionPilot", "listener", { connectionIds: ["c"], credits: { scopeId: "s" } });
      kv("openAiCreditResources", "c", { organizationId: "org_second", projectId: "p", apiKeyId: "k" });
      kv("openAiCreditAuthorizations", "c", { grantStartsAt: day, observedBalanceNanoUsd: "5000000000", limitNanoUsd: "1000000000", declaredExpiresAt: null, validUntil: at + 1 });
    });
    const summary = build([organization(observed([]), observed([]))]);
    expect(summary.allowances).toContainEqual(expect.objectContaining({ kind: "credit_grant", declaredBalanceUsd: "5", approvedLimitUsd: "1",
      usedOrReservedUsd: "0.0000015", declaredExpiry: null, providerBalanceUsd: null }));
    expect(summary.comparisons).toMatchObject([{ lane: "openai-credits", status: "organization_not_collected" }]);
  });

  it("shows a local budget without inventing a balance or an expiry", () => {
    budgetStore("openai-credits", "openai", [{ usage: measured(10, 5), amount: "1500" }], db => {
      const kv = (scope, key, value) => db.insert("kv", { scope, key, value: JSON.stringify(value) });
      kv("budgetExecutionPilot", "listener", { connectionIds: ["c"], credits: { scopeId: "s" } });
      kv("openAiCreditAuthorizations", "c", { source: "local_budget", budgetStartsAt: day, limitNanoUsd: "90000000000", validUntil: at + 1 });
    });
    expect(build([]).allowances).toContainEqual(expect.objectContaining({ kind: "credit_grant", source: "local_budget", declaredBalanceUsd: null,
      approvedLimitUsd: "90", usedOrReservedUsd: "0.0000015", declaredExpiry: null, providerBalanceUsd: null }));
  });

  it("shows stale, failed and omitted evidence, and an open day as preliminary", () => {
    guardStore([]);
    const noon = { start: day / 1000, end: day / 1000 + 43_200 };
    const open = build([organization(observed([usageRow()], { window: noon, outcome: "error" }), observed([], { last: "later" }))], { at: day + 50_000_000 });
    expect(open.window.status).toBe("open");
    expect(open.provider[0].evidence).toMatchObject([{ state: "partial_day", observedThrough: day + 43_200_000, reasons: ["last_collection_failed"] },
      { state: "missing", collectedAt: null, reasons: ["observation_invalid"] }]);
    const closed = build([organization(observed([usageRow()], { last: "later" }), observed([]))]);
    expect(closed.provider[0].evidence[0]).toMatchObject({ state: "missing", reasons: ["omitted_by_later_collection"] });
  });

  it("lets the latest collection of the day decide between stores, even when it omitted or broke the bucket", () => {
    guardStore([{ usage: measured(702, 12) }]);
    const early = { ...seconds, end: seconds.end - 1800 };
    const old = organization(observed([usageRow()], { window: early }), observed([costRow("input", 714)], { window: early }));
    const usageOf = (...stores) => build(stores).provider[0];
    const outcomes = [
      [observed([usageRow({ input_tokens: 1 })], { collectedAt: early.end * 1000 - 1, last: "later" }), "omitted_by_later_collection"],
      [observed(null), "day_not_reported"],
      [{ ...observed([]), data: "{broken" }, "observation_invalid"],
    ].map(([usage, reason]) => [{ ...usage, lastSuccess: { ...usage.lastSuccess, collectedAt: seconds.end * 1000 } }, reason]);
    for (const [usage, reason] of outcomes) {
      for (const stores of [[old, organization(usage)], [organization(usage), old]]) {
        const provider = usageOf(...stores);
        expect(provider).toMatchObject({ usage: null, evidence: [{ state: "missing", reasons: [reason] }, { state: "collected_after_close" }] });
      }
    }
    // A later success that does not cover this day says nothing about it.
    const nextDay = { start: seconds.end, end: seconds.end + 60 };
    const elsewhere = organization({ ...observed(null, { window: nextDay }) });
    expect(usageOf(old, elsewhere).usage[0]).toMatchObject({ inputTokens: "702" });
    // A later failure keeps the last successful observation and is reported.
    const failed = observed(null, { outcome: "error" });
    const attempt = { ...failed.lastAttempt, finishedAt: seconds.end * 1000 };
    const failure = organization({ ...failed, lastAttempt: attempt, lastSuccess: null });
    // The store that holds the bucket has since collected only later days. That attempt must not hide the failure.
    const movedOn = organization({ ...old.usage, lastAttempt: { outcome: "success", window: nextDay, finishedAt: at },
      lastSuccess: { collectionId: "next", window: nextDay, collectedAt: at } }, old.costs);
    for (const stores of [[old, failure], [movedOn, failure], [failure, movedOn]]) {
      expect(usageOf(...stores)).toMatchObject({ usage: [{ inputTokens: "702" }], evidence: [{ reasons: ["last_collection_failed"] }, {}] });
    }
  });

  it("flags partial tokens and reservations, and compares only complete ledger usage", () => {
    guardStore([{ usage: measured(702, 12) }, { usage: { quality: "measured", completeness: "complete", inputTokens: "100" } },
      { state: "dispatch_possible" }, { state: "dispatch_possible", estimate: null },
      { state: "dispatch_possible", usage: { quality: "estimated", inputTokens: "9" }, estimate: "7" }]);
    budgetStore("protected", "openrouter", [{ state: "dispatch_possible" }, { state: "dispatch_possible", reserved: "invalid" }]);
    const summary = build([organization(observed([usageRow({ input_tokens: 802, num_model_requests: 2 })]), observed(null))]);
    expect(lane(summary, "openai").rows[0]).toMatchObject({
      measured: { inputTokens: "802", inputTokensUnknown: 0, outputTokens: "12", outputTokensUnknown: 1, totalTokens: null },
      estimated: { inputTokens: "9", outputTokens: null, outputTokensUnknown: 1 },
      pending: { submissions: 3, retained: 0, estimatedTokens: "5007", estimatedTokensUnknown: 1 } });
    expect(lane(summary, "openrouter").rows[0].pending).toEqual({ submissions: 2, retained: 0, reservedUsd: "0.002", reservedUsdUnknown: 1 });
    expect(summary.comparisons[0]).toMatchObject({ status: "ledger_usage_incomplete", ledger: { outputTokens: null }, difference: { outputTokens: null } });
    const text = formatDailySummary(summary);
    for (const line of ["802 in + 12 (partial, 1 unknown) out", "5,007 (partial, 1 unknown) estimated tokens", "USD 0.002 (partial, 1 unknown)"]) expect(text).toContain(line);
  });

  it("shows usage measured on a pending submission without settling it", () => {
    const partial = { quality: "measured", completeness: "partial", inputTokens: "50", outputTokens: null };
    guardStore([{ usage: measured(702, 12) }, { usage: measured(100, 5), state: "dispatch_possible" }]);
    const rows = [usageRow({ input_tokens: 802, output_tokens: 17, num_model_requests: 2 })];
    const summary = build([organization(observed(rows), observed(null))]);
    expect(lane(summary, "openai").rows[0]).toMatchObject({ submissions: 2, settled: 1, measured: { submissions: 2, totalTokens: "819" },
      pending: { submissions: 1, retained: 0, estimatedTokens: "5000" }, releasedOrRejected: 0 });
    expect(summary.comparisons[0]).toMatchObject({ status: "matched_with_pending_submissions", pendingSubmissions: 1 });
    expect(codes(summary)).toContain("submissions_unresolved");
    expect(formatDailySummary(summary)).toContain("802 in + 17 out, including submissions not settled");
    rmSync(join(root, "openai"), { recursive: true });
    guardStore([{ usage: measured(702, 12) }, { usage: partial, state: "dispatch_possible" }]);
    const interrupted = build([organization(observed(rows), observed(null))]);
    expect(lane(interrupted, "openai").rows[0].measured).toMatchObject({ inputTokens: "752", inputTokensUnknown: 1, outputTokens: "12", outputTokensUnknown: 1, totalTokens: null });
    expect(interrupted.comparisons[0].status).toBe("ledger_usage_incomplete");
  });

  it("reports a coverage gap on every day that it spans, and on no other", () => {
    const gap = (gapAt, closedAt) => {
      rmSync(join(root, "openai"), { recursive: true, force: true });
      guardStore([], db => db.insert("inferenceCoverageEpochs", { id: "e", instanceId: "i", instrumentationVersion: "1", route: "r", operation: "o", transport: "t",
        barrierCertified: 1, openedAt: gapAt, gapAt, closedAt, gapReason: "owner_exit" }));
      return codes(build([])).includes("ledger_coverage_gap");
    };
    expect([gap(day - DAY, day + 2 * DAY), gap(day - DAY, day + 1), gap(day + 1, day + 1), gap(day, day)]).toEqual([true, true, true, true]);
    expect([gap(day - DAY, day), gap(day - DAY, day - 1), gap(day + DAY, day + DAY)]).toEqual([false, false, false]);
  });

  it("reconciles every organization of a lane by itself, with its own cap, and keeps unknown attribution apart", () => {
    guardStore([{ usage: measured(10, 5) }, { usage: measured(20, 5), owner: "second" }, { usage: measured(1, 1), owner: "gone" }], db => {
      db.insert("quotaOrganizations", { id: "second", provider: "openai", externalId: "org_second", credentialRef: "ref:y", enabled: 0,
        config: JSON.stringify({ groups: [{ id: "lane-group", limit: 1_000_000, models: [model] }] }) });
      db.insert("quotaConnectionBindings", { organizationId: "second", connectionId: "d", apiKeyId: "key_second", projectId: "proj_second", validFrom: 0 });
      db.insert("quotaGuardPolicies", { organizationId: "second", groupId: "lane-group", revision: "1", basePolicyDigest: "d", settings: '{"localCap":"300"}' });
    });
    const first = organization(observed([usageRow({ input_tokens: 10, output_tokens: 5 })]), observed(null));
    const other = organization(observed([usageRow({ project_id: "proj_second", api_key_id: "key_second", input_tokens: 21, output_tokens: 5 })]), observed(null),
      { id: "work", externalId: "org_second" });
    const summary = build([first, other]);
    expect(summary.comparisons).toMatchObject([{ organization: "personal", status: "matched", ledger: { requests: "1", inputTokens: "10" } },
      { organization: "work", status: "differs", difference: { requests: "0", inputTokens: "1", outputTokens: "0" } },
      { organization: null, status: "attribution_unknown", ledger: { requests: "1", inputTokens: "1" }, provider: null }]);
    expect(lane(summary, "openai").rows.map(row => [row.organization, row.attribution])).toEqual([["personal", "recorded"], ["work", "recorded"], [null, "unknown"]]);
    expect(summary.allowances.filter(item => item.localCapTokens).map(item => [item.organization, item.localCapTokens])).toEqual([["personal", "1000000"], ["work", "300"]]);
    expect(summary.allowances.filter(item => item.source).map(item => [item.organization, item.nominalTokens, item.observedIncentivizedTokens]))
      .toEqual([["personal", "10000000", "15"], ["work", "1000000", "26"]]);
    // Without a Collector the label comes from the gateway store, and the other organization is not affected.
    expect(build([first]).comparisons).toMatchObject([{ status: "matched" }, { organization: "second", status: "organization_not_collected" }, {}]);
    expect(JSON.stringify(summary)).not.toMatch(/proj_|key_|org_/);
    expect(formatDailySummary(summary)).toContain("openai · organization not attributed · " + model);
  });

  it("tells apart missing evidence, no reported rows and a reported zero", () => {
    guardStore([]);
    const zero = usageRow({ input_tokens: 0, output_tokens: 0, num_model_requests: 0 });
    const cases = [[observed(null), null, "not_collected", null, "provider_usage_missing", "usage not collected"],
      [observed([]), [], "no_rows", null, "no_rows_on_either_side", "no usage rows reported"],
      [observed([zero]), [expect.objectContaining({ totalTokens: "0" })], "reported", "0", "matched", "reported incentivized 0"]];
    for (const [usage, rows, observation, tokens, status, text] of cases) {
      const summary = build([organization(usage, observed([]))]);
      expect(summary.provider[0].usage).toEqual(rows);
      expect(summary.allowances[0]).toMatchObject({ observation, observedIncentivizedTokens: tokens });
      expect(summary.comparisons[0]).toMatchObject({ status, ledger: { requests: "0", inputTokens: "0", outputTokens: "0" } });
      expect(formatDailySummary(summary)).toContain(text);
    }
    rmSync(join(root, "openai"), { recursive: true });
    guardStore([{ usage: measured(702, 12) }]);
    expect(build([organization(observed([]), observed([]))]).comparisons[0].status).toBe("provider_reported_no_rows");
  });

  it("hides neither an unreadable ledger nor an unavailable Collector store", () => {
    guardStore([{ usage: measured(702, 12) }]);
    chmodSync(join(root, "openai/db/data.sqlite"), 0o644);
    const summary = build([], { collected: { organizations: [], unavailableStores: 1 } });
    expect(lane(summary, "openai")).toMatchObject({ state: "unavailable", rows: null });
    expect(codes(summary)).toEqual(expect.arrayContaining(["ledger_unavailable", "collector_store_unavailable"]));
  });

  it("saves private reports and serves them only to a local administrator", async () => {
    // Before provisioning nothing is created, because ./manage provision requires that the directory is absent.
    expect(() => saveDailySummary(join(root, "protected"), build([]))).toThrow("ENOENT");
    expect(existsSync(join(root, "protected"))).toBe(false);
    mkdirSync(join(root, "protected"), { mode: 0o700 });
    const { GET } = await import("@/app/api/budgets/summary/route.js");
    const get = query => GET({ url: "http://x/api/budgets/summary" + query, cookies: { get: () => undefined } });
    expect((await get("")).status).toBe(404);
    vi.stubEnv("PIPOROUTER_PROTECTED_READ_DIR", join(root, "protected"));
    expect(await (await get("")).json()).toEqual({ days: [], summary: null });
    const summary = build([]);
    saveDailySummary(join(root, "protected"), { ...summary, day: "2027-01-13" });
    saveDailySummary(join(root, "protected"), summary);
    expect(readdirSync(join(root, "protected/daily-summary")).sort()).toEqual(["2027-01-13.json", "2027-01-14.json"]);
    // Another run of the same day left its own temporary file. It is neither reused nor listed.
    writeFileSync(join(root, "protected/daily-summary", `.2027-01-14.${process.pid}.tmp`), "{partial", { mode: 0o600 });
    saveDailySummary(join(root, "protected"), summary);
    expect(readFileSync(join(root, "protected/daily-summary", `.2027-01-14.${process.pid}.tmp`), "utf8")).toBe("{partial");
    expect(statSync(join(root, "protected/daily-summary/2027-01-14.json")).mode & 0o777).toBe(0o600);
    expect(await (await get("")).json()).toMatchObject({ days: ["2027-01-14", "2027-01-13"], summary: { day: "2027-01-14" } });
    expect((await (await get("?day=2027-01-13")).json()).summary.day).toBe("2027-01-13");
    expect((await get("?day=../../x")).status).toBe(400);
    session.value = { authenticated: true, oidc: true };
    expect((await get("")).status).toBe(403);
    session.value = null;
    expect((await get("")).status).toBe(401);
    expect(readSavedSummary(join(root, "protected"), "2026-01-01").summary).toBeNull();
    expect(summaryDay("2027-02-30")).toBeNull();
  });

  it("collects one day from a declared store and rejects a future day", () => {
    const db = store("collector");
    db.insert("quotaOrganizations", { id: "personal", provider: "openai", externalId: "org_personal", credentialRef: "ref:secret-name", enabled: 1,
      config: JSON.stringify({ groups: [], oidcReaders: [{ issuer: "private", subject: "reader" }] }) });
    const scope = '["1d",["api_key_id","model","project_id","service_tier"],{}]';
    db.insert("quotaCollectionState", { organizationId: "personal", source: "usage", scope, lastAttempt: "{}", lastSuccess: null });
    db.insert("quotaBuckets", { organizationId: "personal", source: "usage", scope, bucketStart: day / 1000, bucketEnd: day / 1000 + 86400, collectionId: "x", collectedAt: at, data: '{"rows":[]}' });
    // The provider can end the bucket of the current day at the collection time.
    const partial = observed([usageRow()], { window: { start: day / 1000 + 86400, end: at / 1000 } });
    db.insert("quotaBuckets", { organizationId: "personal", source: "usage", scope, bucketStart: day / 1000 + 86400, bucketEnd: at / 1000, collectionId: "now", collectedAt: at, data: partial.data });
    db.raw.close();
    const code = `import sys, json; sys.dont_write_bytecode=True; sys.path.insert(0, sys.argv[1]); import summary
now=${at / 1000}
def refused(text):
    try: summary.day_start(text, now)
    except ValueError: return True
print(json.dumps([summary.day_start("", now), summary.day_start("today", now), refused("2027-01-16"), refused("2027-1-1"),
  summary.collect({"conventionalStores": [sys.argv[2], "/nonexistent/data.sqlite"]}, summary.day_start("2027-01-14", now)),
  summary.collect({"conventionalStores": [sys.argv[2]]}, summary.day_start("today", now))]))`;
    const [latest, current, future, malformed, collected, today] = JSON.parse(execFileSync("python3",
      ["-c", code, resolve("..", "scripts/openai-daily"), join(root, "collector/db/data.sqlite")], { env: { ...process.env, HOME: root }, encoding: "utf8" }));
    expect([latest, current, future, malformed]).toEqual([day / 1000, day / 1000 + 86400, true, true]);
    expect(collected).toMatchObject({ dayStart: day, unavailableStores: 1, organizations: [{ id: "personal", usage: { data: '{"rows":[]}', lastSuccess: null } }] });
    guardStore([]);
    const [preliminary] = buildDailySummary({ dayStart: today.dayStart, at, collected: today, ledgers: readLedgers(root, today.dayStart, at) }).provider;
    expect(preliminary).toMatchObject({ usage: [{ inputTokens: "702" }], evidence: [{ state: "partial_day", observedThrough: at }, {}] });
    expect(JSON.stringify(collected)).not.toMatch(/reader|secret-name/);
  });
});
