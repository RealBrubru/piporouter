import { exactOpenRouterEndpoint, exactOpenRouterModel, nanoUsd } from "../../modelCatalog/openRouterCatalog.js";
import { evaluateBudget, rateBudgetUsage } from "../../budget/budget.js";
import { resolveReviewedModel } from "../../../../open-sse/providers/modelCatalog.js";
import { BUDGET_NATIVE_LIVE_EPOCH, BUDGET_NATIVE_LOOPBACK_EPOCH, GEMINI_DEVELOPER_ENDPOINT } from "../../budget/budgetExecutionConstants.js";
import { createAttemptRegistryRepository } from "./attemptRegistryRepo.js";
import { fields, opaqueId, requireValue, textId, timestamp } from "./attemptRegistryState.js";
import { writeReservation } from "./reservationTransaction.js";
import { carriedBudget, retainedSql } from "../../quota/retainedExposure.js";

const LABEL = /^[a-z0-9][a-z0-9_.:-]{0,159}$/i;
const QUANTITIES = ["input", "output", "cachedInput", "cacheWrite", "reasoning"];
const quantitiesFor = provider => provider === "anthropic" ? [...QUANTITIES, "cacheWrite1h"] : QUANTITIES;
const deny = reason => ({ state: "denied", reason });
const exposure = ({ spent, pending }) => BigInt(spent) + BigInt(pending);
const totals = ({ spent, pending }) => ({ spent: String(spent), pending: String(pending) });

/** Internal accounting only. No method returns a transport permit. */
export function createBudgetReservationRepository(db, { now = Date.now, isSubmissionCurrent } = {}) {
  const registry = createAttemptRegistryRepository(db, { now });
  const write = fn => writeReservation(db, fn);
  const policyRow = scopeId => db.get("SELECT * FROM budgetPolicies WHERE scopeId=? ORDER BY sequence DESC LIMIT 1", [scopeId]);
  const tariffRow = (scopeId, provider, model) => db.get(
    "SELECT * FROM budgetTariffs WHERE scopeId=? AND provider=? AND model=? ORDER BY sequence DESC LIMIT 1", [scopeId, provider, model]);
  const commitment = attemptId => db.get("SELECT * FROM budgetCommitments WHERE attemptId=?", [attemptId]);
  const attemptRow = attemptId => db.get(`SELECT a.*, e.barrierCertified, e.closedAt, e.instrumentationVersion, r.receivedAt
    FROM inferenceAttempts a JOIN inferenceCoverageEpochs e ON e.id=a.epochId
    JOIN inferenceRequests r ON r.id=a.requestId WHERE a.id=?`, [attemptId]);
  const latestEventTime = attemptId => db.get(
    "SELECT max(recordedAt) AS at FROM inferenceAttemptEvents WHERE attemptId=?", [attemptId]).at;
  const latestUsage = attemptId => db.get(`SELECT eventId, details FROM inferenceAttemptEvents
    WHERE attemptId=? AND kind='usage' ORDER BY version DESC LIMIT 1`, [attemptId]);
  const pinnedTariff = row => JSON.parse(db.get(`SELECT tariff FROM budgetTariffs
    WHERE scopeId=? AND provider=? AND model=? AND revision=?`, [row.scopeId, row.provider, row.model, row.tariffRevision]).tariff);

  function savePolicy(policy, { expectedRevision } = {}) {
    const keys = ["name", "scopeId", "revision", "currency", "mode", "monthlyLimit", "dailyLimit", "timeZone",
      "eligibleWeekdays", "zeroAdditionalChargesRequired"];
    fields(policy, keys);
    const scopeId = textId(policy.scopeId, LABEL);
    textId(policy.revision, LABEL);
    requireValue(policy.name === undefined || (typeof policy.name === "string" && policy.name.trim() === policy.name &&
      policy.name.length > 0 && policy.name.length <= 80), "invalid_budget_policy");
    const at = timestamp(now());
    requireValue(evaluateBudget({ policy, evaluatedAt: at }).calendar, "invalid_budget_policy");
    const configuration = JSON.stringify(Object.fromEntries(keys.map(key => [key, policy[key]])));
    return write(() => {
      const previous = db.get("SELECT configuration FROM budgetPolicies WHERE scopeId=? AND revision=?", [scopeId, policy.revision]);
      if (previous) {
        requireValue(previous.configuration === configuration, "identity_conflict");
        return { revision: policy.revision, replay: true };
      }
      const active = policyRow(scopeId);
      requireValue(expectedRevision === undefined || (active?.revision ?? null) === expectedRevision, "budget_revision_changed");
      if (active) {
        requireValue(at >= active.savedAt, "invalid_time_order");
        requireValue(JSON.parse(active.configuration).timeZone === policy.timeZone, "budget_time_zone_immutable");
      }
      db.run("INSERT INTO budgetPolicies (scopeId,revision,savedAt,configuration) VALUES (?,?,?,?)", [scopeId, policy.revision, at, configuration]);
      return { revision: policy.revision, replay: false };
    });
  }

  function saveTariff(input, { expectedRevision } = {}) {
    fields(input, ["scopeId", "provider", "model", "revision", "currency", "priceKind", "rates"]);
    const { scopeId, provider, model, revision, currency, priceKind, rates } = input;
    for (const id of [scopeId, provider, revision]) textId(id, LABEL);
    textId(model, provider === "openrouter" ? /^[a-z0-9_.:/-]{1,149}$/ : LABEL);
    if (provider === "openrouter") requireValue(exactOpenRouterModel(model), "invalid_budget_model");
    const quantities = quantitiesFor(provider);
    fields(rates, quantities);
    const tariff = { provider, model, revision, currency, priceKind, rates: Object.fromEntries(quantities.map(key => [key, rates[key]])) };
    const provided = key => Object.hasOwn(rates, key) ? 1 : 0;
    const sample = rateBudgetUsage({ scopeId, provider, model, basis: "estimated", tariff, usage: {
      input: String(provided("input") + provided("cachedInput") + provided("cacheWrite") + provided("cacheWrite1h")),
      cachedInput: String(provided("cachedInput")), cacheWrite: String(provided("cacheWrite")),
      cacheWrite1h: String(provided("cacheWrite1h")),
      output: String(provided("output") + provided("reasoning")), reasoning: String(provided("reasoning")),
    } });
    requireValue(sample.amount !== null, "invalid_budget_tariff");
    const serialized = JSON.stringify(tariff);
    const at = timestamp(now());
    return write(() => {
      const previous = db.get("SELECT tariff FROM budgetTariffs WHERE scopeId=? AND provider=? AND model=? AND revision=?",
        [scopeId, provider, model, revision]);
      if (previous) {
        requireValue(previous.tariff === serialized, "identity_conflict");
        return { revision, replay: true };
      }
      requireValue(policyRow(scopeId), "budget_policy_unavailable");
      const active = tariffRow(scopeId, provider, model);
      requireValue(expectedRevision === undefined || (active?.revision ?? null) === expectedRevision, "budget_revision_changed");
      requireValue(at >= (active?.savedAt ?? 0), "invalid_time_order");
      db.run("INSERT INTO budgetTariffs (scopeId,provider,model,revision,savedAt,tariff) VALUES (?,?,?,?,?,?)", [scopeId, provider, model, revision, at, serialized]);
      return { revision, replay: false };
    });
  }

  function matchesObservedModel(row) {
    const events = db.all(`SELECT details FROM inferenceAttemptEvents WHERE attemptId=?
      AND kind IN ('acknowledge','returned_model') ORDER BY version DESC`, [row.attemptId]);
    const returnedModel = events.map(entry => JSON.parse(entry.details).returnedModel).find(Boolean);
    if (["openrouter", "gemini", "anthropic"].includes(row.provider)) return returnedModel === row.model;
    if (!returnedModel || returnedModel === row.model) return true;
    const epoch = attemptRow(row.attemptId)?.instrumentationVersion;
    return [BUDGET_NATIVE_LIVE_EPOCH, BUDGET_NATIVE_LOOPBACK_EPOCH].includes(epoch) && row.provider === "openai" &&
      resolveReviewedModel(row.provider, returnedModel)?.model === row.model;
  }

  function reportedReceipt(attemptId) {
    const row = db.get(`SELECT details FROM inferenceAttemptEvents WHERE attemptId=? AND kind IN ('acknowledge','finish','usage')
      AND json_extract(details,'$.providerReceipt.generationId') IS NOT NULL ORDER BY version DESC LIMIT 1`, [attemptId]);
    const receipt = row && JSON.parse(row.details).providerReceipt;
    return receipt?.attributable === true && receipt.byok === false ? receipt : null;
  }

  function reportedAmount(attemptId) {
    return nanoUsd(reportedReceipt(attemptId)?.reportedCostUsd);
  }

  function measuredQuote(row, event) {
    const measured = JSON.parse(event.details);
    if (measured.quality !== "measured" || measured.completeness !== "complete") return null;
    if (!matchesObservedModel(row)) return null;
    if (row.provider === "anthropic") {
      const response = db.get("SELECT details FROM inferenceAttemptEvents WHERE attemptId=? AND kind='acknowledge'", [row.attemptId]);
      const receipt = response && JSON.parse(response.details).transportReceipt;
      if (!receipt?.requestId || !receipt.messageId || !receipt.organizationId || !receipt.workspaceId ||
          db.get(`SELECT 1 FROM budgetCommitments b JOIN inferenceAttemptEvents e ON b.attemptId=e.attemptId
            WHERE b.provider='anthropic' AND b.attemptId<>? AND b.state='measured' AND e.kind='acknowledge'
            AND json_extract(e.details,'$.transportReceipt.organizationId')=?
            AND (json_extract(e.details,'$.transportReceipt.requestId')=? OR json_extract(e.details,'$.transportReceipt.messageId')=?)
            LIMIT 1`, [row.attemptId, receipt.organizationId, receipt.requestId, receipt.messageId])) return null;
    }
    const tariff = pinnedTariff(row);
    const { input, cachedInput, cacheWrite, output, reasoning } = tariff.rates;
    // The Registry lacks a separate cache-write count. An unknown subcategory
    // only has no pricing impact when its parent is zero or its rate is equal.
    const cached = measured.cachedInputTokens ?? (measured.inputTokens === "0" || input === cachedInput ? "0" : null);
    const reasoningCount = measured.reasoningTokens ?? (measured.outputTokens === "0" || output === reasoning ? "0" : null);
    const usage = {
      input: measured.inputTokens, output: measured.outputTokens, cachedInput: cached, reasoning: reasoningCount,
      cacheWrite: row.provider === "anthropic" ? measured.cacheWrite5mTokens ?? null
        : (cached === measured.inputTokens || input === cacheWrite) ? "0" : null,
      ...(row.provider === "anthropic" && { cacheWrite1h: measured.cacheWrite1hTokens ?? null }),
    };
    return rateBudgetUsage({ scopeId: row.scopeId, provider: row.provider, model: row.model,
      basis: "measured_at_rate", usage, tariff }).amount;
  }

  function readLedger(scopeId, calendar, tariff) {
    const ledger = { scopeId, period: calendar.period, currency: "USD", tariff,
      monthly: { spent: 0n, pending: 0n }, daily: { day: calendar.day, spent: 0n, pending: 0n } };
    let unresolved = Boolean(db.get(`SELECT 1 FROM budgetCommitments b JOIN inferenceAttemptEvents e
      ON e.attemptId=b.attemptId AND e.kind='usage'
      WHERE b.scopeId=? AND b.state='provider_rejected' LIMIT 1`, [scopeId]));
    const rows = db.all(`SELECT b.*, a.dispatchAt, ${retainedSql("b.attemptId")} AS retained FROM budgetCommitments b JOIN inferenceAttempts a ON a.id=b.attemptId
      WHERE b.scopeId=? AND b.period=? AND b.state NOT IN ('released', 'provider_rejected')`, [scopeId, calendar.period]);
    for (const row of rows) {
      const settled = row.state === "measured";
      const key = settled ? "spent" : "pending";
      let amount = BigInt(settled ? row.measured : row.reserved);
      if (settled && row.provider === "openrouter") {
        const reported = reportedAmount(row.attemptId);
        if (reported === null) unresolved = true;
        else if (BigInt(reported) > amount) amount = BigInt(reported);
      }
      ledger.monthly[key] += amount;
      if (row.day === calendar.day) ledger.daily[key] += amount;
      if (row.state === "reserved" && row.dispatchAt !== null) unresolved = true;
      if (!settled && row.state !== "dispatch_possible") continue;
      const latest = latestUsage(row.attemptId);
      if (settled
        ? latest?.eventId !== row.usageEventId || !matchesObservedModel(row)
        : !row.retained && latest && JSON.parse(latest.details).quality === "measured") {
        unresolved = true;
      }
    }
    // An approved exposure can also belong to the day after its dispatch, and to that day's month.
    const carried = carriedBudget(db, scopeId, calendar);
    ledger.daily.pending += carried.daily;
    ledger.monthly.pending += carried.monthly;
    ledger.monthly = totals(ledger.monthly);
    ledger.daily = { day: calendar.day, ...totals(ledger.daily) };
    // Earlier windows keep their own accounting. Possible dispatch without
    // attribution blocks new commitments instead of consuming both periods,
    // unless the owner approved keeping it as exposure.
    const earlier = db.all(`SELECT b.reserved FROM budgetCommitments b JOIN inferenceAttempts a ON a.id=b.attemptId
      WHERE b.scopeId=? AND b.period<? AND b.state <> 'released'
        AND ((b.state='dispatch_possible' AND NOT ${retainedSql("b.attemptId")}) OR (b.state='reserved' AND a.dispatchAt IS NOT NULL))`, [scopeId, calendar.period]);
    const earlierUncertain = earlier.length ? {
      attempts: earlier.length, reserved: String(earlier.reduce((sum, row) => sum + BigInt(row.reserved), 0n)),
    } : null;
    return { ledger, earlierUncertain,
      blocker: unresolved ? "unsettled_usage_evidence" : earlierUncertain ? "prior_period_unresolved_dispatch" : null };
  }

  function configureDailySubmissionLimit(scopeId, limit) {
    textId(scopeId, LABEL);
    requireValue(limit === null || (Number.isSafeInteger(limit) && limit > 0 && limit <= 100_000), "invalid_daily_submission_limit");
    return write(() => {
      requireValue(policyRow(scopeId), "budget_policy_unavailable");
      if (limit === null) db.run("DELETE FROM kv WHERE scope='budgetDailySubmissionLimits' AND key=?", [scopeId]);
      else db.run(`INSERT INTO kv(scope,key,value) VALUES ('budgetDailySubmissionLimits',?,?)
        ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`, [scopeId, JSON.stringify(limit)]);
    });
  }

  function dailySubmissions(scopeId, day) {
    const config = db.get("SELECT value FROM kv WHERE scope='budgetDailySubmissionLimits' AND key=?", [scopeId]);
    if (!config) return null;
    const limit = JSON.parse(config.value);
    requireValue(Number.isSafeInteger(limit) && limit > 0 && limit <= 100_000, "invalid_daily_submission_limit");
    const used = db.get(`SELECT COUNT(*) AS used FROM budgetCommitments
      WHERE scopeId=? AND day=? AND barrierEventId IS NOT NULL`, [scopeId, day]).used;
    return { day, limit, used };
  }

  function context(scopeId, at, tariff = null) {
    const active = policyRow(scopeId);
    if (!active) return { reason: "budget_policy_unavailable" };
    if (active.savedAt > at) return { reason: "invalid_time_order" };
    const policy = JSON.parse(active.configuration);
    const preview = evaluateBudget({ policy, evaluatedAt: at });
    const { calendar } = preview;
    if (!calendar || policy.zeroAdditionalChargesRequired) return { reason: preview.reasons[0] };
    const latestPeriod = db.get("SELECT period, openedAt FROM budgetPeriods WHERE scopeId=? ORDER BY period DESC LIMIT 1", [scopeId]);
    if (latestPeriod && (latestPeriod.period > calendar.period || latestPeriod.openedAt > at)) return { reason: "invalid_time_order" };
    const latestOpening = db.get("SELECT day, capturedAt FROM budgetDayOpenings WHERE scopeId=? ORDER BY day DESC LIMIT 1", [scopeId]);
    if ((latestOpening && (latestOpening.day > calendar.day || latestOpening.capturedAt > at)) ||
        db.get("SELECT 1 FROM budgetCommitments WHERE scopeId=? AND period=? AND updatedAt>? LIMIT 1",
          [scopeId, calendar.period, at])) return { reason: "invalid_time_order" };
    const { ledger, earlierUncertain, blocker } = readLedger(scopeId, calendar, tariff);
    const saved = db.get("SELECT * FROM budgetDayOpenings WHERE scopeId=? AND day=?", [scopeId, calendar.day]);
    if (saved?.capturedAt > at) return { reason: "invalid_time_order" };
    const opening = saved && { scopeId, currency: policy.currency, period: saved.period, day: saved.day,
      policyRevision: saved.policyRevision, monthly: { spent: saved.spent, pending: saved.pending } };
    return { at, policy, calendar, ledger, earlierUncertain, blocker, saved, opening, submissions: dailySubmissions(scopeId, calendar.day) };
  }

  function assess(ctx, quote) {
    const view = evaluateBudget({ policy: ctx.policy, evaluatedAt: ctx.at, ledger: ctx.ledger, opening: ctx.opening, quote });
    if (ctx.saved && ctx.saved.policyRevision !== ctx.policy.revision) {
      return { ...view, state: "paused", capacity: null, fits: null, reasons: ["policy_changed_since_opening"] };
    }
    if (ctx.saved && ctx.calendar.eligible && (view.daily?.allocation ?? null) !== ctx.saved.allocation) {
      return { ...view, state: "paused", capacity: null, fits: null, reasons: ["opening_allocation_mismatch"] };
    }
    const submissions = ctx.submissions;
    if (submissions && submissions.used >= submissions.limit) {
      return { ...view, state: "limited", fits: false, reasons: ["daily_submission_limit_reached"], submissions };
    }
    return submissions ? { ...view, submissions } : view;
  }

  function openingAt(ctx) {
    const { policy, calendar, ledger } = ctx;
    return { scopeId: policy.scopeId, currency: policy.currency, period: calendar.period,
      day: calendar.day, policyRevision: policy.revision, monthly: ledger.monthly };
  }

  function ensureOpening(ctx) {
    const { at, policy, calendar, ledger } = ctx;
    if (!calendar.eligible || ctx.blocker) return;
    db.run("INSERT INTO budgetPeriods VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING",
      [policy.scopeId, calendar.period, policy.currency, policy.timeZone, at]);
    if (ctx.saved) return;
    ctx.opening = openingAt(ctx);
    const allocation = assess(ctx).daily?.allocation ?? null;
    requireValue(policy.mode === "monthly_only" || allocation !== null, "budget_opening_unavailable");
    db.run("INSERT INTO budgetDayOpenings VALUES (?,?,?,?,?,?,?,?)",
      [policy.scopeId, calendar.period, calendar.day, policy.revision, at, ledger.monthly.spent, ledger.monthly.pending, allocation]);
    ctx.saved = { capturedAt: at, allocation, policyRevision: policy.revision };
  }

  function canUseBudget(attempt) {
    return attempt?.connectionId && attempt.barrierCertified === 1 && attempt.closedAt === null &&
      attempt.state === "prepared" && !db.get("SELECT 1 FROM quotaEnforcementConnections WHERE connectionId=?", [attempt.connectionId]);
  }

  function checkSubmission(input, at) {
    if (!isSubmissionCurrent) return input.bindingRevision === undefined;
    return isSubmissionCurrent(input, at) === true;
  }

  function reserve(input) {
    fields(input, ["attemptId", "scopeId", "model", "tariffRevision", "usage", "bindingRevision", "priceEvidence"]);
    const attemptId = opaqueId(input.attemptId);
    const scopeId = textId(input.scopeId, LABEL);
    const model = textId(input.model, exactOpenRouterModel(input.model) ? /^[a-z0-9_.:/-]{1,149}$/ : LABEL);
    const tariffRevision = textId(input.tariffRevision, LABEL);
    const bindingRevision = input.bindingRevision === undefined ? undefined : opaqueId(input.bindingRevision);
    fields(input.usage, [...QUANTITIES, "cacheWrite1h"]);
    const usage = Object.fromEntries([...QUANTITIES, "cacheWrite1h"].map(key => [key, input.usage[key]]));
    const evidence = input.priceEvidence;
    if (evidence !== undefined) {
      fields(evidence, ["endpoint", "routeRevision", "observedAt", "validUntil"]);
      requireValue((exactOpenRouterEndpoint(evidence.endpoint) || evidence.endpoint === GEMINI_DEVELOPER_ENDPOINT) && LABEL.test(evidence.routeRevision ?? "") &&
        timestamp(evidence.observedAt) < timestamp(evidence.validUntil), "invalid_price_evidence");
    }
    const serialized = JSON.stringify({ scopeId, model, tariffRevision, usage, bindingRevision,
      ...(evidence ? { priceEvidence: evidence } : {}) });
    return write(() => {
      const existing = commitment(attemptId);
      if (existing) {
        requireValue(existing.estimateInput === serialized, "identity_conflict");
        return { state: existing.state, reserved: existing.reserved, replay: true };
      }
      const at = timestamp(now());
      const attempt = attemptRow(attemptId);
      if (!canUseBudget(attempt) || attempt.receivedAt > at) return deny("attempt_unavailable");
      if (["openrouter", "gemini", "anthropic"].includes(attempt.provider) && (!evidence || evidence.observedAt > at || at >= evidence.validUntil)) return deny("price_evidence_unavailable");
      if (!checkSubmission({ scopeId, attempt, model, tariffRevision, bindingRevision }, at)) return deny("submission_changed");
      const row = tariffRow(scopeId, attempt.provider, model);
      if (row?.revision !== tariffRevision || row.savedAt > at) return deny("stale_or_missing_tariff_revision");
      const tariff = JSON.parse(row.tariff);
      const quote = rateBudgetUsage({ scopeId, provider: attempt.provider, model, basis: "estimated", tariff, usage });
      if (quote.amount === null) return deny(quote.reason);
      const ctx = context(scopeId, at, tariff);
      if (ctx.reason || ctx.blocker) return deny(ctx.reason ?? ctx.blocker);
      ensureOpening(ctx);
      const view = assess(ctx, quote);
      if (view.fits !== true) return deny(view.reasons[0]);
      db.run(`INSERT INTO budgetCommitments
        (attemptId,scopeId,period,day,policyRevision,provider,model,tariffRevision,estimateInput,reserved,createdAt,updatedAt,state)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'reserved')`, [attemptId, scopeId, ctx.calendar.period, ctx.calendar.day,
        ctx.policy.revision, attempt.provider, model, tariffRevision, serialized, quote.amount, at, at]);
      return { state: "reserved", reserved: quote.amount, replay: false };
    });
  }

  function arm({ attemptId, eventId } = {}) {
    opaqueId(attemptId);
    opaqueId(eventId);
    const blocked = reason => ({ barrierRecorded: false, reason });
    return write(() => {
      const row = commitment(attemptId);
      if (row?.state !== "reserved") return blocked("reservation_unavailable");
      const at = timestamp(now());
      const attempt = attemptRow(attemptId);
      if (at < row.createdAt || !canUseBudget(attempt)) return blocked("attempt_unavailable");
      const activeTariff = tariffRow(row.scopeId, row.provider, row.model);
      if (activeTariff?.revision !== row.tariffRevision || activeTariff.savedAt > at) return blocked("tariff_changed");
      const ctx = context(row.scopeId, at);
      if (ctx.reason || ctx.blocker) return blocked(ctx.reason ?? ctx.blocker);
      if (ctx.policy.revision !== row.policyRevision) return blocked("policy_changed");
      if (ctx.calendar.day !== row.day || ctx.calendar.period !== row.period) return blocked("budget_window_changed");
      const { bindingRevision, priceEvidence } = JSON.parse(row.estimateInput);
      if (["openrouter", "gemini", "anthropic"].includes(row.provider) && (!priceEvidence || at >= priceEvidence.validUntil)) return blocked("price_evidence_expired");
      if (ctx.submissions && ctx.submissions.used >= ctx.submissions.limit) return blocked("daily_submission_limit_reached");
      if (!checkSubmission({ ...row, attempt, bindingRevision }, at)) return blocked("submission_changed");
      const view = assess(ctx);
      if (view.capacity === null || !ctx.calendar.eligible ||
          exposure(ctx.ledger.monthly) > BigInt(view.monthly.limit) ||
          (view.daily && exposure(ctx.ledger.daily) > BigInt(view.daily.allocation))) return blocked("insufficient_capacity");
      registry.markDispatchPossible({ attemptId, eventId, expectedVersion: attempt.version,
        sentModel: row.model, binding: { status: "unknown" }, occurredAt: at, knownAt: at });
      db.run("UPDATE budgetCommitments SET state='dispatch_possible', barrierEventId=?, updatedAt=? WHERE attemptId=?", [eventId, at, attemptId]);
      return { barrierRecorded: true };
    });
  }

  function settle(input) {
    fields(input, ["attemptId", "attribution"]);
    const attemptId = opaqueId(input.attemptId);
    const { attribution } = input;
    if (attribution != null) {
      fields(attribution, ["day", "usageEventId", "evidenceId"]);
      opaqueId(attribution.usageEventId);
      opaqueId(attribution.evidenceId);
    }
    return write(() => {
      const row = commitment(attemptId);
      requireValue(row, "reservation_unavailable");
      const attempt = attemptRow(attemptId);
      const at = timestamp(now());
      if (at < row.updatedAt || at < latestEventTime(attemptId)) return { state: row.state, reason: "invalid_time_order" };
      if (row.state === "released") return { state: "released" };
      if (row.state === "reserved" && attempt.state === "not_sent" && attempt.dispatchAt === null && attempt.barrierCertified === 1) {
        db.run("UPDATE budgetCommitments SET state='released', updatedAt=? WHERE attemptId=?", [at, attemptId]);
        return { state: "released" };
      }
      if (!row.barrierEventId || !["closed", "uncertain"].includes(attempt.state)) {
        return { state: row.state, reason: "attempt_unresolved" };
      }
      const event = latestUsage(attemptId);
      if (!event || !attribution ||
          attribution.day !== row.day || event.eventId !== attribution.usageEventId) {
        return { state: row.state, reason: "usage_or_attribution_unknown" };
      }
      if (row.usageEventId === event.eventId) requireValue(row.attributionEvidenceId === attribution.evidenceId, "identity_conflict");
      const measured = measuredQuote(row, event);
      if (measured === null) return { state: row.state, reason: "measured_cost_unknown" };
      const reported = row.provider === "openrouter" ? reportedAmount(attemptId) : null;
      if (row.provider === "openrouter" && (reported === null || db.get(`SELECT 1 FROM budgetCommitments other
        JOIN inferenceAttemptEvents e ON e.attemptId=other.attemptId AND e.kind IN ('acknowledge','finish','usage')
        WHERE other.provider='openrouter' AND other.state='measured' AND other.attemptId<>?
        AND json_extract(e.details,'$.providerReceipt.generationId')=? LIMIT 1`,
      [attemptId, reportedReceipt(attemptId)?.generationId]))) {
        return { state: row.state, reason: "provider_cost_unknown_or_duplicate" };
      }
      db.run(`UPDATE budgetCommitments SET state='measured', measured=?, usageEventId=?, attributionEvidenceId=?, updatedAt=? WHERE attemptId=?`,
        [measured, event.eventId, attribution.evidenceId, at, attemptId]);
      return { state: "measured", measured, providerReportedCharge: reported, exceeded: BigInt(measured) > BigInt(row.reserved) || (reported !== null && BigInt(reported) > BigInt(row.reserved)) };
    });
  }

  function diagnostics(ctx) {
    if (ctx.reason) return { state: "paused", capacity: null, reasons: [ctx.reason] };
    const view = assess(ctx);
    const result = { ...view, opening: ctx.saved ? { capturedAt: ctx.saved.capturedAt, allocation: ctx.saved.allocation } : null,
      providerReportedCharge: null, earlierUncertain: ctx.earlierUncertain };
    return ctx.blocker ? { ...result, state: "paused", capacity: null, reasons: [ctx.blocker] } : result;
  }

  function openDay(scopeId) {
    textId(scopeId, LABEL);
    return write(() => {
      const ctx = context(scopeId, timestamp(now()));
      if (!ctx.reason) ensureOpening(ctx);
      return diagnostics(ctx);
    });
  }

  function inspect(scopeId) {
    textId(scopeId, LABEL);
    return (db.readTransaction ?? db.transaction).call(db, () => diagnostics(context(scopeId, timestamp(now()))));
  }

  function inspectSubmission({ scopeId, model, tariffRevision, usage, previewOpening = false, provider = "openai" }) {
    return (db.readTransaction ?? db.transaction).call(db, () => {
      const at = timestamp(now());
      const row = tariffRow(scopeId, provider, model);
      if (row?.revision !== tariffRevision || row.savedAt > at) return diagnostics({ reason: "stale_or_missing_tariff_revision" });
      const tariff = JSON.parse(row.tariff);
      const quote = rateBudgetUsage({ scopeId, provider, model, basis: "estimated", tariff, usage });
      if (quote.reason) return diagnostics(quote);
      const ctx = context(scopeId, at, tariff);
      if (previewOpening && !ctx.reason && !ctx.blocker && !ctx.opening && ctx.calendar.eligible) ctx.opening = openingAt(ctx);
      return { ...((ctx.reason || ctx.blocker) ? diagnostics(ctx) : assess(ctx, quote)), estimatedAmount: quote.amount };
    });
  }

  return { savePolicy, saveTariff, configureDailySubmissionLimit, openDay, inspect, inspectSubmission, reserve, arm, settle };
}
