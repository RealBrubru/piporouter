import { describe, expect, it } from "vitest";
import { calculateCostAndSavings, COST_DAY_MS, reportedNanoUsd } from "../../src/lib/cost/costSavings.js";

const dayStart = Date.UTC(2026, 0, 2);
const scope = { organizationId: "fixture-org", dayStart, currency: "USD" };
const window = { start: dayStart + 1, end: dayStart + 301 };
const model = "fixture-model";
const rates = { input: "2", cachedInput: "0.5", cacheWrite: "2", output: "4", reasoning: "5" };
const current = { provider: "openai", currency: "USD", model, revision: "ref-v1", source: "fixture-table",
  priceKind: "standard", basis: "current_reference", rates };
const historical = { ...current, revision: "tariff-v2", source: "fixture-contract", basis: "historical",
  organizationId: scope.organizationId, effectiveFrom: dayStart, effectiveTo: dayStart + COST_DAY_MS,
  rates: { ...rates, input: "1" } };
const measured = { quality: "measured", completeness: "complete",
  inputTokens: "10", outputTokens: "10", cachedInputTokens: "2", cacheWriteTokens: "0", reasoningTokens: "3" };
const attempt = { id: "fixture-attempt", version: 4, organizationId: scope.organizationId, binding: "confirmed",
  model, window, usage: measured, referenceTariff: current, applicableTariff: historical };
const charges = (value, extra) => ({ ...scope, observationId: "revision-a", complete: true,
  rows: value === null ? [] : [{ amount: { currency: "usd", value } }], ...extra });
const proof = { ...scope, observationId: "revision-a", apiChargesOnly: true, externalUsage: "excluded",
  evidenceId: "fixture-attribution", attempts: [{ id: attempt.id, version: attempt.version }] };
const subscription = { ...scope, evidenceId: "fixture-fixed-scope", separateFromCharges: true, amountNanoUsd: "1000" };
const compute = (overrides = {}) => calculateCostAndSavings({ scope, attempts: [attempt], localCoverage: "complete", ...overrides });

describe("Cost and Savings calculation", () => {
  it("rates measured use with cache and reasoning as subsets and reports the reference without implying savings", () => {
    const result = compute();
    expect(result.tokens).toEqual({ measured: "20", partialKnown: null, estimatedKnown: null });
    expect(result.referenceCost).toMatchObject({ amountNanoUsd: "60000", priced: 1,
      tariffs: [{ model, revision: "ref-v1", source: "fixture-table", basis: "current_reference" }] });
    expect(result.calculatedCost).toMatchObject({ amountNanoUsd: "52000",
      tariffs: [{ revision: "tariff-v2", source: "fixture-contract", basis: "historical" }] });
    expect(result.estimatedSavings.amountNanoUsd).toBeNull();
    expect(result.totalAccountedCost.amountNanoUsd).toBeNull();
  });

  it("retains observed zero, missing lines, signed amounts, and partial known charge subtotals", () => {
    expect(compute({ reported: charges("0") }).reportedCharges).toMatchObject({ amountNanoUsd: "0", known: 1, coverage: "complete", explicitZero: true });
    expect(compute({ reported: charges(null) }).reportedCharges).toMatchObject({ amountNanoUsd: null, known: 0, coverage: "unknown" });
    const report = charges("1e-7", { complete: false });
    report.rows.push({ amount: { currency: "USD", value: "-0.000000099" } }, {}, { amount: { currency: "EUR", value: "1" } });
    expect(compute({ reported: report }).reportedCharges).toMatchObject({ amountNanoUsd: "1", known: 2, lines: 4, coverage: "partial",
      reasons: ["missing_reported_amount", "currency_not_usd"] });
    expect(reportedNanoUsd("9007199.254740993")).toBe(9007199254740993n);
    expect(reportedNanoUsd("1e-10")).toBeNull();
    expect(reportedNanoUsd("1.0000000000")).toBe(1_000_000_000n);
    expect(reportedNanoUsd("1e999999")).toBeNull();
  });

  it.each([
    ["0.000040", "19000"], ["0.000059", "0"], ["0.000080", "-21000"],
  ])("preserves the signed comparable difference for reported %s", (value, expected) => {
    const result = compute({ reported: charges(value), comparison: proof, subscription });
    expect(result.estimatedSavings).toMatchObject({ amountNanoUsd: expected,
      percent: { numerator: (BigInt(expected) * 100n).toString(), denominator: "60000" } });
    expect(BigInt(result.totalAccountedCost.amountNanoUsd)).toBe(reportedNanoUsd(value) + 1000n);
    expect(result.coverage).toMatchObject({ attribution: "matched", externalUsage: "excluded_by_evidence" });
  });

  it("permits an attributed API difference but withholds net savings when fixed costs are unknown", () => {
    const result = compute({ reported: charges("0"), comparison: proof });
    expect(result.estimatedSavings).toMatchObject({ amountNanoUsd: null, apiChargeDifference: { amountNanoUsd: "60000" },
      reasons: ["subscription_cost_unknown"] });
    expect(result.totalAccountedCost.amountNanoUsd).toBeNull();
  });

  it("keeps percentage undefined at zero reference and allows accounted cost independently of the reference", () => {
    const zero = { ...current, rates: Object.fromEntries(Object.keys(rates).map(key => [key, "0"])) };
    let result = compute({ attempts: [{ ...attempt, referenceTariff: zero }], reported: charges("0.000020"), comparison: proof, subscription });
    expect(result.estimatedSavings).toMatchObject({ amountNanoUsd: "-21000", percent: null, apiChargeDifference: { percent: null } });
    result = compute({ attempts: [{ ...attempt, referenceTariff: null }], reported: charges("0.000020"), comparison: proof, subscription });
    expect(result.totalAccountedCost.amountNanoUsd).toBe("21000");
    expect(result.estimatedSavings.reasons).toContain("reference_prices_incomplete");
  });

  it.each([
    [{ ...proof, externalUsage: "unknown" }, "complete"],
    [{ ...proof, observationId: "superseded-revision" }, "complete"],
    [{ ...proof, dayStart: dayStart - COST_DAY_MS }, "complete"],
    [{ ...proof, attempts: [{ id: attempt.id, version: 3 }] }, "complete"],
    [proof, "partial"],
  ])("requires complete, matching explicit attribution (%j, %s)", (comparison, localCoverage) => {
    const result = compute({ reported: charges("0"), comparison, subscription, localCoverage });
    expect(result.estimatedSavings).toMatchObject({ amountNanoUsd: null, apiChargeDifference: { amountNanoUsd: null } });
    expect(result.totalAccountedCost.amountNanoUsd).toBeNull();
    expect(result.coverage.externalUsage).toBe("unknown");
  });

  it("keeps estimated, partial and unknown usage distinct and excludes simulated evidence", () => {
    const result = compute({ attempts: [
      attempt,
      { ...attempt, id: "estimated", usage: { ...measured, quality: "estimated" } },
      { ...attempt, id: "partial", usage: { quality: "measured", completeness: "partial", inputTokens: "10" } },
      { ...attempt, id: "unknown", usage: { quality: "unknown" } },
      { ...attempt, id: "uncertain-window", window: { start: dayStart - 1, end: dayStart + 100 } },
      { ...attempt, id: "simulation", simulated: true },
    ], reported: charges("0"), comparison: proof, subscription });
    expect(result.tokens).toEqual({ measured: "20", partialKnown: "10", estimatedKnown: "20" });
    expect(result.estimatedCost.amountNanoUsd).toBe("52000");
    expect(result.referenceCost.amountNanoUsd).toBe("60000");
    expect(result.counts).toEqual({ measured: 1, partial: 1, estimated: 1, unknown: 1, unattributed: 1, simulatedExcluded: 1 });
    expect(result.coverage.consumption).toBe("partial");
    expect(result.estimatedSavings.amountNanoUsd).toBeNull();
  });

  it("rejects missing, incompatible and stale historical prices and keeps nonzero subcent precision", () => {
    const result = compute({ attempts: [
      { ...attempt, applicableTariff: current },
      { ...attempt, id: "expired", applicableTariff: { ...historical, effectiveTo: dayStart } },
      { ...attempt, id: "foreign", applicableTariff: { ...historical, currency: "EUR" } },
      { ...attempt, id: "missing", applicableTariff: null },
      { ...attempt, id: "unpriced-input", usage: { ...measured, cachedInputTokens: null } },
    ] });
    expect(result.calculatedCost.reasons).toEqual([
      "incompatible_tariff_basis", "tariff_outside_window", "incompatible_tariff", "missing_tariff", "unknown_token_counts",
    ]);
    expect(result.referenceCost).toMatchObject({ amountNanoUsd: "240000", coverage: "partial" });
    const tiny = { ...current, rates: { input: "0.000000001", cachedInput: "0.000000001", cacheWrite: "0.000000001",
      output: "0", reasoning: "0" } };
    expect(compute({ attempts: [{ ...attempt, referenceTariff: tiny }] }).referenceCost.amountNanoUsd).toBe("1");
  });
});

it("distinguishes net zero from an amount explicitly reported as zero", () => {
  const report = charges("0.005");
  report.rows.push({ amount: { currency: "usd", value: "-0.005" } });
  expect(compute({ reported: report }).reportedCharges).toMatchObject({ amountNanoUsd: "0", explicitZero: false });
});
