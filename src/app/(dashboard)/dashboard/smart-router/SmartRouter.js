"use client";

import { Fragment, useEffect, useState, useSyncExternalStore } from "react";
import { getCurrentLocale, onLocaleChange, translate as t } from "@/i18n/runtime";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";
import Select from "@/shared/components/Select";

import AnthropicResources from "./AnthropicResources";
import CopilotResources from "./CopilotResources";
import GeminiResources, { GeminiEconomics } from "./GeminiResources";

const strategies = {
  priority_order: "Priority Order", quota_first: "Quota First", lowest_estimated_cost: "Lowest Estimated Cost",
};
const modes = { quota_only: "Quota Only", quota_guard: "Quota Guard", budget_manager: "Budget Manager", observation: "Observation" };
const labels = {
  authentication_required: "Sign in with an administrative session.",
  local_admin_required: "A local administrative session is required.",
  router_preferences_changed: "The configuration changed. Refresh and try again.",
  invalid_router_preferences: "Check the routing preferences and try again.",
  invalid_router_simulation: "Enter a supported model, a short text, and an output limit from 1 to 256.",
  direct_local_key_required: "Select an active local key.",
  local_key_policy_unavailable: "The local key or its policy is unavailable.",
  restricted_local_key_required: "This path requires a local key with a connection allowlist.",
  unsupported_direct_model: "This model name overlaps with an alias or combo.",
  unsupported_direct_request: "This request is outside the supported OpenAI text format.",
  unsupported_candidate: "This connection is outside the supported direct path.",
  connection_not_authorized: "Connection excluded by the local key.",
  model_not_authorized: "Model excluded by the local key.",
  connection_inactive: "Connection inactive.",
  connection_unavailable: "Connection marked unavailable.",
  availability_unknown: "No recent direct response is recorded.",
  availability_stale: "Availability evidence has expired.",
  availability_read_failed: "Availability evidence could not be read.",
  availability_evidence_incompatible: "Prior activity could not establish availability for this connection and model.",
  availability_evidence_conflict: "Direct availability observations conflict.",
  cooldown_unknown: "Cooldown information is invalid.",
  connection_in_cooldown: "Connection is in cooldown.",
  protection_mode_not_allowed: "Protection mode excluded by preferences.",
  protection_mode_conflict: "The connection has conflicting protection settings.",
  zero_additional_charges_required: "This resource requires zero additional charges.",
  monetary_spend_not_allowed: "Possible monetary charges are excluded by preferences.",
  financial_evidence_unavailable: "Financial evidence is missing.",
  financial_evidence_stale: "Financial evidence has expired.",
  financial_evidence_insufficient: "Financial evidence is insufficient for this mode.",
  financial_capacity_unknown: "Capacity could not be determined.",
  risk_acceptance_required: "Current risk acceptance could not be verified.",
  budget_manager_acceptance_required: "Current risk acceptance could not be verified.",
  budget_exhausted: "Budget cannot cover this request.",
  quota_unavailable: "Quota cannot cover this request.",
  quota_exhausted: "Quota cannot cover this request.",
  estimated_cost_unknown: "No current cost estimate is available.",
  estimated_cost_incompatible: "The estimate is outside the comparison.",
  estimated_cost_stale: "The cost estimate has expired.",
  applicable_quota_capacity: "Applicable quota capacity is recorded.",
  strict_submission_bound_unavailable: "A verified bound for this request is missing.",
  guard_binding_unverified: "The Guard credential binding is unverified.",
  guard_policy_unavailable: "The saved Guard policy is unavailable.",
  guard_estimate_unavailable: "Guard cannot estimate this request.",
  guard_coverage_unavailable: "Current Guard coverage could not be verified.",
  admission_epoch_unavailable: "The Guard coverage epoch is unavailable.",
  admission_inventory_changed: "The Guard coverage inventory changed.",
  quota_credential_conflict: "This credential conflicts with a protected connection.",
  budget_verification_unavailable: "Budget verification material is unavailable.",
  budget_manager_estimate_unavailable: "Budget pricing cannot estimate this request.",
  budget_manager_price_unknown: "A required budget rate is missing.",
  budget_manager_credential_changed: "The credential changed or is unavailable.",
  budget_manager_policy_changed: "The policy changed. Save the assignment and accept again.",
  budget_manager_tariff_changed: "The tariff changed. Save the assignment and accept again.",
  missing_day_opening: "The accounting day has not been opened.",
  policy_changed_since_opening: "The accounting policy changed after the day opened.",
  daily_limit_reached: "The daily limit is exhausted.",
  monthly_limit_reached: "The monthly limit is exhausted.",
  exceeds_daily_capacity: "The estimate exceeds daily capacity.",
  exceeds_monthly_capacity: "The estimate exceeds monthly capacity.",
};
const availability = { available: "Recently observed", unavailable: "Unavailable", stale: "Evidence expired", unknown: "No direct evidence" };

function availabilityLabel(evidence) {
  if (evidence.availability === "unavailable" && evidence.availabilitySource === "direct_response") return "Observed unavailable";
  if (evidence.coldStart === "allowed") return "Unknown availability · Cold Start allowed";
  if (evidence.coldStart === "disabled") return "No observations · Cold Start disabled";
  return availability[evidence.availability];
}

function effectiveFinancialPolicy(preferences) {
  if (preferences.zeroAdditionalChargesRequired) {
    return preferences.allowMonetarySpend
      ? "Zero additional charges takes precedence over monetary permission. Only Quota Only can qualify."
      : "Zero additional charges is required. Only Quota Only can qualify.";
  }
  return preferences.allowMonetarySpend
    ? "Possible charges are considered only for allowed modes that meet their existing policies and requirements."
    : "Possible charges are excluded. Only Quota Only can qualify.";
}
const capacity = { fits: "Fits the assessed capacity", exhausted: "Insufficient capacity", unknown: "Unknown" };
const sources = { verified_quota: "Verified quota", reconciled_quota: "Reconciled quota estimate",
  local_cap: "Local cap estimate", local_budget: "Local monetary budget" };
const paths = { ready_for_revalidation: "Requires revalidation", simulated_only: "Simulated path", unsupported: "Operational path unavailable" };
const costStates = { unknown: "Unknown", stale: "Stale estimate", incompatible: "Incomparable estimate" };
const explained = code => t(labels[code] ?? "Smart Router information is unavailable.");
const selectOptions = values => Object.entries(values).map(([value, label]) => ({ value, label: t(label) }));
const formClass = "flex min-w-0 flex-col gap-4";

function exactUsd(amount, locale) {
  if (amount == null) return null;
  const units = BigInt(amount);
  const fraction = (units % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "").padEnd(2, "0");
  const format = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", currencyDisplay: "code" });
  return format.formatToParts(units / 1_000_000_000n).map(part => part.type === "fraction" ? fraction : part.value).join("");
}

async function api(input, signal) {
  const resourceParameter = {
    read_copilot_resources: "copilotAccount",
    read_anthropic_resource: "anthropicResource",
  }[input?.action];
  const url = resourceParameter
    ? "/api/smart-router?" + new URLSearchParams({ [resourceParameter]: input.id }) : "/api/smart-router";
  const response = await fetch(url, { cache: "no-store", signal,
    ...(input && !resourceParameter && { method: "POST", headers: { "Content-Type": "application/json", "x-smart-router-admin": "1" }, body: JSON.stringify(input) }) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(), { code: result.code ?? "router_information_unavailable" });
  return result;
}

function Choice({ id, label, ...props }) {
  return <div className="min-w-0">
    <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-text-main">{t(label)}</label>
    <Select id={id} placeholder={t("Select an option")} {...props} />
  </div>;
}

function Check({ label, ...props }) {
  return <label className="flex items-start gap-2 text-sm">
    <input className="mt-0.5 shrink-0 accent-primary" type="checkbox" {...props} />
    <span>{t(label)}</span>
  </label>;
}

function Preferences({ value, connections, name, onChange, save, busy, dirty }) {
  const [selected, setSelected] = useState("");
  const { priorityOrder, allowedModes } = value;
  const change = patch => onChange({ ...value, ...patch });
  function move(index, offset) {
    const next = [...priorityOrder];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    change({ priorityOrder: next });
  }
  const available = connections.filter(item => !priorityOrder.includes(item.id));
  return <Card title={t("Routing preferences")} icon="tune">
    <form className={formClass} onSubmit={event => { event.preventDefault(); save(); }}>
      <Choice id="router-strategy" label="Strategy" value={value.strategy} options={selectOptions(strategies)}
        onChange={event => change({ strategy: event.target.value })} />
      <Check label="Allow Cold Start for connections without observations" checked={value.allowColdStart}
        onChange={event => change({ allowColdStart: event.target.checked })} />
      <p className="text-xs text-text-muted">{t("Cold Start applies only to availability. Key permissions and financial protections still apply.")}</p>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-medium">{t("Connection priority")}</legend>
        <p className="text-xs text-text-muted">{t("Priorities order eligible connections. Key permissions still control access.")}</p>
        <ol className="list-decimal space-y-2 pl-5">
          {priorityOrder.map((id, index) => <li key={id} className="text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words">{name(id)}</span>
              <div className="flex flex-wrap gap-1">
                <Button type="button" size="sm" variant="ghost" disabled={index === 0 || busy}
                  onClick={() => move(index, -1)}>{t("Move up")}</Button>
                <Button type="button" size="sm" variant="ghost" disabled={index === priorityOrder.length - 1 || busy}
                  onClick={() => move(index, 1)}>{t("Move down")}</Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy}
                  onClick={() => change({ priorityOrder: priorityOrder.filter(item => item !== id) })}>{t("Remove")}</Button>
              </div>
            </div>
          </li>)}
        </ol>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <Choice id="router-connection" label="Connection" value={selected} onChange={event => setSelected(event.target.value)}
              options={available.map(item => ({ value: item.id, label: name(item.id) }))} />
          </div>
          <Button type="button" variant="secondary" disabled={busy || !available.some(item => item.id === selected) || priorityOrder.length >= 100}
            onClick={() => { change({ priorityOrder: [...priorityOrder, selected] }); setSelected(""); }}>{t("Add to priority")}</Button>
        </div>
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-medium">{t("Allowed protection modes")}</legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {Object.entries(modes).map(([mode, label]) => <Check key={mode} label={label} checked={allowedModes.includes(mode)}
            onChange={event => change({ allowedModes: event.target.checked ? [...allowedModes, mode] : allowedModes.filter(item => item !== mode) })} />)}
        </div>
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-medium">{t("Financial permissions")}</legend>
        <Check label="Consider possible monetary charges" checked={value.allowMonetarySpend}
          onChange={event => change({ allowMonetarySpend: event.target.checked })} />
        <p className="text-xs text-text-muted">{t("Quota Guard can incur charges. Its recorded risk acceptance and existing policies still apply.")}</p>
        <Check label="Require zero additional charges" checked={value.zeroAdditionalChargesRequired}
          onChange={event => change({ zeroAdditionalChargesRequired: event.target.checked })} />
        <p className="text-sm font-medium" aria-live="polite">{t(effectiveFinancialPolicy(value))}</p>
      </fieldset>
      <Button type="submit" icon="save" className="self-start" disabled={!dirty || busy}>{t("Save preferences")}</Button>
    </form>
  </Card>;
}

function Simulation({ keys, run, busy, dirty }) {
  const [selection, setSelection] = useState("");
  if (!keys.length) return <Card title={t("Simulate a request")}><p className="text-sm">{t("No active local keys are available.")}</p></Card>;
  return <Card title={t("Simulate a request")} icon="science">
    <form className={formClass} onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      run({ action: "simulate", keyId: selection, model: form.get("model").trim(), text: form.get("text"),
        maxCompletionTokens: Number(form.get("maxCompletionTokens")) });
    }}>
      <Choice id="router-key" label="Local API key" value={selection} required onChange={event => setSelection(event.target.value)}
        options={keys.map(({ id, name }) => ({ value: id, label: name ?? t("Unnamed key") + " · " + id.slice(0, 8) }))} />
      <Input id="router-model" name="model" label={t("Canonical model")} placeholder="openai/model · gemini/model" maxLength={128} required />
      <Input id="router-output" name="maxCompletionTokens" label={t("Maximum output tokens")} type="number" min={1} max={256} defaultValue={16} required />
      <div>
        <label htmlFor="router-text" className="mb-1.5 block text-sm font-medium">{t("Sample text")}</label>
        <textarea id="router-text" name="text" rows={3} required maxLength={2048}
          className="w-full rounded-lg bg-surface-2 p-3 text-base text-text-main sm:text-sm" />
        <p className="mt-1 text-xs text-text-muted">{t("Use non-sensitive text up to 2,048 bytes. The simulation does not store it.")}</p>
      </div>
      {dirty && <p className="text-sm">{t("Save your preferences before simulating.")}</p>}
      <Button type="submit" icon="play_arrow" className="self-start" disabled={busy || dirty || !selection}>{t("Simulate")}</Button>
    </form>
  </Card>;
}

const economicReasons = {
  unsupported_economic_context: "Economic diagnostics are available for direct OpenAI API key connections.",
  economic_evidence_unavailable: "Economic evidence could not be read.",
  quota_binding_unavailable: "No active quota binding was found.",
  quota_binding_incompatible: "The quota binding is incompatible with the current connection.",
  quota_group_conflict: "The model matches conflicting quota groups.",
  quota_group_unclassified: "The model has no matching nominal quota group.",
  unsupported_quota_window: "This quota window is outside the supported UTC token scope.",
  provider_observation_unavailable: "No usable provider observation was found for this UTC day.",
  provider_observation_stale: "The provider observation has expired.",
  credential_scope_unverified: "The observation cannot be verified for the current credential and window.",
  conflicting_provider_observations: "Provider records conflict for this credential and model.",
  matching_incentive_unobserved: "No matching incentivized usage was observed.",
  additional_charge_exclusion_unproven: "Available evidence does not rule out additional charges.",
  other_provider_tier_observed: "The provider reported usage in another service tier.",
  positive_request_estimate: "The request has a positive cost estimate.",
  provider_credit_balance_unavailable: "No attributable provider credit balance is available.",
  billable_usage_unattributed: "No attributable billed usage is available.",
  reference_tariff_unavailable: "No applicable catalog reference tariff was found.",
  applicable_request_estimate_unavailable: "No applicable estimate was produced for this request.",
  applicable_historical_tariff_unavailable: "There is no measured usage with an applicable historical tariff for this request.",
  reported_charge_unattributed: "No reported charge can be attributed to this connection and model.",
  organization_charge_unattributed: "Reported organization costs cannot be attributed to this connection and model.",
};

const economicSources = {
  connection_configuration: "Connection configuration",
  quota_group_configuration: "Nominal quota configuration",
  collector_usage: "Collector Usage",
  collector_costs: "Collector Costs",
  bundled_catalog: "PipoRouter catalog",
  local_budget: "Budget Manager estimate",
};

const economicScopes = {
  connection: "Connection",
  organization_group: "Organization quota group",
  credential_model: "Credential and model",
  organization: "Organization",
  provider_model: "Provider and model",
  connection_model: "Connection and model",
};

function EconomicDetails({ economics, locale, dateFormat }) {
  const { access, consumption, exposure, valuation } = economics;
  const time = value => dateFormat.format(value) + " UTC";
  const rows = access?.status === "configured" ? [
    ["Access", access, t("API key · plan unknown")],
    ["Nominal quota", consumption.quota, consumption.quota.nominalLimit != null &&
      `${consumption.quota.nominalLimit} ${t(consumption.quota.unit === "tokens" ? "tokens" : "configured units")}`],
    ["Incentivized usage", consumption.incentives, consumption.incentives.amount != null &&
      `${consumption.incentives.amount} ${t("tokens")}`],
    ["Additional charges", exposure, exposure.status === "possible" && t("Possible")],
    ["Reference price", valuation.reference, valuation.reference.status === "known" &&
      `USD / 1M · ${t("Input")}: ${valuation.reference.rates.input} · ${t("Cached input")}: ${valuation.reference.rates.cachedInput ?? t("Unknown")} · ${t("Output")}: ${valuation.reference.rates.output}`],
    ["Request estimate", valuation.estimate, exactUsd(valuation.estimate.amountNanoUsd, locale)],
    ["Calculated cost", valuation.calculated],
    ["Reported charges", valuation.reported],
    ["Promotional credits", consumption.promotionalCredits],
    ["Purchased credits", consumption.purchasedCredits],
    ["Billed usage", consumption.billable],
  ] : [];

  return <details className="border-t border-border-subtle pt-2">
    <summary className="cursor-pointer font-medium">{t("Resource economics")}</summary>
    {rows.length === 0
      ? <p className="mt-2 text-text-muted">{t(economicReasons[economics.reason ?? access?.reason] ?? "Unknown")}</p>
      : <dl className="mt-2 grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr]">
        {rows.map(([label, fact, value]) => <Fragment key={label}>
          <dt className="text-text-muted">{t(label)}</dt>
          <dd className="break-words">
            {value || t("Unknown")}
            {fact.reason && <span className="block text-text-muted">{t(economicReasons[fact.reason] ?? "Unknown")}</span>}
            {fact.source && <span className="block text-text-muted">{t(economicSources[fact.source])} · {t(economicScopes[fact.scope])}</span>}
            {fact.verifiedOn && <span className="block text-text-muted">{t("Reference tariff verified on")} {fact.verifiedOn}</span>}
            {fact.window && <span className="block text-text-muted">{time(fact.window.start)} – {time(fact.window.end)}</span>}
            {fact.validUntil != null && <span className="block text-text-muted">{t("Valid until")} {time(fact.validUntil)}</span>}
          </dd>
        </Fragment>)}
      </dl>}
  </details>;
}

function Decision({ result, name, locale }) {
  const { plan, diagnostics, reason } = result;
  const issues = new Map(diagnostics.map(item => [item.connectionId, item]));
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium", timeZone: "UTC" });
  return <Card title={t("Simulation result")} icon="route">
    <div className="space-y-4" aria-live="polite">
      <p className="text-sm">{t("Strategy")}{": "}{t(strategies[plan.strategy])} · {t("Dispatch not authorized")}</p>
      {reason && <p className="text-sm">{explained(reason)}</p>}
      {plan.state === "no_eligible_candidate" && <p className="font-medium">{t("No eligible connections.")}</p>}
      {plan.state === "no_comparable_estimates" && <p className="font-medium">{t("No comparable cost estimates.")}</p>}
      {plan.order.length > 0 && <div>
        <h3 className="font-medium">{t("Proposed order")}</h3>
        <ol className="ml-5 mt-1 list-decimal space-y-1 text-sm">{plan.order.map(id => <li key={id} className="break-words">{name(id)}</li>)}</ol>
      </div>}
      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
        {plan.considered.map(item => {
          const e = item.evidence;
          const issue = issues.get(item.connectionId)?.issue;
          const reasons = [...new Set([...item.reasons.filter(code => !["eligible_for_planning", "availability_cold_start"].includes(code)),
            ...(issue ? [issue] : [])].map(explained))];
          return <article key={item.connectionId} className="min-w-0 space-y-2 rounded-lg border border-border-subtle bg-surface-2 p-3 text-sm">
            <h3 className="break-words font-semibold">{name(item.connectionId)}</h3>
            <p>{t(modes[item.mode])} · {t(item.eligible ? "Eligible for planning" : "Excluded from planning")}</p>
            <dl className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr]">
              <dt className="text-text-muted">{t("Availability")}</dt><dd>{t(availabilityLabel(e))}</dd>
              {e.availabilityObservedAt !== null && <>
                <dt className="text-text-muted">{t("Last direct response")}</dt>
                <dd><time dateTime={new Date(e.availabilityObservedAt).toISOString()}>{dateFormat.format(e.availabilityObservedAt)} UTC</time></dd>
              </>}
              <dt className="text-text-muted">{t("Operational path")}</dt><dd>{t(paths[e.operationalPath] ?? "Operational path unavailable")}</dd>
              <dt className="text-text-muted">{t("Financial capacity")}</dt><dd>{t(capacity[e.financialStatus])}{e.financialSource !== "unknown" && <> · {t(sources[e.financialSource])}</>}</dd>
              <dt className="text-text-muted">{t("Estimated cost")}</dt><dd className="break-all">{exactUsd(e.comparableAmountNanoUsd, locale) ?? t(costStates[e.costStatus] ?? "Unknown")}</dd>
            </dl>
            {reason !== "model_not_authorized" && reasons.length > 0 && <ul className="list-disc space-y-1 pl-5 text-text-muted">
              {reasons.map(text => <li key={text}>{text}</li>)}
            </ul>}
            {e.geminiEconomics && <GeminiEconomics evidence={e.geminiEconomics} />}
            {e.resourceEconomics && <EconomicDetails economics={e.resourceEconomics} locale={locale} dateFormat={dateFormat} />}
          </article>;
        })}
      </div>
    </div>
  </Card>;
}

const freeStates = {
  listed_for_credential: "Listed for this credential", not_listed_for_credential: "Missing from the credential catalog",
  model_removed: "Removed from the catalog", expired: "Evidence expired", indeterminate: "Unknown",
  listed_active: "Endpoint listed as active", endpoint_unavailable: "Endpoint unavailable",
  zero_verified: "Zero tariff verified", price_changed: "Nonzero price on an advertised free variant",
  nonzero: "Nonzero tariff", zero_observed: "Zero charge observed", nonzero_observed: "Nonzero charge observed",
  rate_limited: "Rate limit observed",
  complete: "Complete", settled: "Settled", not_evaluated: "Not evaluated",
  expiration_announced: "Model expiration announced", expiration_date_passed: "Model expiration date passed",
};

function FreeEvidence({ evidence, locale }) {
  const [, tick] = useState(0);
  const at = Date.now();
  useEffect(() => {
    const deadlines = [evidence.credentialEvidence?.validUntil, ...evidence.routes.map(route => route.evidence?.validUntil)]
      .filter(until => Number.isSafeInteger(until) && until > at);
    if (!deadlines.length) return;
    const timer = setTimeout(() => tick(value => value + 1), Math.max(0, Math.min(...deadlines) - Date.now()));
    return () => clearTimeout(timer);
  }, [at, evidence]);
  const label = value => t(freeStates[value] ?? "Unknown");
  const date = at => Number.isSafeInteger(at) ? new Date(at).toLocaleString(locale) : t("Unknown");
  const credentialExpired = evidence.credentialEvidence?.validUntil <= at;
  return <div className="space-y-2 border-t border-border pt-3 text-sm">
    <p className="break-all font-medium">{evidence.model}</p>
    <p>{evidence.freeAdvertised ? t("Advertised as free") : t("Free status not advertised")}</p>
    <p>{label(credentialExpired ? "expired" : evidence.credentialAvailability)} · {date(evidence.credentialEvidence?.validUntil)}</p>
    {evidence.expirationDate && <p>{label(credentialExpired ? "expired" : evidence.lifecycle)} · {evidence.expirationDate} UTC</p>}
    {evidence.routes.map((route, i) => <div key={i} className="break-words text-text-muted">
      <p>{route.tag ?? t("Unknown")} · {label(route.evidence?.validUntil <= at ? "expired" : route.pricing)}
        {" · "}{label(route.evidence?.validUntil <= at ? "expired" : route.availability)}</p>
      <p>{route.evidence?.source} · {date(route.evidence?.observedAt)} · {t("Valid until")} {date(route.evidence?.validUntil)}</p>
      {route.rates && <p>{t("Input / output USD per million tokens")} · {route.rates.input} / {route.rates.output}</p>}
      {route.supportsOutputLimit && <p>{t("Maximum output tokens")} · {route.maxOutputTokens ?? t("Unknown")}</p>}
    </div>)}
    <p>{t("Key spending capacity")} · {evidence.keySpendLimit?.evidence.validUntil > at && evidence.keySpendLimit.remainingUsd != null
      ? "USD " + evidence.keySpendLimit.remainingUsd : t("Unknown")}</p>
    <p>{t("Free request capacity")} · {label(evidence.freeRequestCapacity)}</p>
    {evidence.history?.outcome === "rate_limited" && <p>{label("rate_limited")} · {date(evidence.history.observedAt)}</p>}
    <p>{t("Historical provider charge")} · {label(evidence.history?.pricing)}
      {evidence.history?.reportedChargeUsd != null && <> · USD {evidence.history.reportedChargeUsd} · {date(evidence.history.observedAt)}</>}</p>
    {evidence.history && <dl className="grid grid-cols-2 gap-1 text-text-muted">
      <dt>{t("Transport")}</dt><dd>{evidence.history.httpStatus ? "HTTP " + evidence.history.httpStatus : t("Unknown")}</dd>
      <dt>{t("Usage measurement")}</dt><dd>{label(evidence.history.measurement)}</dd>
      <dt>{t("Financial settlement")}</dt><dd>{label(evidence.history.settlement)}</dd>
      <dt>{t("Functional response")}</dt><dd>{label(evidence.history.functionalResponse)}</dd>
      {evidence.history.returnedModel && <><dt>{t("Returned model")}</dt><dd className="break-all">{evidence.history.returnedModel}</dd></>}
    </dl>}
  </div>;
}

const lifecycleLabels = {
  model_added: "Model listed", free_variant_added: "Free variant listed", model_removed: "Removed from the catalog",
  expiration_announced: "Model expiration announced", credential_listing_changed: "Credential catalog visibility changed",
  expiration_date_passed: "Model expiration date passed",
  price_changed: "Price changed", price_class_changed: "Zero or paid pricing changed",
  endpoint_added: "Endpoint listed", endpoint_status_changed: "Endpoint availability changed",
  endpoint_output_limit_changed: "Endpoint output limit changed", key_limit_changed: "Key limit changed",
  endpoint_collection_failed: "Endpoint lookup failed",
  account_credits_changed: "Account credits changed", succeeded: "Metadata collected", rate_limited: "Rate limit observed",
  partial_response: "Partial metadata response", authorization: "Provider authorization declined",
  lookup_failed: "Metadata lookup failed", http_error: "Provider metadata request failed", configuration: "Configuration unavailable",
  busy: "Collection already running", backoff: "Collection is waiting for its next retry", disabled: "Collection runtime disabled",
  superseded: "Connection settings changed during collection", unavailable: "Collection unavailable", cancelled: "Collection cancelled",
};

function OpenRouterLifecycle({ connection, runtimeEnabled, locale }) {
  const [view, setView] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [minutes, setMinutes] = useState("15");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const display = code => t(lifecycleLabels[code] ?? "Unknown");
  const date = at => Number.isSafeInteger(at) ? new Date(at).toLocaleString(locale) : t("Unknown");
  const apply = data => {
    setView(data.lifecycle);
    setEnabled(data.lifecycle.enabled);
    setMinutes(String(data.lifecycle.intervalMinutes));
  };
  useEffect(() => {
    const controller = new AbortController();
    api({ action: "read_openrouter_lifecycle", connectionId: connection }, controller.signal)
      .then(data => { if (!controller.signal.aborted) apply(data); })
      .catch(() => { if (!controller.signal.aborted) setMessage("lookup_failed"); });
    return () => controller.abort();
  }, [connection]);
  async function submit(action, fields) {
    setBusy(true);
    setMessage(null);
    try {
      const data = await api({ action, connectionId: connection, ...fields });
      apply(data);
      if (data.refresh) setMessage(data.refresh.state);
    } catch {
      setMessage("lookup_failed");
    } finally { setBusy(false); }
  }
  return <div className="space-y-3 border-t border-border pt-3 text-sm">
    <p className="font-medium">{t("Periodic resource discovery")}</p>
    {!runtimeEnabled && <p className="text-text-muted">{display("disabled")}</p>}
    {view?.credentialChanged && <p role="status">{t("Save discovery settings again for the rotated credential.")}</p>}
    {view && <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
      event.preventDefault();
      submit("configure_openrouter_lifecycle", { enabled, intervalMinutes: Number(minutes) });
    }}>
      <Check label="Enable periodic collection" checked={enabled} disabled={busy}
        onChange={event => setEnabled(event.target.checked)} />
      <Input label={t("Interval in minutes")} type="number" min={1} max={1440} required value={minutes}
        onChange={event => setMinutes(event.target.value)} disabled={busy} />
      <Button type="submit" size="sm" disabled={busy}>{t("Save collection settings")}</Button>
    </form>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="secondary" size="sm" disabled={!runtimeEnabled || busy}
        onClick={() => submit("refresh_openrouter_lifecycle")}>{t("Collect resource metadata")}</Button>
      <Button type="button" variant="secondary" size="sm" disabled={busy}
        onClick={() => submit("read_openrouter_lifecycle")}>{t("Read collection status")}</Button>
    </div>
    {message && <p role="status">{display(message)}</p>}
    {view && <dl className="grid grid-cols-2 gap-1 text-text-muted">
      <dt>{t("Last successful collection")}</dt><dd>{date(view.lastSuccess)}</dd>
      <dt>{t("Last collection attempt")}</dt><dd>{view.inProgress ? display("busy") :
        view.lastAttempt ? display(view.lastAttempt.code) + " · " + date(view.lastAttempt.finishedAt) : t("Unknown")}</dd>
      <dt>{t("Next scheduled collection")}</dt><dd>{view.enabled && runtimeEnabled ? date(view.nextAt) : t("Unknown")}</dd>
      <dt>{t("Account credit evidence")}</dt><dd>{view.credits?.remaining != null
        ? "USD " + view.credits.remaining + " · " + date(view.credits.evidence.observedAt) : t("Unknown")}</dd>
    </dl>}
    {view?.history.length > 0 && <details>
      <summary>{t("Recent collection changes and failures")}</summary>
      <ul className="mt-2 space-y-2">
        {view.history.map((run, index) => <li key={index}>
          <p>{date(run.finishedAt)} · {display(run.code)}</p>
          <ul className="ml-4 list-disc">
            {run.changes.map((change, i) => <li key={i} className="break-all">
              {display(change.kind)} {[change.model, change.endpoint, change.component].filter(Boolean).join(" · ")}
              {change.before != null && " · " + String(change.before) + " → " + String(change.after)}
              {change.before == null && change.after != null && " · " + (change.kind === "endpoint_collection_failed"
                ? display(change.after) : String(change.after))}
            </li>)}
          </ul>
          {run.changeCount > run.changes.length && <p>{t("Changes shown")} · {run.changes.length}/{run.changeCount}</p>}
        </li>)}
      </ul>
    </details>}
  </div>;
}

function FreeDiscovery({ connections, protectedEvidence, locale, runtimeEnabled }) {
  const [connection, setConnection] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState([]);
  const [evidence, setEvidence] = useState(null);
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  async function load(action) {
    setBusy(true);
    setStatus(null);
    setEvidence(null);
    try {
      const result = await api({ action, connectionId: connection, ...(action !== "list_openrouter_free" && { model: model.trim() }) });
      if (result.models) {
        setModels(result.models);
        if (!result.models.length) setStatus("No free text variants were listed for this credential.");
      } else setEvidence(result.freeDiscovery);
      if (result.refresh?.state && result.refresh.state !== "succeeded") setStatus(lifecycleLabels[result.refresh.state] ?? "Unknown");
    } catch { setStatus("OpenRouter evidence could not be loaded. Try again or read the last saved evidence."); }
    finally { setBusy(false); }
  }
  if (!connections.length && !protectedEvidence?.length && protectedEvidence !== null) return null;
  return <Card title={t("OpenRouter free model evidence")} icon="info">
    <div className="space-y-3">
      <p className="text-sm text-text-muted">{t("Catalog refresh uses provider metadata only. It does not run inference or authorize dispatch.")}</p>
      {connections.length > 0 && <>
        <Choice id="openrouter-connection" label="Connection" value={connection} disabled={busy}
          options={connections.map(({ id, name }) => ({ value: id, label: name ?? t("Connection") + " · " + id.slice(0, 8) }))}
          onChange={event => { setConnection(event.target.value); setModel(""); setModels([]); setEvidence(null); setStatus(null); }} />
        <Button type="button" size="sm" variant="secondary" disabled={!connection || busy}
          onClick={() => load("list_openrouter_free")}>{t("Discover free text models")}</Button>
        {models.length > 0 && <Choice id="openrouter-free-model" label="Discovered model" value={model} disabled={busy}
          options={models.map(({ id }) => ({ value: id, label: id }))}
          onChange={event => { setModel(event.target.value); setEvidence(null); }} />}
        <Input id="openrouter-exact-model" label={t("Exact OpenRouter model")} value={model}
          onChange={event => { setModel(event.target.value); setEvidence(null); }}
          disabled={busy} maxLength={149} placeholder="author/model:free" />
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={!connection || !model.trim() || busy}
            onClick={() => load("refresh_openrouter_free")}>{t("Refresh model evidence")}</Button>
          <Button type="button" size="sm" variant="secondary" disabled={!connection || !model.trim() || busy}
            onClick={() => load("read_openrouter_free")}>{t("Read saved model evidence")}</Button>
        </div>
      </>}
      {connection && <OpenRouterLifecycle key={connection} connection={connection} runtimeEnabled={runtimeEnabled} locale={locale} />}
      {status && <p role="status" className="text-sm">{t(status)}</p>}
      {evidence && <FreeEvidence evidence={evidence} locale={locale} />}
      {protectedEvidence === null && <p className="text-sm">{t("Protected OpenRouter evidence is unavailable.")}</p>}
      {protectedEvidence?.length > 0 && <div>
        <p className="text-sm font-semibold">{t("Protected gateway evidence")}</p>
        {protectedEvidence.map((item, index) => <FreeEvidence key={index} evidence={item} locale={locale} />)}
      </div>}
    </div>
  </Card>;
}

export default function SmartRouter() {
  const locale = useSyncExternalStore(onLocaleChange, getCurrentLocale, () => "en");
  const [index, setIndex] = useState(null);
  const [draft, setDraft] = useState(null);
  const [message, setMessage] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    api(null, abort.signal).then(data => {
      if (abort.signal.aborted) return;
      setIndex(data);
      setDraft(data.preferences);
      setMessage(null);
      setResult(null);
    }).catch(error => { if (!abort.signal.aborted) setMessage({ error: error.code }); });
    return () => abort.abort();
  }, [refresh]);

  async function submit(input) {
    setBusy(true);
    setMessage(null);
    setResult(null);
    try {
      const response = await api(input);
      if (response.preferences) {
        setIndex(data => ({ ...data, preferences: response.preferences }));
        setDraft(response.preferences);
        setMessage({ saved: true });
      } else setResult(response);
    } catch (error) { setMessage({ error: error.code ?? "router_information_unavailable" }); }
    finally { setBusy(false); }
  }

  const name = id => [...(index?.connections ?? []), ...(index?.geminiConnections ?? [])].find(item => item.id === id)?.name ?? t("Connection") + " · " + id.slice(0, 8);
  const dirty = draft !== index?.preferences;
  return <section aria-label={t("Smart Router")} className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-5">
    <Card title={t("Smart Router")} icon="route">
      <div className="space-y-2 text-sm">
        <p className="font-semibold">{t("Administrative simulation only")}</p>
        <p>{t("Saving preferences and running a simulation do not activate routing or authorize dispatch.")}</p>
        <p className="text-text-muted">{t("A missing recent response leaves availability unknown. The provider may still be reachable.")}</p>
        <p className="text-text-muted">{t("Adaptive budget capacity may be unknown before the accounting day opens.")}</p>
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => setRefresh(value => value + 1)}>{t("Refresh")}</Button>
      </div>
    </Card>
    {message && <p role={message.saved ? "status" : "alert"} className="text-sm">{message.saved ? t("Routing preferences saved.") : explained(message.error)}</p>}
    {!index && !message && <p role="status">{t("Loading Smart Router…")}</p>}
    {index?.truncated && <p className="text-sm">{t("Only the first 100 entries are shown.")}</p>}
    {index && draft && <div className="grid min-w-0 gap-5 xl:grid-cols-2">
      <Preferences value={draft} connections={index.connections} name={name} onChange={next => { setDraft(next); setResult(null); }}
        save={() => submit({ action: "save_preferences", ...draft })} dirty={dirty} busy={busy} />
      <Simulation keys={index.keys} run={submit} dirty={dirty} busy={busy} />
    </div>}
    {result && <Decision result={result} name={name} locale={locale} />}
    {index?.multiProvider && <Card className="p-4">
      <details>
        <summary className="cursor-pointer font-semibold">{t("Latest multi-provider plan")}</summary>
        <ul className="mt-3 space-y-2 text-sm">
          {index.multiProvider.considered.map(item => <li key={item.provider}>
            <span className="font-medium">{item.provider}/{item.model}</span>{" · "}
            {t(index.multiProvider.selected === item.provider ? "Selected for admission" : item.eligible ? "Eligible" : "Refused")}
            {item.reasons.length > 0 && <span className="block break-words text-muted-foreground">{item.reasons.join(", ")}</span>}
          </li>)}
        </ul>
      </details>
    </Card>}
    {index && <AnthropicResources entries={index.anthropicResources ?? []} runtimeEnabled={index.anthropicAnalyticsEnabled}
      api={api} locale={locale} />}
    {index && <CopilotResources accounts={index.copilotAccounts ?? []} connections={index.copilotConnections ?? []}
      runtimeEnabled={index.copilotBillingEnabled} api={api} locale={locale} />}
    {index && <GeminiResources connections={index.geminiConnections ?? []} runtimeEnabled={index.geminiDiscoveryEnabled} api={api} locale={locale} />}
    {index && <FreeDiscovery connections={index.openRouterConnections ?? []} protectedEvidence={index.protectedFreeDiscovery}
      runtimeEnabled={index.openRouterDiscoveryEnabled} locale={locale} />}
  </section>;
}
