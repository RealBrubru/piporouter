import { createQuotaRepository } from "../db/repos/quotaRepo.js";
import { readClosedOpenAiCostDay, summarizeOpenAiCostDayUsage } from "../quota/reconciliationReadService.js";
import { calculateCostAndSavings, COST_DAY_MS } from "./costSavings.js";
import { openAiStandardTariff } from "./openAiTariff.js";

function selectedDay(repo, scope, source, readAt) {
  const start = scope.dayStart / 1000;
  const end = (scope.dayStart + COST_DAY_MS) / 1000;
  const snapshot = repo.readSnapshot(scope.organizationId, { source, start, end }, { history: true });
  const candidates = snapshot.observations.filter(bucket => !bucket.omitted && bucket.collectedAt <= readAt &&
    bucket.start === start && bucket.end === end);
  const bucket = candidates.length === 1 ? candidates[0] : null;
  const reasons = [];
  if (!bucket) reasons.push(snapshot.observations.some(row => row.omitted) ? "bucket_omitted" : "daily_bucket_missing");
  if (snapshot.coverage !== "full") reasons.push("temporal_coverage_incomplete");
  const attempt = snapshot.lastAttempt;
  const unsuccessfulRefresh = attempt?.finishedAt <= readAt && attempt.outcome !== "success" &&
    attempt.window.start < end && attempt.window.end > start;
  if (unsuccessfulRefresh) reasons.push(attempt.outcome === "no_data" ? "collector_returned_no_data" : "collector_refresh_failed");
  const dataAsOf = bucket?.dataAsOf != null && bucket.dataAsOf <= readAt ? bucket.dataAsOf : null;
  const complete = dataAsOf !== null && dataAsOf >= end * 1000 && bucket.collectedAt >= dataAsOf &&
    !unsuccessfulRefresh && snapshot.coverage === "full" && bucket.observedWindow.start <= start && bucket.observedWindow.end >= end;
  if (!complete) reasons.push("provider_completeness_unproven");
  return { ...scope, rows: bucket?.rows ?? [], observationId: bucket?.observationId ?? null, complete, reasons,
    temporalCoverage: snapshot.coverage, collectionStatus: snapshot.status, collectedAt: bucket?.collectedAt ?? null, dataAsOf };
}

const coverageView = ({ temporalCoverage, collectionStatus, collectedAt, dataAsOf, complete }) =>
  ({ temporalCoverage, collectionStatus, collectedAt, dataAsOf, completeness: complete ? "complete" : "unknown" });

/** Local-only service. An eventual administrative caller must enforce organization access. */
export function createCostSavingsReadService(db, { now = Date.now } = {}) {
  const readDb = db.readTransaction ? { ...db, transaction: db.readTransaction } : db;

  function read({ organizationId, dayStart, currency = "USD" } = {}) {
    if (typeof organizationId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(organizationId) || /^sk-/i.test(organizationId) ||
        currency !== "USD" || !Number.isSafeInteger(dayStart) || dayStart < 0 || dayStart % COST_DAY_MS !== 0 ||
        !Number.isSafeInteger(dayStart + COST_DAY_MS)) throw new TypeError("Invalid cost and savings query");
    const scope = { organizationId, dayStart, currency };
    const window = { start: dayStart, end: dayStart + COST_DAY_MS };
    return readDb.transaction(() => {
      // Establish the SQLite snapshot before capturing the observation cutoff.
      const organization = createQuotaRepository(readDb).getOrganization(organizationId);
      const readAt = now();
      if (!Number.isSafeInteger(readAt) || readAt < window.end) throw new TypeError("A closed UTC day is required");
      if (organization?.provider !== "openai") return { status: "unavailable", reason: "unsupported_organization" };
      const repo = createQuotaRepository(readDb, { now: () => readAt });
      const costs = selectedDay(repo, scope, "costs", readAt);
      const usage = selectedDay(repo, scope, "usage", readAt);
      const registry = readClosedOpenAiCostDay(readDb, organizationId, window, readAt);
      const attempts = (registry?.events ?? []).map(event => {
        const identifier = event.returnedModel ?? event.sentModel;
        const tariff = event.unclassifiedReturnedModel ? null : openAiStandardTariff(identifier);
        const sent = openAiStandardTariff(event.sentModel);
        const referenceTariff = tariff && (!sent || sent.model === tariff.model) ? tariff : null;
        // The supported direct text telemetry has no separate cache-write quantity.
        const usage = referenceTariff?.verifiedOn ? { ...event.usage, cacheWriteTokens: "0" } : event.usage;
        return { ...event, usage, organizationId, model: referenceTariff?.model ?? identifier, referenceTariff };
      });
      const providerUsage = summarizeOpenAiCostDayUsage(usage.rows, organizationId);
      const localCoverage = attempts.length ? "partial" : "unknown";
      return { status: "available", scope, window, readAt,
        ...calculateCostAndSavings({ scope, attempts, localCoverage, reported: costs }),
        providerUsage: { ...providerUsage, ...coverageView(usage), origins: "unknown", reasons: usage.reasons },
        providerCosts: coverageView(costs),
        local: { sources: ["openai_direct_attempt_registry"], legacyUsage: "excluded_unproven_overlap",
          nonDirectAndSimulated: "excluded_by_source", linkedLegacyRows: registry?.linkedHistoryRows ?? 0, truncated: registry?.truncated ?? false,
          gapEpochs: registry?.gapEpochs ?? 0 },
      };
    });
  }

  return { read };
}
