const timeZone = "America/Los_Angeles";
const DAY = 86_400_000;
const date = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
const count = value => Number.isSafeInteger(value) && value >= 0;

export function geminiQuotaWindow(at) {
  if (!count(at) || at > 8.64e15 - 2 * DAY) return null;
  const day = date.format(at);
  const boundary = (left, right, matchDay) => {
    while (right - left > 1) {
      const middle = Math.floor((left + right) / 2);
      if ((date.format(middle) === day) === matchDay) right = middle;
      else left = middle;
    }
    return right;
  };
  return { timeZone, day, start: boundary(at - 2 * DAY, at, true), resetsAt: boundary(at, at + 2 * DAY, false) };
}

function sum(rows, field) {
  if (rows.length === 0 || !rows.every(row => count(row[field]))) return null;
  return String(rows.reduce((amount, row) => amount + BigInt(row[field]), 0n));
}

export function readGeminiProjectQuota(db, { project, model, members, at }) {
  const window = geminiQuotaWindow(at);
  const declaration = project?.models.find(row => row.model === model);
  const current = project && at >= project.declaredAt && at < project.validUntil;
  // Conventional Usage History lacks a dispatch-time identity. Exclude equal timestamps at the binding boundary.
  // The surviving records have no completeness guarantee or provider quota coverage.
  const local = window && members.length ? db.all(`SELECT timestamp, CASE WHEN json_valid(tokens) THEN
      COALESCE(json_extract(tokens,'$.prompt_tokens'),json_extract(tokens,'$.input_tokens')) END AS input
    FROM usageHistory h JOIN json_each(?) member ON json_extract(member.value,'$.id')=h.connectionId
    WHERE h.provider='gemini' AND h.model IN (?,?) AND h.timestamp>=? AND h.timestamp<=?
      AND h.timestamp>json_extract(member.value,'$.from')
    ORDER BY h.timestamp DESC LIMIT 10001`,
  [JSON.stringify(members), model, "gemini/" + model, new Date(window.start).toISOString(), new Date(at).toISOString()]) : [];
  const minute = local.filter(row => row.timestamp > new Date(at - 60_000).toISOString());
  const provider = current && window && declaration?.providerDaily?.day === window.day &&
    declaration.providerDaily.observedAt <= at ? declaration.providerDaily : null;
  const dailyLimit = current ? declaration?.projectLimits?.rpd : null;
  const providerExhaustion = provider?.rpd != null && dailyLimit != null && provider.rpd >= dailyLimit;
  return { scope: "declared_project_model", window, nominal: declaration?.nominalLimits ?? null,
    declarationStatus: !project ? "unknown" : current ? "declared" : "expired",
    projectLimits: current ? declaration?.projectLimits ?? null : null,
    local: { source: "usage_history", coverage: local.length > 10_000 ? "truncated" : "partial",
      dayRequestRecords: local.length || null, minuteRequestRecords: minute.length || null,
      minuteInputTokens: sum(minute, "input") },
    providerReported: provider && { ...provider, source: "administrator_transcribed_ai_studio" },
    diagnostic: providerExhaustion ? "reported_daily_usage_reaches_declared_limit" : "capacity_unknown",
    verifiedRemaining: null };
}
