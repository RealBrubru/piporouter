const SCALE = 1_000_000_000n;
const TOKENS_PER_RATE = 1_000_000n;
const MODES = new Set(["fixed_daily", "adaptive_daily", "monthly_only"]);
const PRICE_BASES = new Set(["theoretical", "estimated", "measured_at_rate"]);
const PRICE_KINDS = new Set(["standard", "discounted"]);
const CATEGORIES = ["input", "cachedInput", "cacheWrite", "cacheWrite1h", "output", "reasoning"];
const nonnegative = value => value < 0n ? 0n : value;
const min = (left, right) => left < right ? left : right;
const identifier = value => typeof value === "string" && value.length > 0 && value.length <= 160;
const money = value => typeof value === "string" && /^(?:0|[1-9]\d{0,29})$/.test(value) ? BigInt(value) : null;
const asString = value => value?.toString() ?? null;

export function decimalBudgetRate(value) {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d{0,19})(?:\.\d{1,9})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(9, "0"));
}

/** Value rated token quantities at an explicit USD tariff in dollars per million. */
export function rateBudgetUsage({ scopeId, provider, model, basis, usage, tariff } = {}) {
  const result = {
    scopeId, provider, model, basis, currency: tariff?.currency ?? null, tariffRevision: tariff?.revision ?? null,
    priceKind: tariff?.priceKind ?? null,
    amount: null, reason: null,
  };
  const unknown = reason => ({ ...result, reason });
  if (!identifier(scopeId) || !identifier(provider) || !identifier(model) || !PRICE_BASES.has(basis)) return unknown("invalid_cost_context");
  if (!tariff) return unknown("missing_tariff");
  if (tariff.currency !== "USD") return unknown("unsupported_currency");
  if (tariff.provider !== provider || tariff.model !== model || !identifier(tariff.revision) ||
      !PRICE_KINDS.has(tariff.priceKind)) return unknown("incompatible_tariff");
  if (!CATEGORIES.some(category => decimalBudgetRate(tariff.rates?.[category]) !== null)) return unknown("missing_or_invalid_rate");

  const input = money(usage?.input);
  const output = money(usage?.output);
  const cachedInput = money(usage?.cachedInput);
  const cacheWrite = money(usage?.cacheWrite);
  const cacheWrite1h = money(usage?.cacheWrite1h === undefined ? "0" : usage.cacheWrite1h);
  const reasoning = money(usage?.reasoning);
  if ([input, output, cachedInput, cacheWrite, cacheWrite1h, reasoning].some(value => value === null)) return unknown("unknown_token_counts");
  if (cachedInput + cacheWrite + cacheWrite1h > input || reasoning > output) return unknown("incompatible_token_counts");

  const quantities = [input - cachedInput - cacheWrite - cacheWrite1h, cachedInput, cacheWrite, cacheWrite1h, output - reasoning, reasoning];
  let numerator = 0n;
  for (const [index, category] of CATEGORIES.entries()) {
    if (quantities[index] === 0n) continue;
    const rate = decimalBudgetRate(tariff.rates?.[category]);
    if (rate === null) return unknown("missing_or_invalid_rate");
    numerator += quantities[index] * rate;
  }

  const amount = ((numerator + TOKENS_PER_RATE - 1n) / TOKENS_PER_RATE).toString();
  return money(amount) === null ? unknown("amount_out_of_range") : { ...result, amount };
}

export function budgetCalendar(evaluatedAt, timeZone, eligibleWeekdays = []) {
  if (!Number.isSafeInteger(evaluatedAt) || typeof timeZone !== "string" || !timeZone || /^[+-]/.test(timeZone)) return null;
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en", {
      calendar: "gregory", numberingSystem: "latn", timeZone, year: "numeric", month: "2-digit", day: "2-digit", era: "short",
    }).formatToParts(evaluatedAt);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const year = Number(values.year);
  const month = Number(values.month);
  const day = Number(values.day);
  if (values.era !== "AD" || year < 1000 || year > 9999) return null;
  const weekday = date => new Date(Date.UTC(year, month - 1, date)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  let eligibleDaysRemaining = 0;
  for (let date = day; date <= daysInMonth; date++) {
    if (eligibleWeekdays.includes(weekday(date))) eligibleDaysRemaining++;
  }
  const period = values.year + "-" + values.month;
  return { period, day: period + "-" + values.day, eligible: eligibleWeekdays.includes(weekday(day)), eligibleDaysRemaining };
}

function balances(input) {
  const spent = money(input?.spent);
  const pending = money(input?.pending);
  return { spent, pending, exposure: spent === null || pending === null ? null : spent + pending };
}

function matchesScope(record, policy, calendar) {
  return record?.scopeId === policy.scopeId && record.currency === policy.currency && record.period === calendar.period;
}

/** Diagnose a local accounting limit. All inputs are values supplied by the caller. */
export function evaluateBudget({ policy, evaluatedAt, ledger, opening, quote } = {}) {
  const result = {
    scopeId: policy?.scopeId ?? null, currency: policy?.currency ?? null, policyRevision: policy?.revision ?? null,
    mode: policy?.mode ?? null, calendar: null, monthly: null, daily: null, capacity: null,
    quoteAmount: null, tariffRevision: null, priceKind: null, fits: null, state: "paused", reasons: [],
  };
  const stop = reason => ({ ...result, reasons: [reason] });
  if (policy?.currency !== "USD") return stop("unsupported_currency");
  const monthlyLimit = money(policy.monthlyLimit);
  const fixed = policy.mode === "fixed_daily";
  const adaptive = policy.mode === "adaptive_daily";
  const dailyLimit = fixed ? money(policy.dailyLimit) : null;
  if (!identifier(policy.scopeId) || !identifier(policy.revision) || !MODES.has(policy.mode) ||
      monthlyLimit === null || (fixed && dailyLimit === null) || typeof policy.zeroAdditionalChargesRequired !== "boolean" ||
      !Array.isArray(policy.eligibleWeekdays) || policy.eligibleWeekdays.length > 7 ||
      new Set(policy.eligibleWeekdays).size !== policy.eligibleWeekdays.length ||
      policy.eligibleWeekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) return stop("invalid_policy");

  const calendar = budgetCalendar(evaluatedAt, policy.timeZone, policy.eligibleWeekdays);
  if (!calendar) return stop("invalid_calendar");
  result.calendar = calendar;
  if (policy.zeroAdditionalChargesRequired) return stop("zero_additional_charges_required");
  if (!ledger) return stop("missing_ledger");
  if (!matchesScope(ledger, policy, calendar)) return stop("incompatible_ledger");

  const monthly = balances(ledger.monthly);
  const monthlyRemaining = monthly.exposure === null ? null : nonnegative(monthlyLimit - monthly.exposure);
  result.monthly = {
    limit: policy.monthlyLimit, spent: asString(monthly.spent), pending: asString(monthly.pending),
    remaining: asString(monthlyRemaining),
  };

  let dailyRemaining = null;
  if (fixed || adaptive) {
    const daily = balances(ledger.daily?.day === calendar.day ? ledger.daily : null);
    let allocation = dailyLimit;
    if (adaptive && calendar.eligible) {
      if (!opening) return stop("missing_day_opening");
      if (!matchesScope(opening, policy, calendar) || opening.day !== calendar.day ||
          opening.policyRevision !== policy.revision) return stop("incompatible_day_opening");
      const openingExposure = balances(opening.monthly).exposure;
      if (openingExposure === null) return stop("unknown_day_opening_exposure");
      allocation = nonnegative(monthlyLimit - openingExposure) / BigInt(calendar.eligibleDaysRemaining);
    }
    const compatible = monthly.exposure === null || daily.exposure === null ||
      (daily.spent <= monthly.spent && daily.pending <= monthly.pending);
    dailyRemaining = allocation === null || daily.exposure === null || !compatible ? null : nonnegative(allocation - daily.exposure);
    result.daily = {
      allocation: asString(allocation), spent: asString(daily.spent), pending: asString(daily.pending),
      remaining: asString(dailyRemaining),
    };
    if (!compatible) return stop("incompatible_daily_totals");
  }

  if (!calendar.eligible) {
    return { ...result, capacity: "0", state: "limited", fits: quote ? false : null,
      reasons: [calendar.eligibleDaysRemaining ? "ineligible_day" : "no_eligible_days_remaining"] };
  }
  if (monthlyRemaining === null) return stop("unknown_monthly_exposure");
  if ((fixed || adaptive) && dailyRemaining === null) return stop("unknown_daily_exposure");

  const capacity = dailyRemaining === null ? monthlyRemaining : min(monthlyRemaining, dailyRemaining);
  result.capacity = asString(capacity);
  result.state = capacity === 0n ? "limited" : "available";
  if (monthlyRemaining === 0n) result.reasons.push("monthly_limit_reached");
  if (dailyRemaining === 0n) result.reasons.push("daily_limit_reached");
  if (!quote) return result;

  if (quote.scopeId !== policy.scopeId || quote.basis !== "estimated" ||
      !identifier(quote.provider) || !identifier(quote.model) ||
      (quote.currency != null && quote.currency !== policy.currency)) return stop("incompatible_quote");
  const amount = money(quote.amount);
  if (amount === null || quote.reason != null) return stop("unknown_attempt_cost");
  const tariff = ledger.tariff;
  if (!identifier(tariff?.revision) || quote.tariffRevision !== tariff.revision) return stop("stale_or_missing_tariff_revision");
  if (quote.currency !== policy.currency || !PRICE_KINDS.has(quote.priceKind) ||
      quote.provider !== tariff.provider || quote.model !== tariff.model ||
      quote.priceKind !== tariff.priceKind) return stop("incompatible_quote");

  result.quoteAmount = asString(amount);
  result.tariffRevision = quote.tariffRevision;
  result.priceKind = quote.priceKind;
  result.fits = amount <= capacity;
  if (!result.fits) {
    result.state = "limited";
    if (amount > monthlyRemaining && monthlyRemaining !== 0n) result.reasons.push("exceeds_monthly_capacity");
    if (dailyRemaining !== null && amount > dailyRemaining && dailyRemaining !== 0n) result.reasons.push("exceeds_daily_capacity");
  }
  return result;
}
