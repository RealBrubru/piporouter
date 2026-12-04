import assert from "node:assert/strict";
import { test } from "node:test";
import { planSmartRoute } from "../../src/lib/routing/smartRouter.js";

const at = Date.UTC(2026, 3, 25, 12);
const model = "openai/fixture-model";
const costKey = "fixture-shaped-request";
const modes = ["observation", "quota_only", "quota_guard", "budget_manager"];
const identity = number => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const fresh = { observedAt: at - 100, validUntil: at + 100 };
function candidate(number, mode = "observation", amount = "50") {
  const connectionId = identity(number);
  const source = { quota_only: "verified_quota", quota_guard: "reconciled_quota", budget_manager: "local_budget" }[mode];
  return { connectionId, provider: "openai", path: "direct", model, active: true,
    availability: { status: "available", ...fresh }, cooldownUntil: null, mode, operationalPath: "simulated_only",
    financial: source && { connectionId, model, mode, comparisonKey: costKey, status: "fits", quality: mode === "quota_only" ? "verified_bound" : "estimated",
      source, riskAcceptance: "valid", ...fresh },
    cost: amount === null ? null : { connectionId, model, basis: "estimated", comparisonKey: costKey, amount, currency: "USD", ...fresh } };
}

function input(candidates, overrides = {}) {
  const { policy = {}, access, ...rest } = overrides;
  return { strategy: "priority_order", evaluatedAt: at, candidates, request: {
    model, comparisonKey: costKey, access: access ?? { connectionIds: candidates.map(item => item.connectionId), models: [model] },
    policy: { allowedModes: modes, allowMonetarySpend: true, zeroAdditionalChargesRequired: false, ...policy },
  }, ...rest };
}
const codes = result => result.considered.map(row => row.reasons);

test("priority order respects the explicit list and ties deterministically regardless of enumeration", () => {
  const data = [candidate(3), candidate(1), candidate(4), candidate(2)];
  const config = { priorityOrder: [identity(4), identity(2)] };
  const result = planSmartRoute(input(data, config));
  assert.equal(result.state, "planned");
  assert.deepEqual(result.order, [4, 2, 1, 3].map(identity));
  assert.deepEqual(planSmartRoute(input([...data].reverse(), config)), result);
  assert.equal(result.dispatch, "not_authorized");
});

test("quota-first favors verified or reconciled capacity, while a local cap is not provider quota", () => {
  const localCap = candidate(3, "quota_guard");
  localCap.financial.source = "local_cap";
  const data = [candidate(1, "observation"), candidate(2, "quota_guard"), localCap, candidate(4, "quota_only"), candidate(5, "budget_manager")];
  const result = planSmartRoute(input(data, { strategy: "quota_first", priorityOrder: [identity(5), identity(3)] }));
  assert.deepEqual(result.order, [4, 2, 5, 3, 1].map(identity));
  assert.deepEqual(result.considered.filter(item => item.reasons.includes("applicable_quota_capacity")).map(item => item.connectionId),
    [2, 4].map(identity));
  assert.deepEqual(planSmartRoute(input([...data].reverse(), { strategy: "quota_first", priorityOrder: [identity(5), identity(3)] })), result);
});

test("lowest cost uses exact comparable USD estimates, explicit zero, and stable ties", () => {
  const data = [candidate(1, "budget_manager", "9007199254740994"), candidate(2, "observation", "9007199254740993"),
    candidate(3, "quota_only", "0"), candidate(4, "quota_guard", "9007199254740993"), candidate(5, "quota_only", null)];
  const config = { strategy: "lowest_estimated_cost", priorityOrder: [identity(4), identity(1)] };
  const result = planSmartRoute(input(data, config));
  assert.deepEqual(result.order, [3, 4, 2, 1].map(identity));
  assert.equal(result.considered[2].evidence.comparableAmountNanoUsd, "0");
  assert.deepEqual(result.considered[4].reasons, ["estimated_cost_unknown"]);
  assert.equal(result.considered[4].eligible, true);
  assert.equal(result.considered[4].included, false);
  assert.deepEqual(planSmartRoute(input([...data].reverse(), config)), result);
});

test("cost bases remain distinct and incompatible, stale or unknown estimates cannot win", () => {
  const data = Array.from({ length: 9 }, (_, index) => candidate(index + 1));
  for (const [index, basis] of ["theoretical", "measured_at_rate", "reported"].entries()) data[index].cost.basis = basis;
  data[3].cost.currency = "EUR";
  data[4].cost.comparisonKey = "other-shape";
  data[5].cost.validUntil = at;
  data[6].cost.amount = null;
  data[7].cost.amount = 0;
  data[8].cost.connectionId = identity(1);
  const result = planSmartRoute(input(data, { strategy: "lowest_estimated_cost" }));
  assert.equal(result.state, "no_comparable_estimates");
  assert.deepEqual(result.order, []);
  assert.deepEqual(result.considered.slice(0, 3).map(row => row.evidence.costBasis), ["theoretical", "measured_at_rate", "reported"]);
  assert.deepEqual(codes(result).flat(), [...Array(5).fill("estimated_cost_incompatible"), "estimated_cost_stale",
    "estimated_cost_unknown", "estimated_cost_unknown", "estimated_cost_incompatible"]);
});

test("access, canonical model, availability and cooldown gate even the administrator's first pick", () => {
  const data = Array.from({ length: 9 }, (_, index) => candidate(index + 1));
  data[1].model = "openai/other-model";
  data[2].active = false;
  data[3].cooldownUntil = at + 1;
  data[4].availability.status = "unavailable";
  data[5].availability.validUntil = at;
  data[6].availability.status = "unknown";
  data[7].cooldownUntil = undefined;
  data[8].path = "combo";
  const result = planSmartRoute(input(data, { priorityOrder: [identity(1), identity(2)],
    access: { connectionIds: data.slice(1).map(row => row.connectionId), models: [model] } }));
  assert.equal(result.state, "no_eligible_candidate");
  assert.deepEqual(result.order, []);
  assert.deepEqual(codes(result).flat(), ["connection_not_authorized", "model_not_authorized", "connection_inactive",
    "connection_in_cooldown", "connection_unavailable", "availability_stale", "availability_unknown", "cooldown_unknown", "unsupported_candidate"]);
  const available = candidate(10);
  available.cooldownUntil = at;
  assert.deepEqual(planSmartRoute(input([available])).order, [identity(10)]);
  assert.deepEqual(codes(planSmartRoute(input([available], { access: { connectionIds: [identity(10)], models: [] } }))),
    [["model_not_authorized"]]);
});

test("exhaustion, stale evidence, insufficient evidence and invalid consent fail before ranking", () => {
  const data = [candidate(1, "quota_only"), candidate(2, "budget_manager"), candidate(3, "quota_guard"),
    candidate(4, "quota_guard"), candidate(5, "quota_only"), candidate(6, "quota_only"), candidate(7, "quota_only"),
    candidate(8, "budget_manager"), candidate(9, "quota_guard"), candidate(10, "quota_only")];
  data[0].financial.status = "exhausted";
  data[1].financial.status = "exhausted";
  delete data[2].financial.riskAcceptance;
  data[3].financial.riskAcceptance = "invalid";
  data[4].financial.quality = "estimated";
  data[5].financial.observedAt = at + 1;
  data[6].financial.status = "unknown";
  data[7].financial.model = "openai/other-model";
  data[8].financial.validUntil = at;
  data[9].financial.comparisonKey = "different-request-shape";
  for (const strategy of ["priority_order", "quota_first", "lowest_estimated_cost"]) {
    const result = planSmartRoute(input(data, { strategy }));
    assert.equal(result.state, "no_eligible_candidate");
    assert.deepEqual(codes(result).flat(), ["quota_unavailable", "budget_exhausted", "risk_acceptance_required",
      "risk_acceptance_required", "financial_evidence_insufficient", "financial_evidence_stale",
      "financial_capacity_unknown", "financial_evidence_unavailable", "financial_evidence_stale", "financial_evidence_unavailable"]);
    assert.equal(result.considered[9].evidence.financialStatus, "unknown");
  }
});

test("strict zero-charge policies exclude estimated modes and conventional routing", () => {
  const data = [candidate(1), candidate(2, "quota_guard"), candidate(3, "budget_manager"), candidate(4, "quota_only")];
  const result = planSmartRoute(input(data, { policy: { zeroAdditionalChargesRequired: true } }));
  assert.deepEqual(result.order, [identity(4)]);
  for (const row of result.considered.slice(0, 3)) assert.deepEqual(row.reasons, ["zero_additional_charges_required"]);
  assert.equal(result.considered[3].limitations[0], "real_dispatch_unavailable");
  assert.equal(result.dispatch, "not_authorized");
});

test("quota exhaustion does not create fallback into a monetary or unlisted protection mode", () => {
  const data = [candidate(1, "quota_only"), candidate(2, "budget_manager"), candidate(3), candidate(4, "quota_guard")];
  data[0].financial.status = "exhausted";
  const denied = planSmartRoute(input(data, { strategy: "quota_first", policy: { allowMonetarySpend: false } }));
  assert.equal(denied.state, "no_eligible_candidate");
  assert.deepEqual(codes(denied), [["quota_unavailable"], ...Array(3).fill(["monetary_spend_not_allowed"])]);
  const limited = planSmartRoute(input(data, { strategy: "quota_first",
    policy: { allowedModes: ["quota_only"], allowMonetarySpend: true } }));
  assert.deepEqual(limited.order, []);
  assert.equal(limited.considered[1].reasons[0], "protection_mode_not_allowed");
});

test("saved or simulated candidates remain distinct from a real dispatch authorization", () => {
  const configured = candidate(1, "budget_manager");
  configured.operationalPath = "unsupported";
  const result = planSmartRoute(input([configured]));
  assert.deepEqual(result.order, [identity(1)]);
  assert.deepEqual(result.considered[0].limitations, ["real_dispatch_unavailable"]);
  assert.equal(result.dispatch, "not_authorized");
  configured.operationalPath = "ready_for_revalidation";
  const reviewed = planSmartRoute(input([configured]));
  assert.deepEqual(reviewed.considered[0].limitations, ["dispatch_revalidation_required"]);
  assert.equal(reviewed.dispatch, "not_authorized");
  delete configured.financial;
  assert.equal(planSmartRoute(input([configured])).state, "no_eligible_candidate");
});

test("ambiguous candidates, invalid preferences and incomplete policies are rejected", () => {
  const duplicate = [candidate(1), candidate(1, "quota_only")];
  assert.equal(planSmartRoute(input(duplicate)).state, "invalid_input");
  assert.equal(planSmartRoute(input([candidate(1)], { priorityOrder: [identity(1), identity(1)] })).state, "invalid_input");
  assert.equal(planSmartRoute(input([candidate(1)], { policy: { allowMonetarySpend: undefined } })).state, "invalid_input");
  assert.equal(planSmartRoute(input([], { strategy: "unknown" })).state, "invalid_input");
  assert.equal(planSmartRoute(input([candidate(1)], { priorityOrder: Array(1) })).state, "invalid_input");
  assert.equal(planSmartRoute(input([])).state, "no_eligible_candidate");
});

test("the planner leaves frozen snapshots untouched and outputs only allowlisted evidence", t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", () => { calls++; throw new Error("unexpected network"); });
  const entry = candidate(1, "budget_manager");
  const privateText = "fixture-confidential-value";
  entry.credential = privateText;
  entry.fingerprint = privateText;
  entry.prompt = privateText;
  entry.financial.detail = privateText;
  entry.cost.detail = privateText;
  const snapshot = input([entry]);
  function freeze(value) {
    if (value && typeof value === "object") {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
  }
  freeze(snapshot);
  const before = JSON.stringify(snapshot);
  const result = planSmartRoute(snapshot);
  assert.equal(JSON.stringify(snapshot), before);
  assert.equal(calls, 0);
  assert(!JSON.stringify(result).includes(privateText));
  assert.equal(result.dispatch, "not_authorized");
});
