"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { getCurrentLocale, onLocaleChange, translate as t } from "@/i18n/runtime";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";
import Select from "@/shared/components/Select";

const statuses = { full: "Complete", complete: "Complete", partial: "Partial", unknown: "Unknown",
  valid: "Recorded", stale: "Stale", missing: "Missing", matched: "Matched" };
const errors = { authentication_required: "Sign in with an administrative session.",
  organization_not_found: "This organization is unavailable.", closed_utc_day_required: "Choose a closed UTC day.",
  invalid_cost_query: "Choose a valid organization and UTC day." };
const reasons = {
  missing_tariff: "No applicable tariff was found for some records.",
  tariff_outside_window: "A tariff does not cover the usage window.",
  incompatible_tariff: "A tariff is incompatible with the usage.",
  incompatible_tariff_basis: "A tariff has the wrong pricing basis.",
  unknown_token_counts: "Token details are insufficient for pricing.",
  missing_or_invalid_rate: "A required rate is missing or invalid.",
  incompatible_token_counts: "Token categories do not reconcile.",
  amount_out_of_range: "The amount is outside the supported range.",
  currency_not_usd: "Some charges are in a different currency.",
  missing_reported_amount: "Some provider lines have no charge amount.",
  unsupported_reported_precision: "Some reported amounts exceed nano-USD precision.",
  empty_cost_bucket: "The provider returned a bucket with no charge lines.",
  cost_observation_missing: "No provider charge observation is available.",
  bucket_omitted: "A later collection omitted this day.",
  daily_bucket_missing: "No daily bucket covers this day.",
  temporal_coverage_incomplete: "The collected window does not cover the full day.",
  collector_returned_no_data: "The latest collection returned no data.",
  collector_refresh_failed: "The latest collection failed.",
  provider_completeness_unproven: "The provider has not confirmed completion for this day.",
  consumption_population_incomplete: "Coverage of the local usage population is incomplete.",
  charges_incomplete: "Charge coverage is incomplete.",
  charge_attribution_unproven: "Reported charges could not be matched to the same usage.",
  reference_prices_incomplete: "Reference prices are incomplete.",
  subscription_cost_unknown: "Subscription cost is unknown.",
  duplicate_remote_dimensions: "The provider usage contains overlapping dimensions.",
  invalid_remote_counters: "Provider usage counters could not be reconciled.",
};
const statusLabel = code => t(statuses[code] ?? "Unknown");

function usd(amount, locale, exact = false) {
  if (amount == null) return t("Unknown");
  const nanos = BigInt(amount);
  const magnitude = nanos < 0n ? -nanos : nanos;
  const padded = magnitude.toString().padStart(10, "0");
  const value = (nanos < 0n ? "-" : "") + padded.slice(0, -9) + "." + padded.slice(-9);
  const showNine = exact || (magnitude > 0n && magnitude < 10_000_000n);
  return new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 2,
    maximumFractionDigits: showNine ? 9 : 2 }).format(value);
}

function count(value, locale) {
  return value == null ? t("Unknown") : new Intl.NumberFormat(locale).format(BigInt(value));
}

async function load(query, signal) {
  const response = await fetch("/api/cost-savings" + query, { signal, cache: "no-store" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? "cost_data_unavailable");
  return data;
}

function Metric({ label, value, hint, partial }) {
  return <div className="min-w-0 space-y-1 rounded-lg border border-border-subtle bg-surface-2 p-3">
    <dt className="text-sm text-text-muted">{t(label)}</dt>
    <dd className="break-words text-lg font-semibold tabular-nums">{value}</dd>
    {partial && <dd className="text-xs font-medium text-text-muted">{t("Known subtotal · partial coverage")}</dd>}
    {hint && <dd className="text-xs text-text-muted">{t(hint)}</dd>}
  </div>;
}

function Pairs({ items }) {
  return <dl className="grid min-w-0 grid-cols-2 gap-3 lg:grid-cols-4">
    {items.map(([label, value]) => <div key={label} className="min-w-0 break-words">
      <dt className="text-sm text-text-muted">{t(label)}</dt>
      <dd className="text-sm font-medium tabular-nums">{value}</dd>
    </div>)}
  </dl>;
}

function ProviderUsage({ usage, locale }) {
  const totals = usage.totals;
  const total = totals?.totalTokens == null ? null : BigInt(totals.totalTokens);
  const incentive = totals?.incentivizedTokens == null ? null : BigInt(totals.incentivizedTokens);
  const share = total > 0n && incentive !== null && incentive >= 0n && incentive <= total
    ? Number((incentive * 1000n) / total) / 1000 : null;
  return <Card title={t("Provider-reported usage")} icon="analytics">
    <p className="mb-3 text-sm text-text-muted">{t("Usage may include activity outside this gateway.")}</p>
    <Pairs items={[
      ["Input tokens", count(totals?.inputTokens, locale)], ["Output tokens", count(totals?.outputTokens, locale)],
      ["Total tokens", count(totals?.totalTokens, locale)], ["Requests", count(totals?.requests, locale)],
      ["Incentivized tokens", count(totals?.incentivizedTokens, locale)], ["Usage window coverage", statusLabel(usage.temporalCoverage)],
      ["Provider completeness", statusLabel(usage.completeness)],
    ]} />
    {share !== null && <div className="mt-4 max-w-sm">
      <label htmlFor="cost-incentive-share" className="text-sm">{t("Classified incentivized share")} · {
        new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }).format(share)}</label>
      <progress id="cost-incentive-share" max={1} value={share}
        className="mt-1 block h-2 w-full appearance-none overflow-hidden rounded-full border-0 bg-surface-3 [&::-webkit-progress-bar]:bg-surface-3 [&::-webkit-progress-value]:bg-primary [&::-moz-progress-bar]:bg-primary" />
    </div>}
    <p className="mt-3 text-xs text-text-muted">{t("Incentivized tokens indicate a usage classification. Charges can still be unknown.")}</p>
  </Card>;
}

function Details({ view, amounts, locale }) {
  const { coverage, counts, providerUsage, providerCosts, referenceCost, estimatedCost, calculatedCost } = view;
  const formatTime = value => value == null ? t("Unknown") : new Intl.DateTimeFormat(locale,
    { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(value) + " UTC";
  const diagnostics = [
    ["API Reference Cost", referenceCost.reasons, "No measured usage qualifies for reference pricing."],
    ["Estimated Cost", estimatedCost.reasons, "No estimated usage was recorded for this indicator."],
    ["Calculated Cost", calculatedCost.reasons, "No measured usage qualifies for calculation at the applicable tariff."],
    ["Reported API charges", view.reportedCharges.reasons],
    ["Estimated Savings", view.estimatedSavings.reasons],
    ["Provider-reported usage", [...providerUsage.reasons, providerUsage.issue]],
  ];
  const tariffs = [...new Map([referenceCost, estimatedCost, calculatedCost].flatMap(item => item.tariffs)
    .map(item => [JSON.stringify(item), item])).values()];
  return <Card title={t("Evidence and details")} icon="info">
    <details className="space-y-3">
      <summary className="cursor-pointer text-sm font-semibold">{t("Exact amounts and secondary indicators")}</summary>
      <Pairs items={amounts.map(([label, indicator]) => [label, usd(indicator.amountNanoUsd, locale, true)])} />
    </details>
    <details className="mt-4 space-y-3 border-t border-border-subtle pt-4">
      <summary className="cursor-pointer text-sm font-semibold">{t("Coverage and provenance")}</summary>
      <Pairs items={[
        ["Local usage coverage", statusLabel(coverage.consumption)], ["Reference price coverage", statusLabel(coverage.referencePrices)],
        ["Applicable price coverage", statusLabel(coverage.applicablePrices)], ["Estimated price coverage", statusLabel(coverage.estimatedPrices)],
        ["Reported charge coverage", statusLabel(coverage.charges)], ["Financial attribution", statusLabel(coverage.attribution)],
        ["Measured records", count(counts.measured, locale)], ["Partial records", count(counts.partial, locale)],
        ["Estimated records", count(counts.estimated, locale)], ["Unknown records", count(counts.unknown, locale)],
        ["Unattributed attempts", count(counts.unattributed, locale)], ["External usage", statusLabel(coverage.externalUsage)],
        ["Last Usage collection for this day", formatTime(providerUsage.collectedAt)],
        ["Last Costs collection for this day", formatTime(providerCosts.collectedAt)],
        ["Usage window coverage", statusLabel(providerUsage.temporalCoverage)], ["Costs window coverage", statusLabel(providerCosts.temporalCoverage)],
        ["Usage collection status", statusLabel(providerUsage.collectionStatus)], ["Costs collection status", statusLabel(providerCosts.collectionStatus)],
        ["Usage provider completeness", statusLabel(providerUsage.completeness)], ["Costs provider completeness", statusLabel(providerCosts.completeness)],
        ["Usage completeness watermark", formatTime(providerUsage.dataAsOf)], ["Costs completeness watermark", formatTime(providerCosts.dataAsOf)],
      ]} />
      <p className="text-sm text-text-muted">{t("Local subtotals use the direct OpenAI registry. Legacy, simulated and transport-ambiguous records are excluded.")}</p>
      {view.local.truncated && <p className="text-sm">{t("Only a subset of local records could be read.")}</p>}
      {view.local.gapEpochs > 0 && <p className="text-sm">{t("The local registry contains coverage gaps.")}</p>}
      {tariffs.length > 0 && <div className="space-y-1 text-sm">
        <h3 className="font-medium">{t("Tariff revisions")}</h3>
        {tariffs.map(item => <p className="break-all text-text-muted" key={JSON.stringify(item)}>
          {item.model} · {t(item.basis === "current_reference" ? "PipoRouter internal OpenAI reference" : "Historical tariff")} · {item.revision}
        </p>)}
      </div>}
      {diagnostics.map(([label, codes, noUsage]) => {
        const issues = [...new Set(codes.filter(Boolean).map(code => code === "no_usage_for_indicator"
          ? noUsage ?? "No usage qualifies for this indicator." : reasons[code] ?? "Some evidence is unavailable."))];
        return issues.length > 0 && <section key={label} className="space-y-1 text-sm">
          <h3 className="font-medium">{t(label)}</h3>
          <ul className="list-disc space-y-1 pl-5 text-text-muted">
            {issues.map(issue => <li key={issue}>{t(issue)}</li>)}
          </ul>
        </section>;
      })}
    </details>
  </Card>;
}

function Results({ view, locale }) {
  const amounts = [
    ["API Reference Cost", view.referenceCost], ["Reported API charges", view.reportedCharges],
    ["Estimated Savings", view.estimatedSavings], ["Subscription Costs", view.subscriptionCosts],
    ["Estimated Cost", view.estimatedCost], ["Calculated Cost", view.calculatedCost],
    ["Total Accounted Cost", view.totalAccountedCost], ["API-charge difference", view.estimatedSavings.apiChargeDifference],
  ];
  return <>
    <Card title={t("Daily cost indicators")} icon="show_chart">
      <dl className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <Metric label="API Reference Cost" value={usd(view.referenceCost.amountNanoUsd, locale)}
          hint="Current rates from PipoRouter's internal catalog applied to historically measured usage. Prices are not verified in real time."
          partial={view.referenceCost.amountNanoUsd != null && (view.referenceCost.coverage !== "complete" || view.coverage.consumption !== "complete")} />
        <Metric label="Locally measured tokens" value={count(view.tokens.measured, locale)}
          partial={view.tokens.measured != null && view.coverage.consumption !== "complete"} />
        <Metric label="Reported API charges" value={usd(view.reportedCharges.amountNanoUsd, locale)}
          partial={view.reportedCharges.amountNanoUsd != null && view.reportedCharges.coverage !== "complete"}
          hint={view.reportedCharges.explicitZero ? "Provider explicitly reported zero for the included lines."
            : view.reportedCharges.amountNanoUsd === "0" ? "The reported charge lines net to zero."
            : "Costs API amounts can include adjustments and charges outside this gateway."} />
        <Metric label="Estimated Savings" value={usd(view.estimatedSavings.amountNanoUsd, locale)}
          hint={view.estimatedSavings.amountNanoUsd == null ? "Savings require comparable usage and attributable costs." : null} />
        <Metric label="Subscription Costs" value={usd(view.subscriptionCosts.amountNanoUsd, locale)} />
      </dl>
    </Card>
    <ProviderUsage usage={view.providerUsage} locale={locale} />
    <Details view={view} amounts={amounts} locale={locale} />
  </>;
}

export default function CostSavings() {
  const locale = useSyncExternalStore(onLocaleChange, getCurrentLocale, () => "en");
  const [index, setIndex] = useState(null);
  const [organizationId, setOrganizationId] = useState("");
  const [day, setDay] = useState("");
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    load("", controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setIndex(data);
      setDay(data.latestDay);
      setOrganizationId(data.organizations[0]?.id ?? "");
    }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!organizationId || !day) return;
    const controller = new AbortController();
    const query = "?" + new URLSearchParams({ organizationId, day });
    load(query, controller.signal).then(view => {
      if (!controller.signal.aborted) setResult({ organizationId, day, refresh, view });
    }).catch(failure => {
      if (!controller.signal.aborted) setResult({ organizationId, day, refresh, error: failure.message });
    });
    return () => controller.abort();
  }, [organizationId, day, refresh]);

  const current = result && result.organizationId === organizationId && result.day === day && result.refresh === refresh ? result : null;
  const failure = error ?? current?.error;
  return <section aria-label={t("Cost & Savings")} className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-5">
    <Card title={t("Cost & Savings")} icon="show_chart">
      <div className="grid min-w-0 gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <div className="min-w-0">
          <label htmlFor="cost-organization" className="mb-1.5 block text-sm font-medium">{t("OpenAI organization")}</label>
          <Select id="cost-organization" disabled={!index?.organizations.length} value={organizationId}
            onChange={event => setOrganizationId(event.target.value)} placeholder={t("Select an organization")}
            options={(index?.organizations ?? []).map(({ id }) => ({ value: id, label: id }))} />
        </div>
        <Input id="cost-day" label={t("Closed UTC day")} type="date" min="1970-01-01" max={index?.latestDay} value={day}
          onChange={event => setDay(event.target.value)} disabled={!index?.organizations.length} />
        <Button type="button" variant="secondary" disabled={!organizationId || !day || !current}
          onClick={() => setRefresh(value => value + 1)}>{t("Refresh")}</Button>
      </div>
    </Card>
    {failure && <p role="alert" className="text-sm">{t(errors[failure] ?? "Cost and savings data is unavailable.")}</p>}
    {!failure && (!index || (organizationId && day && !current)) && <p role="status" className="text-sm">{t("Loading cost and savings data…")}</p>}
    {index && !index.organizations.length && <p className="text-sm">{t("No OpenAI organizations are available.")}</p>}
    {current?.view && <Results view={current.view} locale={locale} />}
  </section>;
}
