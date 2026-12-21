import { OPENROUTER_BUDGET_LIVE_EPOCH } from "../budget/budgetExecutionConstants.js";
import { decimalShift, exactOpenRouterModel, openRouterTokenRates } from "../modelCatalog/openRouterCatalog.js";

const fresh = (evidence, now) => Number.isSafeInteger(evidence?.observedAt) &&
  Number.isSafeInteger(evidence.validUntil) && evidence.observedAt <= now &&
  now < evidence.validUntil && evidence.validUntil - evidence.observedAt <= 60_000;

export function describeFreeDiscovery(model, observation, now, history = null) {
  const { model: listing, publicListing, endpoints = [], key, catalog } = observation ?? {};
  const identity = listing?.id === model ? listing : publicListing?.id === model ? publicListing : null;
  const freeAdvertised = identity?.freeVariant === true;
  const routes = identity?.textOnly ? endpoints.map(endpoint => {
    const rates = openRouterTokenRates(endpoint);
    const explicitNonzero = ["prompt", "completion", "request", "image"].some(category => {
      const rate = decimalShift(endpoint.pricing[category]);
      return rate !== null && rate !== "0";
    });
    const zero = rates && Object.values(rates).every(rate => rate === "0");
    return {
      tag: endpoint.tag, provider: endpoint.providerName, evidence: endpoint.provenance,
      maxOutputTokens: endpoint.maxOutput, supportsOutputLimit: endpoint.parameters.includes("max_tokens"),
      availability: endpoint.status === 0 ? "listed_active" : endpoint.status === null ? "indeterminate" : "endpoint_unavailable",
      pricing: !endpoint.tag || endpoint.provenance?.scope !== model ? "indeterminate"
        : !fresh(endpoint.provenance, now) ? "expired" : explicitNonzero || (rates && !zero)
        ? (freeAdvertised ? "price_changed" : "nonzero") : zero ? "zero_verified" : "indeterminate",
      rates,
    };
  }) : [];
  const availabilityEvidence = catalog ?? listing?.provenance;
  const credentialAvailability = !availabilityEvidence ? "indeterminate" : !fresh(availabilityEvidence, now) ? "expired"
    : catalog?.removed ? "model_removed" : !listing ? "not_listed_for_credential" :
      !fresh(key?.evidence, now) ? "indeterminate" : "listed_for_credential";
  const expirationDate = identity?.expirationDate ?? null;
  const lifecycle = fresh(identity?.provenance, now) && expirationDate
    ? (Date.parse(expirationDate + "T00:00:00Z") + 86_400_000 <= now ? "expiration_date_passed" : "expiration_announced")
    : "indeterminate";
  return { model, freeAdvertised, credentialAvailability, credentialEvidence: availabilityEvidence ?? null,
    expirationDate, lifecycle,
    keySpendLimit: key?.evidence && fresh(key.evidence, now) ? { remainingUsd: key.remaining, evidence: key.evidence } : null,
    freeRequestCapacity: "indeterminate",
    routes, history, dispatch: "not_authorized" };
}

// Join only a settled, certified live attempt from the currently verified
// binding revision. A catalog refresh cannot create or reassign this fact.
export function readFreeExecutionObservation(db, { connectionId, model, binding, at }) {
  if (!binding?.revision || !binding.route?.endpoint || !model.endsWith(":free")) return null;
  const row = db.get(`SELECT a.dispatchAt, a.outcome, b.state, e.details, c.details AS terminalDetails, c.occurredAt,
    json_extract(u.details,'$.completeness') AS completeness,
    json_extract(m.details,'$.returnedModel') AS returnedModel
    FROM budgetCommitments b JOIN inferenceAttempts a ON a.id=b.attemptId
    JOIN inferenceCoverageEpochs x ON x.id=a.epochId
    JOIN inferenceAttemptEvents e ON e.attemptId=a.id AND e.kind='acknowledge'
    JOIN inferenceAttemptEvents c ON c.attemptId=a.id AND c.kind='finish'
    LEFT JOIN inferenceAttemptEvents u ON u.eventId=b.usageEventId AND u.attemptId=a.id AND u.kind='usage'
    LEFT JOIN inferenceAttemptEvents m ON m.attemptId=a.id AND m.kind='returned_model'
    WHERE a.connectionId=? AND b.provider='openrouter' AND b.model=? AND x.instrumentationVersion=? AND x.barrierCertified=1
    AND json_extract(b.estimateInput,'$.bindingRevision')=?
    AND json_extract(b.estimateInput,'$.priceEvidence.endpoint')=?
    AND a.dispatchAt<=? AND c.occurredAt<=? ORDER BY a.dispatchAt DESC,a.id DESC LIMIT 1`,
  [connectionId, model, OPENROUTER_BUDGET_LIVE_EPOCH, binding.revision, binding.route.endpoint, at, at]);
  if (!row) return null;
  const details = JSON.parse(row.details);
  const receipt = JSON.parse(row.terminalDetails).providerReceipt ?? details.providerReceipt;
  const cost = receipt?.attributable === true && receipt.byok === false ? decimalShift(receipt.reportedCostUsd) : null;
  return { endpoint: binding.route.endpoint, observedAt: row.occurredAt,
    returnedModel: exactOpenRouterModel(row.returnedModel) ? row.returnedModel : null,
    httpStatus: Number.isInteger(details.httpStatus) ? details.httpStatus : null,
    measurement: row.completeness === "complete" ? "complete" : "indeterminate",
    settlement: row.state === "measured" ? "settled" : "indeterminate",
    functionalResponse: "not_evaluated",
    outcome: details.httpStatus === 429 ? "rate_limited" : row.outcome,
    reportedChargeUsd: cost, pricing: row.state === "measured" && cost === "0" ? "zero_observed"
      : cost === null ? "indeterminate" : cost === "0" ? "indeterminate" : "nonzero_observed" };
}
