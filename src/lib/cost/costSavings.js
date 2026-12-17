import { decimalBudgetRate, rateBudgetUsage } from "../budget/budget.js";
import { exactDecimal } from "../quota/reconciliation.js";

export const COST_DAY_MS = 86_400_000;
const SCALE = 9;
const integer = value => typeof value === "string" && /^-?(?:0|[1-9]\d{0,59})$/.test(value);
const sameScope = (left, right) => left?.organizationId === right.organizationId &&
  left.dayStart === right.dayStart && left.currency === "USD";

/** Decode the decimal text that survived collection. Reject values below nano-USD precision. */
export function reportedNanoUsd(text) {
  const match = typeof text === "string" && text.length <= 80 && /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) return null;
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  const offset = Number(exponent) - fraction.length + SCALE;
  if (!Number.isSafeInteger(offset) || Math.abs(offset) > 110) return null;
  const digits = whole + fraction;
  if (offset < 0 && /[1-9]/.test(digits.slice(offset))) return null;
  const nanos = offset < 0 ? digits.slice(0, offset) : digits + "0".repeat(offset);
  return (sign ? -1n : 1n) * exactDecimal(nanos || "0", 0, "reported charge");
}

function rated(scope, attempt, tariff, basis) {
  if (!tariff || !tariff.source || !tariff.revision) return { reason: "missing_tariff" };
  const currentReference = tariff.basis === "current_reference";
  if (!["current_reference", "historical"].includes(tariff.basis) || (currentReference && basis === "measured_at_rate")) {
    return { reason: "incompatible_tariff_basis" };
  }
  if (!currentReference && (!Number.isSafeInteger(tariff.effectiveFrom) || tariff.effectiveFrom > attempt.window.start ||
      !Number.isSafeInteger(tariff.effectiveTo) || tariff.effectiveTo < attempt.window.end)) return { reason: "tariff_outside_window" };
  if (tariff.currency !== "USD" || tariff.provider !== "openai" || tariff.model !== attempt.model ||
      (Object.hasOwn(tariff, "organizationId") && tariff.organizationId !== scope.organizationId) ||
      (!currentReference && tariff.organizationId !== scope.organizationId)) return { reason: "incompatible_tariff" };
  const usage = attempt.usage;
  const sameRate = (left, right) => {
    const a = decimalBudgetRate(tariff.rates?.[left]);
    return a !== null && a === decimalBudgetRate(tariff.rates?.[right]);
  };
  const cachedInput = usage.cachedInputTokens ?? (usage.inputTokens === "0" || sameRate("input", "cachedInput") ? "0" : null);
  const reasoning = usage.reasoningTokens ?? (usage.outputTokens === "0" || sameRate("output", "reasoning") ? "0" : null);
  const cacheWrite = usage.cacheWriteTokens ??
    (usage.inputTokens === cachedInput || sameRate("input", "cacheWrite") ? "0" : null);
  const quote = rateBudgetUsage({ scopeId: scope.organizationId, provider: "openai", model: attempt.model, basis, tariff,
    usage: { input: usage.inputTokens, output: usage.outputTokens, cachedInput, cacheWrite, reasoning } });
  return { amount: quote.amount, reason: quote.reason, tariff: { model: attempt.model, source: tariff.source,
    revision: tariff.revision, basis: tariff.basis, priceKind: tariff.priceKind,
    ...(tariff.verifiedOn ? { verifiedOn: tariff.verifiedOn, sourceUrl: tariff.sourceUrl } : {}) } };
}

function summarize(rows) {
  let total = null;
  const tariffs = new Map();
  const reasons = new Set();
  let priced = 0;
  for (const row of rows) {
    if (row.amount == null) { reasons.add(row.reason ?? "unknown_price"); continue; }
    priced++;
    total = (total ?? 0n) + BigInt(row.amount);
    tariffs.set(JSON.stringify(row.tariff), row.tariff);
  }
  return { amountNanoUsd: total?.toString() ?? null, priced, records: rows.length,
    coverage: priced === 0 ? "unknown" : priced === rows.length ? "complete" : "partial",
    tariffs: [...tariffs.values()], reasons: !rows.length ? ["no_usage_for_indicator"] : [...reasons] };
}

function summarizeCharges(report) {
  const rows = report?.rows ?? [];
  let total = null;
  let known = 0;
  let hasNonzeroLine = false;
  const reasons = new Set(report?.reasons);
  for (const row of rows) {
    if (typeof row?.amount?.currency !== "string" || row.amount.currency.toUpperCase() !== "USD") {
      reasons.add(row?.amount?.currency ? "currency_not_usd" : "missing_reported_amount");
      continue;
    }
    const amount = reportedNanoUsd(row.amount.value);
    if (amount === null) { reasons.add("unsupported_reported_precision"); continue; }
    known++;
    hasNonzeroLine ||= amount !== 0n;
    total = (total ?? 0n) + amount;
  }
  if (!rows.length) reasons.add(report?.observationId ? "empty_cost_bucket" : "cost_observation_missing");
  return { amountNanoUsd: total?.toString() ?? null, known, lines: rows.length, explicitZero: known > 0 && !hasNonzeroLine,
    coverage: known === 0 ? "unknown" : known === rows.length && report.complete ? "complete" : "partial",
    reasons: [...reasons] };
}

function compare(reference, charges, subscription, attempts, coverage, proof, report, scope) {
  const references = new Map(attempts.map(attempt => [attempt.id, attempt.version]));
  const matches = Array.isArray(proof?.attempts) && proof.attempts.length === attempts.length &&
    new Set(proof.attempts.map(attempt => attempt.id)).size === attempts.length &&
    proof.attempts.every(attempt => references.has(attempt.id) && references.get(attempt.id) === attempt.version);
  const reasons = [];
  if (coverage !== "complete" || attempts.some(attempt => attempt.binding !== "confirmed")) reasons.push("consumption_population_incomplete");
  if (charges.coverage !== "complete") reasons.push("charges_incomplete");
  if (!sameScope(proof, scope) || !proof?.evidenceId || !report?.observationId || proof.observationId !== report.observationId ||
      proof.apiChargesOnly !== true || proof.externalUsage !== "excluded" || !matches) reasons.push("charge_attribution_unproven");
  const comparable = !reasons.length && reference.coverage === "complete";
  const api = comparable ? BigInt(reference.amountNanoUsd) - BigInt(charges.amountNanoUsd) : null;
  const fixedKnown = sameScope(subscription, scope) && subscription?.evidenceId && subscription.separateFromCharges === true &&
    integer(subscription.amountNanoUsd) && BigInt(subscription.amountNanoUsd) >= 0n;
  const accounted = reasons.length || !fixedKnown ? null : BigInt(charges.amountNanoUsd) + BigInt(subscription.amountNanoUsd);
  const total = !comparable || accounted === null ? null : BigInt(reference.amountNanoUsd) - accounted;
  const delta = value => ({ amountNanoUsd: value?.toString() ?? null,
    percent: value === null || reference.amountNanoUsd === "0" ? null
      : { numerator: (value * 100n).toString(), denominator: reference.amountNanoUsd } });
  return { totalAccountedCost: { amountNanoUsd: accounted?.toString() ?? null,
    reasons: [...reasons, ...(!fixedKnown ? ["subscription_cost_unknown"] : [])] },
    estimatedSavings: { ...delta(total), apiChargeDifference: delta(api),
      reasons: [...reasons, ...(reference.coverage !== "complete" ? ["reference_prices_incomplete"] : []),
        ...(!fixedKnown ? ["subscription_cost_unknown"] : [])] },
    attribution: reasons.includes("charge_attribution_unproven") ? "unknown" : reasons.length ? "partial" : "matched",
    subscriptionCosts: { amountNanoUsd: fixedKnown ? subscription.amountNanoUsd : null, status: fixedKnown ? "known" : "unknown" } };
}

/** Pure calculator for normalized, trusted evidence. Matching quantities supply no attribution. */
export function calculateCostAndSavings({ scope, attempts = [], localCoverage = "unknown", reported, comparison, subscription }) {
  if (!scope?.organizationId || !sameScope(scope, scope) || !Number.isSafeInteger(scope.dayStart) ||
      scope.dayStart < 0 || scope.dayStart % COST_DAY_MS !== 0 || !Number.isSafeInteger(scope.dayStart + COST_DAY_MS)) {
    throw new TypeError("Invalid USD UTC cost scope");
  }
  const report = sameScope(reported, scope) ? reported : null;
  const unique = new Set();
  const measured = [], estimated = [];
  const counts = { measured: 0, partial: 0, estimated: 0, unknown: 0, unattributed: 0, simulatedExcluded: 0 };
  const tokens = { measured: null, partialKnown: null, estimatedKnown: null };
  const addTokens = (key, usage) => {
    const sides = [usage.inputTokens, usage.outputTokens].filter(value => integer(value) && BigInt(value) >= 0n);
    if (sides.length) tokens[key] = sides.reduce((sum, value) => sum + BigInt(value), tokens[key] ?? 0n);
  };
  for (const attempt of attempts) {
    if (attempt.simulated === true) { counts.simulatedExcluded++; continue; }
    if (attempt.usage?.quality === "not_applicable") continue;
    if (!attempt.id || !Number.isSafeInteger(attempt.version) || attempt.version < 1 || unique.has(attempt.id)) throw new TypeError("Duplicate or missing cost attempt identity");
    unique.add(attempt.id);
    if (attempt.organizationId !== scope.organizationId || !["configured", "confirmed"].includes(attempt.binding) ||
        attempt.window?.start < scope.dayStart || attempt.window?.end > scope.dayStart + COST_DAY_MS ||
        !Number.isSafeInteger(attempt.window?.start) || !Number.isSafeInteger(attempt.window?.end) || attempt.window.start >= attempt.window.end) {
      counts.unattributed++;
      continue;
    }
    const { usage } = attempt;
    if (usage?.quality === "measured" && usage.completeness === "complete" &&
        [usage.inputTokens, usage.outputTokens].every(value => integer(value) && BigInt(value) >= 0n)) {
      measured.push(attempt);
      addTokens("measured", usage);
      counts.measured++;
    } else if (usage?.quality === "measured") {
      counts.partial++;
      addTokens("partialKnown", usage);
    } else if (usage?.quality === "estimated") {
      counts.estimated++;
      addTokens("estimatedKnown", usage);
      if (usage.completeness === "complete") estimated.push(attempt);
    } else counts.unknown++;
  }
  const referenceCost = summarize(measured.map(row => rated(scope, row, row.referenceTariff, "theoretical")));
  const calculatedCost = summarize(measured.map(row => rated(scope, row, row.applicableTariff, "measured_at_rate")));
  const estimatedCost = summarize(estimated.map(row => rated(scope, row, row.applicableTariff ?? row.referenceTariff, "estimated")));
  const reportedCharges = summarizeCharges(report);
  const consumption = localCoverage === "complete" && (counts.partial || counts.estimated || counts.unknown || counts.unattributed)
    ? "partial" : localCoverage;
  const result = compare(referenceCost, reportedCharges, subscription, measured, consumption, comparison, report, scope);
  return { referenceCost, calculatedCost, estimatedCost, reportedCharges, ...result, tokens: Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, value?.toString() ?? null])),
    counts, coverage: { consumption, referencePrices: referenceCost.coverage, applicablePrices: calculatedCost.coverage,
      estimatedPrices: estimatedCost.coverage, charges: reportedCharges.coverage, attribution: result.attribution,
      externalUsage: result.attribution === "matched" ? "excluded_by_evidence" : "unknown" } };
}
