import { describe, expect, it } from "vitest";
import { evaluateQuotaGuard, guardUsage, QUOTA_GUARD_RISK_VERSION } from "../../src/lib/quota/quotaGuard.js";

const START = Date.UTC(2026, 0, 3);
const DAY = 86_400_000;
const NOW = START + 200;
const model = "fixture-text";
const dimensions = { model, projectId: "fixture-project", apiKeyId: "fixture-key", serviceTier: "fixture-tier" };
const daily = { start: START, end: START + DAY };
const scope = { organizationId: "fixture-org", groupId: "fixture-group", policyRevision: "r1", unit: "tokens" };

function row(overrides = {}) {
  return { id: "row", ...dimensions, amount: "60", incentive: "incentivized", origin: "gateway", ...overrides };
}

function remote(overrides = {}) {
  return {
    id: "bucket", revision: 1, source: "usage", scope, resolution: "1d", usageScope: "fixture-population",
    populationCoverage: "complete", bucketWindow: daily, observedWindow: { start: START, end: NOW },
    collectedAt: NOW, knownAt: NOW, dataAsOf: NOW, status: "observed", rows: [row()], ...overrides,
  };
}

function attempt(overrides = {}) {
  return {
    id: "observed", scope, ...dimensions, state: "observed", amount: "20",
    window: { start: START + 10, end: START + 20 }, knownAt: START + 20, ...overrides,
  };
}

const estimated = () => attempt({ id: "estimate", state: "estimated", amount: "5", reserved: "8" });
const pending = () => attempt({ id: "pending", state: "pending", amount: null, reserved: "7" });

function proof(overrides = {}) {
  return { id: "proof", basis: "verified-attempt", reference: "synthetic", attemptId: "observed",
    attemptKnownAt: START + 20, observationId: "bucket", revision: 1, rowId: "row", knownAt: NOW, amount: "12", ...overrides };
}

function input({ source = "reconciled", config = {}, policy = {}, reconciliation = {}, estimate = {} } = {}) {
  return {
    config: {
      mode: "quota_guard", source, zeroAdditionalChargesRequired: false, localCap: "40",
      riskAcceptance: { accepted: true, source, version: QUOTA_GUARD_RISK_VERSION,
        scope, acceptedAt: START - 1, externalUnknownAccepted: source === "local_only" }, ...config,
    },
    reconciliation: {
      policy: { scope, window: daily, scale: 0, resolution: "1d", usageScope: "fixture-population",
        limit: "100", safetyMargin: "0", knownAt: START - 1, validFrom: START - 1, validTo: null,
        maxReportingLagMs: 0, maxCollectionAgeMs: 100, maxObservationTailMs: 100,
        models: [model], excludedModels: ["other-group"], ...policy },
      evaluatedAt: NOW,
      localCoverage: { status: "complete", knownAt: NOW },
      observations: [remote()], attempts: [attempt(), estimated(), pending()], ...reconciliation,
    },
    attemptEstimate: { scope, window: daily, model, amount: "4", ...estimate },
  };
}

const run = options => evaluateQuotaGuard(input(options));

describe("Quota Guard reconciled estimates", () => {
  it("separates reported, measured, estimated and pending consumption with an uncertain interval", () => {
    expect(run()).toMatchObject({
      status: "within_estimate", externalUnreported: "unknown", remote: { reported: "60" },
      accounting: { observedLocal: "20", estimatedLocal: "5", commitmentsAboveEstimates: "10", overlapConfirmed: "0" },
      projection: { accountedExposure: { lower: "70", upper: "95" }, possibleAdditionalOverlap: "25",
        availableConservative: "5", excessConservative: "0", attemptEstimate: "4" },
    });
  });

  it("deducts only proof accepted by Reconciliation", () => {
    const observations = [remote({ rows: [row({ attemptId: "observed" })] })];
    expect(run({ reconciliation: { observations, evidence: [proof()] } })).toMatchObject({
      accounting: { overlapConfirmed: "12", ignoredProofs: 0 },
      projection: { accountedExposure: { lower: "70", upper: "83" }, availableConservative: "17", possibleAdditionalOverlap: "13" },
    });
    expect(run({ reconciliation: { observations, evidence: [proof({ basis: "equal-counters" })] } })).toMatchObject({
      accounting: { overlapConfirmed: "0", ignoredProofs: 1 },
      projection: { accountedExposure: { lower: "70", upper: "95" } },
    });
  });

  it("puts observed external rows outside possible overlap and never assumes external remainder is zero", () => {
    expect(run({ reconciliation: { observations: [remote({ rows: [row({ origin: "external" })] })] } })).toMatchObject({
      remote: { reported: "60", externalReported: "60" }, externalUnreported: "unknown",
      projection: { accountedExposure: { lower: "95", upper: "95" }, possibleAdditionalOverlap: "0" },
    });
  });

  it("does not overlap local events after the reported horizon", () => {
    const until = START + 180;
    const later = attempt({ window: { start: START + 185, end: START + 190 }, knownAt: START + 190 });
    expect(run({ reconciliation: { attempts: [later], observations: [remote({
      observedWindow: { start: START, end: until }, dataAsOf: until, collectedAt: until, knownAt: until,
    })] } })).toMatchObject({ projection: { accountedExposure: { lower: "80", upper: "80" }, possibleAdditionalOverlap: "0" } });
  });

  it("distinguishes explicitly observed zero from absent data", () => {
    const zero = run({ reconciliation: { observations: [remote({ rows: [row({ amount: "0" })] })] } });
    expect(zero).toMatchObject({ remote: { reported: "0" }, projection: { accountedExposure: { upper: "35" } } });
    const missing = run({ reconciliation: { observations: [] } });
    expect(missing).toMatchObject({ status: "paused", remote: null, projection: null,
      blockers: expect.arrayContaining(["remote_coverage_missing"]) });
  });

  it("retains unknown completeness independently of collection age", () => {
    const recent = run({ reconciliation: { observations: [remote({ dataAsOf: null })] } });
    expect(recent).toMatchObject({ status: "within_estimate", quality: {
      collection: { status: "recent" }, completeness: { status: "unknown" },
    }, externalUnreported: "unknown" });
    const zero = run({ reconciliation: { observations: [remote({ dataAsOf: null, rows: [row({ amount: "0" })] })] } });
    expect(zero).toMatchObject({ status: "paused", remote: { reported: "0" }, blockers: expect.arrayContaining(["remote_zero_without_completeness"]) });
  });

  it.each([
    ["stale", [remote({ status: "stale" })], "remote_collection_not_recent"],
    ["collected too long ago", [remote({ knownAt: NOW, collectedAt: START + 20, dataAsOf: START + 20,
      observedWindow: { start: START, end: START + 20 } })], "remote_collection_not_recent"],
    ["partial population", [remote({ populationCoverage: "partial" })], "remote_population_partial"],
    ["material gap", [remote({ dataAsOf: START + 20 })], "remote_completeness_material_gap"],
    ["incompatible scope", [remote({ scope: { ...scope, organizationId: "other" } })], "remote_scope_incompatible"],
    ["incompatible dimensions", [remote({ usageScope: "another-population" })], "remote_scope_incompatible"],
    ["unclassified tier", [remote({ rows: [row({ incentive: "unknown" })] })], "remote_tier_unclassified"],
    ["short horizon", [remote({ observedWindow: { start: START, end: START + 50 }, dataAsOf: START + 50 })],
      "remote_horizon_insufficient"],
  ])("pauses for %s with no local-only fallback", (_label, observations, reason) => {
    expect(run({ reconciliation: { observations } })).toMatchObject({ source: "reconciled", status: "paused",
      projection: null, blockers: expect.arrayContaining([reason]) });
  });

  it("replaces revised administrative and local observations without reviving old proof", () => {
    const observations = [remote({ rows: [row({ attemptId: "observed" })] }), remote({ revision: 2, rows: [row({ amount: "30" })] })];
    const revised = attempt({ amount: "12", knownAt: START + 30 });
    expect(run({ reconciliation: { observations, attempts: [attempt(), revised], evidence: [proof()] } })).toMatchObject({
      remote: { reported: "30" }, accounting: { observedLocal: "12", overlapConfirmed: "0", ignoredProofs: 1 },
      projection: { accountedExposure: { lower: "30", upper: "42" } },
    });
    expect(run({ reconciliation: { observations: [remote(), remote()] } })).toEqual({
      status: "paused", blockers: ["invalid_reconciliation_evidence"], projection: null,
    });
  });

  it("deduplicates reserves, estimates and explicit limits per attempt", () => {
    const withBound = { ...estimated(), upperBound: { amount: "12", reference: "fixture" } };
    const onlyBound = attempt({ id: "bound", state: "pending", amount: null, upperBound: { amount: "8", reference: "fixture" } });
    const released = attempt({ id: "pending", state: "observed", amount: "3", knownAt: START + 40 });
    expect(run({ reconciliation: { attempts: [withBound, onlyBound, pending(), released] } })).toMatchObject({
      accounting: { estimatedLocal: "5", observedLocal: "3", commitmentsAboveEstimates: "15" },
      projection: { accountedExposure: { upper: "83" } },
    });
  });

  it("pauses when a possible send has neither measurement nor a supported estimate or commitment", () => {
    const unknown = attempt({ state: "unknown", amount: null });
    expect(run({ reconciliation: { attempts: [unknown] } })).toMatchObject({
      status: "paused", blockers: expect.arrayContaining(["local_exposure_unknown"]), projection: null,
    });
  });

  it("pauses with incomplete local coverage or an incompatible local attempt", () => {
    expect(run({ reconciliation: { localCoverage: { status: "partial", knownAt: NOW } } })).toMatchObject({
      status: "paused", blockers: expect.arrayContaining(["local_coverage_partial"]),
    });
    expect(run({ reconciliation: { attempts: [attempt({ scope: { ...scope, groupId: "elsewhere" } })] } })).toMatchObject({
      status: "paused", blockers: expect.arrayContaining(["local_scope_incompatible"]),
    });
  });

  it.each([
    ["0", "100", "within_estimate", "5", "0"],
    ["0.01", "99", "within_estimate", "4", "0"],
    ["0.02", "98", "estimate_exceeds_available", "3", "0"],
    ["0.05", "95", "exhausted", "0", "0"],
    ["0.1", "90", "exhausted", "0", "5"],
  ])("applies margin %s before comparing the estimate to available capacity", (margin, cap, status, available, excess) => {
    expect(run({ policy: { safetyMargin: margin } })).toMatchObject({ status, operationalCap: cap,
      projection: { availableConservative: available, excessConservative: excess } });
  });
});

describe("Quota Guard local ceiling and mode boundaries", () => {
  it("counts scoped local usage even if known not incentivized and exposes no remote balance", () => {
    const options = { source: "local_only", config: { localCap: "40" }, policy: { safetyMargin: "0.05" },
      reconciliation: { observations: [], attempts: [attempt({ incentive: "not-incentivized" }), estimated(), pending()] } };
    expect(run(options)).toMatchObject({
      source: "local_only", status: "estimate_exceeds_available", nominalLimit: "100", localCap: "40",
      operationalCap: "38", remote: null, externalUnreported: "unknown",
      projection: { basis: "local_cap_only", accountedExposure: { lower: "35", upper: "35" }, availableConservative: "3",
        possibleAdditionalOverlap: null },
    });
  });

  it("requires the local cap and additional external-exposure acceptance", () => {
    const options = input({ source: "local_only", config: { localCap: undefined } });
    options.config.riskAcceptance.externalUnknownAccepted = false;
    expect(evaluateQuotaGuard(options)).toMatchObject({ status: "paused", blockers: expect.arrayContaining([
      "invalid_local_cap", "local_only_external_risk_acceptance_required",
    ]) });
  });

  it.each(["observation", "quota_only", undefined])("does not calculate on behalf of %s", mode => {
    expect(run({ config: { mode } })).toEqual({ status: "paused", blockers: ["quota_guard_not_selected"], projection: null });
  });

  it.each([
    ["missing acceptance", () => undefined],
    ["revoked acceptance", consent => ({ ...consent, accepted: false })],
    ["old consent", consent => ({ ...consent, version: "older" })],
    ["old policy revision", consent => ({ ...consent, scope: { ...scope, policyRevision: "older" } })],
    ["wrong mode", consent => ({ ...consent, source: "local_only" })],
    ["future acceptance", consent => ({ ...consent, acceptedAt: NOW + 1 })],
  ])("pauses for %s", (_label, change) => {
    const options = input();
    options.config.riskAcceptance = change(options.config.riskAcceptance);
    expect(evaluateQuotaGuard(options)).toMatchObject({ status: "paused", blockers: expect.arrayContaining(["risk_acceptance_required"]) });
  });

  it.each([true, undefined])("requires explicit freedom from zero-charge policy when configured as %s", zeroAdditionalChargesRequired => {
    expect(run({ config: { zeroAdditionalChargesRequired } })).toMatchObject({
      status: "paused", blockers: expect.arrayContaining(["zero_charge_requirement"]), projection: null,
    });
  });

  it("rejects invalid or out-of-scope request estimates", () => {
    expect(run({ estimate: { amount: "0" } }).blockers).toContain("attempt_estimate_invalid");
    expect(run({ estimate: { model: "another-model" } }).blockers).toContain("attempt_estimate_unavailable_or_incompatible");
    expect(run({ estimate: { window: { start: START + DAY, end: START + 2 * DAY } } }).blockers)
      .toContain("attempt_estimate_unavailable_or_incompatible");
  });

  it("does not treat the UTC rollover or an unresolved cross-window attempt as zero", () => {
    const nextWindow = { start: START + DAY, end: START + 2 * DAY };
    const at = nextWindow.start + 10;
    const crossing = attempt({ state: "pending", amount: null, reserved: "5", knownAt: at,
      window: { start: nextWindow.start - 5, end: at } });
    expect(run({ reconciliation: { evaluatedAt: nextWindow.start } }).blockers).toContain("evaluation_outside_current_window");
    expect(run({ policy: { window: nextWindow }, estimate: { window: nextWindow }, reconciliation: {
      evaluatedAt: at, localCoverage: { status: "complete", knownAt: at }, attempts: [crossing],
    } })).toMatchObject({ status: "paused", remote: null, blockers: expect.arrayContaining([
      "remote_coverage_missing", "local_window_attribution_unknown",
    ]) });
  });

  it("does not consume future knowledge and does not issue a current projection for retrospective reads", () => {
    const future = attempt({ amount: "999", knownAt: NOW + 1 });
    expect(run({ reconciliation: { attempts: [attempt(), future] } }).accounting.observedLocal).toBe("20");
    expect(run({ reconciliation: { knowledgeAt: NOW + 1, attempts: [future] } }).blockers)
      .toContain("evaluation_outside_current_window");
  });

  it("pauses when a pending commitment starts exactly at the half-open evaluation cutoff", () => {
    const atCutoff = attempt({ state: "pending", amount: null, reserved: "9", knownAt: NOW,
      window: { start: NOW, end: NOW + 1 } });
    expect(run({ reconciliation: { attempts: [atCutoff] } })).toMatchObject({
      status: "paused", projection: null, blockers: expect.arrayContaining(["local_cutoff_attribution_unknown"]),
    });
  });

  it("uses integer accounting at the declared decimal precision", () => {
    const credits = { ...scope, unit: "credits" };
    const options = input({
      source: "local_only",
      policy: { scope: credits, scale: 2, limit: "1.21", safetyMargin: "0.1" },
      estimate: { scope: credits, amount: "0.01" },
      config: { localCap: "1.21" },
      reconciliation: { attempts: [attempt({ scope: credits, amount: "1.07" })] },
    });
    options.config.riskAcceptance.scope = credits;
    expect(evaluateQuotaGuard(options)).toMatchObject({
      operationalCap: "1.08", status: "within_estimate", projection: { availableConservative: "0.01" },
    });
  });
});

it("lets retained exposure explain the dedicated key only up to its reservation", () => {
  const usage = credentialTokens => guardUsage({ sharedAllowance: true, live: { externalTokens: "10", credentialTokens, previousTokens: "0" },
    observed: 100n, pending: 500n, retained: 300n });
  expect(usage("400")).toEqual({ local: 600n, organization: 610n }); // counted once
  expect(usage("401")).toEqual({ reason: "dedicated_usage_unattributed" });
});
