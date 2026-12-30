"use client";

import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { getCurrentLocale, onLocaleChange, translate as t } from "@/i18n/runtime";
import { formatUsd } from "@/lib/budget/formatUsd.js";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import DailySummary from "./DailySummary";
import ProtectedResources from "./ProtectedResources";

const states = {
  measured: "Measured and settled", dispatch_possible: "Possible submission",
  released: "Released", reserved: "Reserved", closed: "Closed", not_sent: "Not dispatched",
  prepared: "Prepared", uncertain: "Indeterminate", completed: "Completed exchange",
  provider_error: "Provider or response failure", timeout: "Timed out", transport_error: "Transport failure",
  stop: "Response completed", length: "Response truncated", tool_calls: "Tool call returned",
  content_filter: "Response filtered", current: "Current",
  owner_open: "Protected owner active", stopped: "Stopped", coverage_gap: "Coverage gap",
  zero_verified: "Verified zero tariff", price_changed: "Price changed", expired: "Expired",
  listed_active: "Listed active", endpoint_unavailable: "Endpoint unavailable", nonzero: "Nonzero tariff",
  indeterminate: "Indeterminate", credential_changed: "Credential changed", collecting: "Collecting", succeeded: "Succeeded", rate_limited: "Rate limited", refresh_failed: "Refresh failed",
};
const reasons = {
  openrouter_endpoint_unavailable: "Endpoint unavailable",
  openrouter_rate_limited: "OpenRouter rate limited the refresh.",
  openrouter_evidence_missing: "Execution evidence is missing.",
  openrouter_evidence_expired: "Execution evidence expired.",
  openrouter_evidence_refresh_failed: "Execution evidence refresh failed.",
  openrouter_tariff_changed: "Published tariff differs from approval.",
  openrouter_tariff_unverified: "Tariff could not be verified.",
  openrouter_route_not_approved: "Route is not approved.",
  openrouter_output_limit_exceeded: "Output limit exceeded.",
  openrouter_parameters_unsupported: "Endpoint parameters are unsupported.",
  openrouter_context_unavailable: "Context limit exceeded or unavailable.",
  daily_submission_limit_reached: "Daily submission limit reached.",
  unsupported_direct_request: "Unsupported request contract.",
};
const value = item => item ?? t("Unknown");
const state = item => item == null ? t("Unknown") : states[item] ? t(states[item]) : item;


function Metrics({ fields }) {
  return <dl className="grid min-w-0 grid-cols-2 gap-3 lg:grid-cols-3">
    {fields.map(([label, item]) => <div key={label} className="min-w-0 rounded-lg border border-border-subtle bg-surface-2 p-3">
      <dt className="text-sm text-text-muted">{t(label)}</dt>
      <dd className="mt-1 break-words text-lg font-semibold tabular-nums">{value(item)}</dd>
    </div>)}
  </dl>;
}

function Fields({ fields }) {
  return <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
    {fields.map(([label, item]) => <div key={label} className="min-w-0">
      <dt className="text-sm text-text-muted">{t(label)}</dt>
      <dd className="break-words font-medium tabular-nums">{value(item)}</dd>
    </div>)}
  </dl>;
}

export default function ProtectedOperations() {
  const locale = useSyncExternalStore(onLocaleChange, getCurrentLocale, () => "en");
  const submissionUsageLabel = useId();
  const [response, setResponse] = useState({});
  const [resources, setResources] = useState({});
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    const load = () => fetch("/api/budgets/resources", { signal: abort.signal, cache: "no-store" })
      .then(async result => {
        const body = await result.json();
        setResources(result.ok ? { data: body } : { error: body.code });
      }).catch(() => { if (!abort.signal.aborted) setResources({ error: "gateway_unavailable" }); });
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, 30_000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [version]);
  useEffect(() => {
    const abort = new AbortController();
    fetch("/api/budgets/protected", { signal: abort.signal, cache: "no-store" })
      .then(async result => {
        if (!result.ok) throw new Error(result.status === 401 ? "authentication" : "unavailable");
        return result.json();
      }).then(data => setResponse({ data }))
      .catch(error => { if (!abort.signal.aborted) setResponse({ error: error.message }); });
    return () => abort.abort();
  }, [version]);

  const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });
  const date = item => item == null ? null : `${format.format(item)} UTC`;
  const amount = (money, nano = true) => formatUsd(money, locale, { nano }) ?? t("Unknown");
  const { data, error } = response;
  const submissions = data?.submissions;
  return <section aria-label={t("Protected operations")} className="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-5">
    <div className="flex justify-end"><Button variant="secondary" icon="refresh" onClick={() => setVersion(version + 1)}>{t("Refresh")}</Button></div>
    <ProtectedResources state={resources} locale={locale} onChanged={() => setVersion(version + 1)} />
    <DailySummary locale={locale} canUpdate={Boolean(resources.data)} />
    <Card title={t("OpenRouter details")} icon="account_balance_wallet">
      {error && <p role="alert" className="mt-3">{t(error === "authentication" ? "Sign in with an administrative session." : "Protected operational data is unavailable.")}</p>}
      {!error && !data && <p role="status" className="mt-3">{t("Loading budgets…")}</p>}
      {data && <div className="mt-4 space-y-4">
        <Metrics fields={[
          ["Submissions today", submissions.limit == null ? submissions.used : `${submissions.used} / ${submissions.limit}`],
          ["Remaining submissions today", submissions.remaining], ["Pending reconciliation", data.pending],
          ["Daily capacity left", amount(data.budget.dailyRemaining)], ["Monthly capacity left", amount(data.budget.monthlyRemaining)],
          ["Execution status", state(data.execution)],
        ]} />
        {submissions.limit > 0 && <>
          <span id={submissionUsageLabel} className="sr-only">{t("Daily submission limit usage")}</span>
          <progress aria-labelledby={submissionUsageLabel} max={submissions.limit}
            value={Math.min(submissions.used, submissions.limit)}
            className="block h-2 w-full overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-surface-2 [&::-webkit-progress-value]:bg-primary [&::-moz-progress-bar]:bg-primary" />
        </>}
        <Fields fields={[
          ["Accounting day (UTC)", submissions.day], ["Limit renews", date(submissions.renewsAt)],
          ["Daily budget", amount(data.budget.dailyLimit)], ["Monthly budget", amount(data.budget.monthlyLimit)],
        ]} />
      </div>}
    </Card>
    {data && <>
      <Card title={t("Route and evidence")}>
        <Fields fields={[
          ["Model", data.route.model], ["Endpoint", data.route.endpoint],
          ["Output token limit", data.route.maxOutputTokens], ["Current tariff revision", data.route.tariffRevision],
          ["Tariff approved", data.route.tariffAccepted ? t("Yes") : t("No")],
          ["Advertised free variant", data.route.freeAdvertised ? t("Yes") : t("Unknown")],
          ["Current tariff evidence", state(data.route.pricing)], ["Endpoint status", state(data.route.endpointState)],
          ["Evidence freshness", state(data.route.freshness)], ["Evidence valid until", date(data.route.validUntil)],
          ["Provider key spend capacity", amount(data.route.keyRemainingUsd, false)],
          ["Execution evidence refresh", state(data.route.refresh)], ["Collector status", state(data.collector.state)],
          ["Periodic discovery", data.collector.enabled == null ? null : t(data.collector.enabled ? "Enabled" : "Disabled")],
          ["Discovery interval (minutes)", data.collector.intervalMinutes],
          ["Last successful collection", date(data.collector.lastSuccess)], ["Next collection", date(data.collector.nextAt)],
        ]} />
        <p className="mt-3 text-sm text-text-muted">{t("Provider key spend capacity is reported for this credential. Account balance and the PipoRouter budget are separate.")}</p>
      </Card>
      <Card title={t("Recent protected attempts")}>
        <p className="mb-4 text-sm text-text-muted">{t("A dispatch barrier records a possible submission. An upstream HTTP status confirms a response.")}</p>
        {data.attempts.length === 0 && <p>{t("No protected attempts recorded.")}</p>}
        <div className="space-y-2">{data.attempts.map((row, index) => <details key={index} className="rounded-lg bg-surface-2 p-3">
          <summary className="cursor-pointer break-words text-sm font-medium">
            {date(row.at)} · {t(row.dispatchAt == null ? "Not dispatched" : "Dispatch barrier recorded")} · {state(row.finishReason ?? row.outcome ?? row.state)}
            {row.settlement && <> · {state(row.settlement)}</>}
            <span className="mt-1 block text-text-muted">
              {[
                ["Input tokens", row.inputTokens], ["Output tokens", row.outputTokens], ["Reasoning tokens", row.reasoningTokens],
                ["Provider-reported charges", amount(row.reportedUsd, false)],
              ].filter(([, item]) => item != null).map(([label, item]) => `${t(label)} ${item}`).join(" · ")}
            </span>
          </summary>
          <div className="mt-3"><Fields fields={[
            ["Model", row.model], ["Returned model or snapshot", row.returnedModel], ["Connection", row.connection], ["Endpoint", row.endpoint],
            ["Input tokens", row.inputTokens], ["Output tokens", row.outputTokens], ["Reasoning tokens", row.reasoningTokens],
            ["Attempt status", state(row.state)], ["Reservation status", state(row.settlement)], ["Upstream HTTP status", row.upstreamStatus],
            ["Estimated cost and reservation", amount(row.estimateNanoUsd)],
            ["Calculated cost", amount(row.calculatedNanoUsd)], ["Provider-reported charges", amount(row.reportedUsd, false)],
          ]} /></div>
        </details>)}</div>
      </Card>
      <Card title={t("Local planning refusals")}>
        <p className="mb-3 text-sm text-text-muted">{t("Only recent planning refusals since this view was enabled are recorded. These requests did not reach the provider.")}</p>
        {data.refusals.length === 0 ? <p>{t("No planning refusals recorded.")}</p> :
          <ul className="space-y-2 text-sm">{data.refusals.map((row, index) => <li key={index} className="break-words">
            {date(row.at)} · HTTP {row.status} · {reasons[row.code] ? t(reasons[row.code]) : row.code}
          </li>)}</ul>}
      </Card>
    </>}
  </section>;
}
