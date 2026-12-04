import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateBudget, rateBudgetUsage } from "../../src/lib/budget/budget.js";

const usd = dollars => (BigInt(dollars) * 1_000_000_000n).toString();
const allDays = [0, 1, 2, 3, 4, 5, 6];
const workdays = [1, 2, 3, 4, 5];
const scope = { scopeId: "budget-a", currency: "USD", period: "2026-04" };
const exposure = (spent = "0", pending = "0") => ({ spent, pending });
const policy = { ...scope, revision: "policy-1", mode: "adaptive_daily", monthlyLimit: usd(60),
  timeZone: "UTC", eligibleWeekdays: allDays, zeroAdditionalChargesRequired: false };
const tariff = { provider: "synthetic-provider", priceKind: "standard", model: "synthetic-text", currency: "USD", revision: "tariff-1",
  rates: { input: "1.25", cachedInput: "0.25", cacheWrite: "2", output: "4", reasoning: "5" } };
const estimate = (amount, extra = {}) => ({
  scopeId: scope.scopeId, currency: scope.currency, provider: tariff.provider, model: tariff.model, priceKind: tariff.priceKind, tariffRevision: tariff.revision,
  amount, basis: "estimated", ...extra,
});

function calculation(options = {}) {
  const { day = "2026-04-25", time = "12:00:00Z", period = day.slice(0, 7), configuration = {},
    month = exposure(), today = exposure(), opening = exposure(), quote, ledger } = options;
  return evaluateBudget({
    policy: { ...policy, ...configuration },
    evaluatedAt: Date.parse(day + "T" + time),
    ledger: ledger === undefined ? { ...scope, period, monthly: month, daily: { day, ...today },
      tariff } : ledger,
    opening: opening === null ? null : { ...scope, period, day, policyRevision: policy.revision, monthly: opening },
    quote,
  });
}

test("adaptive allocation uses the opening snapshot, including today in the divisor", () => {
  const first = calculation();
  assert.equal(first.calendar.eligibleDaysRemaining, 6);
  assert.equal(first.daily.allocation, usd(10));
  const after = calculation({ month: exposure(usd(4)), today: exposure(usd(4)) });
  assert.equal(after.daily.allocation, usd(10));
  assert.equal(after.capacity, usd(6));

  const next = calculation({ day: "2026-04-26", month: exposure(usd(4)), opening: exposure(usd(4)) });
  assert.equal(next.calendar.eligibleDaysRemaining, 5);
  assert.equal(next.daily.allocation, "11200000000");
  assert.equal(next.capacity, "11200000000");
});

test("adaptive subtracts opening commitments, keeps a stable allocation, and respects new exposure", () => {
  const opening = exposure(usd(7), usd(5));
  const estimated = calculation({ opening, month: opening });
  assert.equal(estimated.daily.allocation, usd(8));
  const correction = calculation({ opening, month: exposure(usd(54), usd(5)), today: exposure(usd(3)), quote: estimate(usd(2)) });
  assert.equal(correction.daily.allocation, usd(8));
  assert.equal(correction.capacity, usd(1));
  assert.equal(correction.fits, false);
  assert.deepEqual(correction.reasons, ["exceeds_monthly_capacity"]);
  const revisedDown = calculation({ opening, month: exposure(usd(4)) });
  assert.equal(revisedDown.daily.allocation, usd(8));
});

test("adaptive refuses missing, unknown or stale openings and policy changes", () => {
  assert.deepEqual(calculation({ opening: null }).reasons, ["missing_day_opening"]);
  assert.deepEqual(calculation({ opening: exposure(null, "0") }).reasons, ["unknown_day_opening_exposure"]);
  assert.deepEqual(calculation({ configuration: { revision: "policy-2" } }).reasons, ["incompatible_day_opening"]);
});

test("fixed daily consumes both limits and cannot escape the monthly cap", () => {
  const configuration = { mode: "fixed_daily", dailyLimit: usd(10), monthlyLimit: usd(3) };
  const input = { configuration, month: exposure(usd(1)), today: exposure(usd(1)) };
  assert.equal(calculation({ ...input, quote: estimate(usd(2)) }).fits, true);
  const denied = calculation({ ...input, quote: estimate(usd(3)) });
  assert.equal(denied.capacity, usd(2));
  assert.equal(denied.fits, false);
  assert.deepEqual(denied.reasons, ["exceeds_monthly_capacity"]);
});

test("daily and monthly exhaustion include commitments and clamp capacity at zero", () => {
  const configuration = { mode: "fixed_daily", dailyLimit: usd(10) };
  const both = calculation({ configuration, month: exposure(usd(50), usd(12)),
    today: exposure(usd(3), usd(11)), quote: estimate("1") });
  assert.equal(both.capacity, "0");
  assert.equal(both.fits, false);
  assert.deepEqual(both.reasons, ["monthly_limit_reached", "daily_limit_reached"]);
  const daily = calculation({ configuration, month: exposure(usd(9), usd(2)),
    today: exposure(usd(9), usd(2)) });
  assert.equal(daily.monthly.remaining, usd(49));
  assert.equal(daily.capacity, "0");
  assert.deepEqual(daily.reasons, ["daily_limit_reached"]);
});

test("monthly only uses no daily history or opening", () => {
  const view = calculation({ configuration: { mode: "monthly_only" }, opening: null, today: null,
    month: exposure(usd(18), usd(2)), quote: estimate(usd(40)) });
  assert.equal(view.daily, null);
  assert.equal(view.capacity, usd(40));
  assert.equal(view.fits, true);
});

test("workdays and custom calendars count the final eligible date and block ineligible submissions", () => {
  const saturday = calculation({ configuration: { eligibleWeekdays: workdays }, quote: estimate("1") });
  assert.equal(saturday.calendar.eligibleDaysRemaining, 4);
  assert.equal(saturday.fits, false);
  assert.deepEqual(saturday.reasons, ["ineligible_day"]);
  const last = calculation({ day: "2026-04-27", configuration: { eligibleWeekdays: [1] }, opening: exposure(usd(8)) });
  assert.equal(last.calendar.eligibleDaysRemaining, 1);
  assert.equal(last.capacity, usd(52));
  const ended = calculation({ day: "2026-04-28", configuration: { eligibleWeekdays: [1] }, opening: null });
  assert.deepEqual(ended.reasons, ["no_eligible_days_remaining"]);
  for (const mode of ["adaptive_daily", "fixed_daily", "monthly_only"]) {
    const empty = calculation({ configuration: { mode, dailyLimit: usd(10), eligibleWeekdays: [] }, opening: null });
    assert.equal(empty.capacity, "0");
  }
});

test("time zone anchors the month and local weekday across rollover, leap February and DST", () => {
  const configuration = { timeZone: "America/Los_Angeles" };
  const april = calculation({ day: "2026-05-01", time: "02:00:00Z", configuration, period: "2026-04" });
  assert.deepEqual(april.calendar, { period: "2026-04", day: "2026-04-30", eligible: true, eligibleDaysRemaining: 1 });
  assert.deepEqual(april.reasons, ["incompatible_day_opening"]);
  const may = calculation({ day: "2026-05-01", time: "07:00:00Z", configuration });
  assert.equal(may.calendar.eligibleDaysRemaining, 31);
  assert.equal(calculation({ day: "2026-05-01", time: "07:00:00Z", configuration, period: "2026-04" }).capacity, null);
  assert.equal(calculation({ day: "2028-02-28" }).calendar.eligibleDaysRemaining, 2);
  assert.equal(calculation({ day: "2026-02-28" }).calendar.eligibleDaysRemaining, 1);
  const before = calculation({ day: "2026-03-08", time: "09:59:00Z", configuration });
  const after = calculation({ day: "2026-03-08", time: "10:01:00Z", configuration });
  assert.deepEqual(before.calendar, after.calendar);
});

test("absent money, incompatible scopes, invalid calendar and zero-charge policies pause explicitly", () => {
  assert.deepEqual(calculation({ ledger: null }).reasons, ["missing_ledger"]);
  assert.deepEqual(calculation({ month: exposure(null) }).reasons, ["unknown_monthly_exposure"]);
  assert.deepEqual(calculation({ today: exposure("0", undefined), month: exposure(), configuration: { timeZone: "Bad/Zone" } }).reasons,
    ["invalid_calendar"]);
  assert.deepEqual(calculation({ today: exposure("0", null) }).reasons, ["unknown_daily_exposure"]);
  assert.deepEqual(calculation({ today: exposure("1") }).reasons, ["incompatible_daily_totals"]);
  assert.deepEqual(calculation({ ledger: { ...scope, currency: "EUR" } }).reasons, ["incompatible_ledger"]);
  assert.deepEqual(calculation({ configuration: { currency: "BRL" } }).reasons, ["unsupported_currency"]);
  assert.deepEqual(calculation({ configuration: { zeroAdditionalChargesRequired: true } }).reasons, ["zero_additional_charges_required"]);
});

test("rates distinguish cache writes, cached input and reasoning without double counting", () => {
  const usage = { input: "12", cachedInput: "4", cacheWrite: "2", output: "8", reasoning: "3" };
  const input = { scopeId: scope.scopeId, provider: tariff.provider, model: tariff.model, usage, tariff };
  for (const basis of ["theoretical", "estimated", "measured_at_rate"]) {
    const result = rateBudgetUsage({ ...input, basis });
    assert.equal(result.basis, basis);
    assert.equal(result.amount, "47500");
    assert.equal(result.tariffRevision, tariff.revision);
  }
  assert.deepEqual(rateBudgetUsage({ ...input, basis: "estimated", usage: { ...usage, cachedInput: "12" } }).reason,
    "incompatible_token_counts");
});

test("money preserves sub-cent prices and rounds one combined reservation upward, allocation down", () => {
  const input = { scopeId: scope.scopeId, provider: tariff.provider, model: tariff.model, basis: "estimated",
    usage: { input: "1", cachedInput: "0", cacheWrite: "0", output: "1", reasoning: "0" },
    tariff: { ...tariff, rates: { input: "0.0001", output: "0.0001" } } };
  assert.equal(rateBudgetUsage(input).amount, "1");
  const large = rateBudgetUsage({ ...input, usage: { ...input.usage, input: "9007199254740993", output: "0" },
    tariff: { ...tariff, rates: { input: "1" } } });
  assert.equal(large.amount, "9007199254740993000");
  const allocation = calculation({ configuration: { monthlyLimit: "11" } });
  assert.equal(allocation.daily.allocation, "1");
  assert.equal(allocation.monthly.limit, "11");
  assert.equal(calculation({ configuration: { monthlyLimit: 11 } }).state, "paused");
});

test("only explicit known rates produce zero and revised quotes cannot be used for assessment", () => {
  const input = { scopeId: scope.scopeId, provider: tariff.provider, model: tariff.model, basis: "estimated",
    usage: { input: "1", cachedInput: "0", cacheWrite: "0", output: "0", reasoning: "0" } };
  const missing = rateBudgetUsage(input);
  assert.equal(missing.amount, null);
  assert.equal(missing.reason, "missing_tariff");
  assert.deepEqual(calculation({ quote: missing }).reasons, ["unknown_attempt_cost"]);
  assert.equal(rateBudgetUsage({ ...input, tariff: { ...tariff, rates: {} } }).reason, "missing_or_invalid_rate");
  assert.equal(rateBudgetUsage({ ...input, tariff: { ...tariff, rates: { input: 0 } } }).amount, null);
  const freeRate = rateBudgetUsage({ ...input, tariff: { ...tariff, rates: { input: "0" } } });
  assert.equal(freeRate.amount, "0");
  assert.equal(calculation({ quote: freeRate }).fits, true);
  assert.deepEqual(calculation({ quote: estimate("12", { tariffRevision: "older" }) }).reasons, ["stale_or_missing_tariff_revision"]);
  assert.deepEqual(calculation({ quote: estimate(null) }).reasons, ["unknown_attempt_cost"]);
  assert.deepEqual(calculation({ quote: estimate("1", { currency: "EUR" }) }).reasons, ["incompatible_quote"]);
  assert.deepEqual(calculation({ quote: estimate("1", { basis: "measured_at_rate" }) }).reasons, ["incompatible_quote"]);
  assert.deepEqual(calculation({ quote: estimate("1", { model: "other-model" }) }).reasons, ["incompatible_quote"]);
  assert.deepEqual(calculation({ quote: estimate("1", { priceKind: "discounted" }) }).reasons, ["incompatible_quote"]);
});

test("an explicit discounted tariff preserves its classification and does not create provider billing evidence", () => {
  const discounted = { ...tariff, priceKind: "discounted", revision: "discount-1", rates: { input: "0.10" } };
  const usage = { input: "10", cachedInput: "0", cacheWrite: "0", output: "0", reasoning: "0" };
  const quote = rateBudgetUsage({ scopeId: scope.scopeId, provider: tariff.provider, model: tariff.model,
    basis: "estimated", usage, tariff: discounted });
  assert.equal(quote.amount, "1000");
  assert.equal(quote.priceKind, "discounted");
  assert.equal(quote.tariffRevision, "discount-1");
  assert.deepEqual(calculation({ quote }).reasons, ["stale_or_missing_tariff_revision"]);
  const current = calculation({ quote, ledger: { ...scope, monthly: exposure(), daily: { day: "2026-04-25", ...exposure() },
    tariff: discounted } });
  assert.equal(current.fits, true);
  assert.equal(current.priceKind, "discounted");
});
