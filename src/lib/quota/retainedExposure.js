import { randomUUID } from "node:crypto";
import { resolveReviewedModel } from "../../../open-sse/providers/modelCatalog.js";
import { OPEN_STATES } from "../db/repos/attemptRegistryState.js";

// A submission that may have reached the provider and has no conclusive result stays
// 'dispatch_possible' in its ledger, with its full reservation, forever or until attributable
// usage settles it. The owner can approve keeping that reservation as estimated exposure.
// The approval is a separate, immutable record: no attempt, commitment or amount changes. It
// only stops the submission from blocking new ones, which still need room under every limit.
export const RETAINED_SCOPE = "retainedExposure";
const DAY = 86_400_000;
const dateOf = at => new Date(at).toISOString().slice(0, 10);
const previousDay = day => dateOf(Date.parse(day + "T00:00:00Z") - DAY);
const QUANTITY = /^(?:0|[1-9][0-9]{0,39})$/;
const sameModel = (returned, model) => returned === model || resolveReviewedModel("openai", returned)?.model === model;
const digits = value => typeof value === "string" && QUANTITY.test(value) ? BigInt(value) : null;

/**
 * SQL condition for an approved attempt. It covers the exact version that was reviewed: any later
 * evidence ends it, and the submission blocks again until it is settled or reviewed.
 */
export const retainedSql = attemptId => `EXISTS (SELECT 1 FROM kv kept JOIN inferenceAttempts reviewed ON reviewed.id=${attemptId}
  WHERE kept.scope='${RETAINED_SCOPE}' AND kept.key=reviewed.id||':'||reviewed.version)`;
/** Approved, or approved once and settled since by later evidence. Its outcome no longer blocks the lane. */
export const reviewedSql = attemptId => `(${retainedSql(attemptId)} OR (EXISTS (SELECT 1 FROM kv kept WHERE kept.scope='${RETAINED_SCOPE}'
  AND kept.key GLOB ${attemptId}||':*') AND (EXISTS (SELECT 1 FROM quotaEnforcementDecisions settled WHERE settled.attemptId=${attemptId} AND settled.state='measured')
    OR EXISTS (SELECT 1 FROM budgetCommitments settled WHERE settled.attemptId=${attemptId} AND settled.state='measured'))))`;

// The local timeout does not stop the provider, so OpenAI can attribute the usage to the next UTC
// day. An approved reservation therefore counts in its own day and in the next one, at least 24
// hours after the dispatch, and in both months when a month ends between them. A late report about
// the original day is already covered by the first of them.

/** Whether a reservation of `windowStart` also counts in the day that starts at `start`. */
export const carriesInto = (windowStart, start) => windowStart === start - DAY;

/** Approved reservations of the previous day, and of the last day before this month, in nano-USD. */
export function carriedBudget(db, scopeId, { day, period }) {
  const reservedOn = date => db.all(`SELECT b.reserved FROM budgetCommitments b WHERE b.scopeId=? AND b.day=?
    AND b.state='dispatch_possible' AND ${retainedSql("b.attemptId")}`, [scopeId, date]).reduce((sum, row) => sum + BigInt(row.reserved), 0n);
  return { daily: reservedOn(previousDay(day)), monthly: reservedOn(previousDay(period + "-01")) };
}
/** First day whose approved reservations can still belong to a budget or grant counted from `at`. */
export const firstCarriedDay = at => dateOf(at - DAY);

/** Why the reservation cannot be trusted as an upper bound, or null. */
function unbounded(row, { reserved, input, output }) {
  if (OPEN_STATES.includes(row.attemptState)) return "submission_in_progress";
  const start = row.windowStart, end = start + DAY;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(row.dispatchAt) || row.dispatchAt < start || row.dispatchAt >= end ||
      (row.answeredAt !== null && row.answeredAt >= end + DAY)) return "exposure_period_unclear";
  if (reserved === null || input === null || output === null) return "exposure_unbounded";
  if (row.returnedModel !== null && !sameModel(row.returnedModel, row.model)) return "exposure_unbounded";
  // The money was reserved at the standard rate. Another tier has another price, whatever else is known.
  if (row.control === "budget_manager" && row.serviceTier !== null && row.serviceTier !== "default") return "service_tier_incompatible";
  const usage = JSON.parse(row.usage ?? "null");
  const used = usage?.quality === "measured" ? [usage.inputTokens, usage.outputTokens] : [];
  if (used.some((value, index) => value != null && (digits(value) === null || digits(value) > [input, output][index]))) return "exposure_unbounded";
  // An answer with every count that still did not settle broke another term. An attempt from
  // before the tier was recorded can be one of these. Its price is unknown.
  if (row.control === "budget_manager" && used.length && used.every(value => value != null)) return "exposure_unbounded";
  return null;
}

/** What is known about the submission. None of these proves that the provider charged nothing. */
const outcomeOf = ({ httpStatus }) => httpStatus === null ? "no_answer" : httpStatus >= 200 && httpStatus < 300 ? "answered_without_usage" : "provider_error";

/** Submissions of one OpenAI ledger without a conclusive result and without an approval, oldest first. */
export function readUnresolvedSubmissions(db) {
  const columns = `a.id AS attemptId, a.version, a.state AS attemptState, a.dispatchAt,
    (SELECT json_extract(details,'$.httpStatus') FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='acknowledge' ORDER BY version DESC LIMIT 1) AS httpStatus,
    (SELECT json_extract(details,'$.serviceTier') FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='acknowledge' ORDER BY version DESC LIMIT 1) AS serviceTier,
    (SELECT occurredAt FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='acknowledge' ORDER BY version DESC LIMIT 1) AS answeredAt,
    (SELECT json_extract(details,'$.returnedModel') FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='returned_model' ORDER BY version DESC LIMIT 1) AS returnedModel,
    (SELECT details FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='usage' ORDER BY version DESC LIMIT 1) AS usage`;
  const tokens = db.all(`SELECT ${columns}, d.windowStart, d.submission, d.organizationId AS scopeId FROM quotaEnforcementDecisions d
    JOIN inferenceAttempts a ON a.id=d.attemptId WHERE d.state='dispatch_possible' AND d.mode='quota_guard' AND NOT ${retainedSql("a.id")}`).map(row => {
    const { model, estimate } = JSON.parse(row.submission);
    return { ...row, control: "quota_guard", model, unit: "tokens", reserved: estimate?.tokens, input: estimate?.inputTokens, output: estimate?.outputTokens };
  });
  const money = db.all(`SELECT ${columns}, b.day, b.model, b.estimateInput, b.reserved, b.scopeId FROM budgetCommitments b
    JOIN inferenceAttempts a ON a.id=b.attemptId WHERE b.state='dispatch_possible' AND b.provider='openai' AND NOT ${retainedSql("a.id")}`).map(row => {
    const { usage } = JSON.parse(row.estimateInput);
    // The estimate moves a quantity to its most expensive category and keeps the parent count.
    return { ...row, control: "budget_manager", windowStart: Date.parse(row.day + "T00:00:00Z"), unit: "nano_usd", input: usage.input, output: usage.output };
  });
  return [...tokens, ...money].sort((a, b) => a.dispatchAt - b.dispatchAt).map(row => {
    const { attemptId, version, control, scopeId, model, dispatchAt, windowStart, httpStatus, serviceTier, unit, reserved } = row;
    return { attemptId, version, control, scopeId, model, dispatchAt, windowStart, outcome: outcomeOf(row), httpStatus, serviceTier, unit, reserved,
      refusal: unbounded(row, { reserved: digits(reserved), input: digits(row.input), output: digits(row.output) }) };
  });
}

/** One record per reviewed attempt version. Applying it again changes nothing. */
export function retainedRecords(submissions, approvedAt) {
  const approvalId = randomUUID();
  return submissions.map(({ refusal: _refusal, ...submission }) => ({ key: submission.attemptId + ":" + submission.version,
    value: JSON.stringify({ version: 1, basis: "estimated_exposure", ...submission, approvalId, approvedAt }) }));
}
export const insertRetained = "INSERT INTO kv(scope,key,value) VALUES ('" + RETAINED_SCOPE + "',?,?) ON CONFLICT DO NOTHING";

