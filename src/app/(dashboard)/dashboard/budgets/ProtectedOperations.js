"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { getCurrentLocale, onLocaleChange, translate as t } from "@/i18n/runtime";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";

const states = {
  measured: "Measured and settled", dispatch_possible: "Possible submission",
  released: "Released", reserved: "Reserved", closed: "Closed", not_sent: "Not dispatched",
  prepared: "Prepared", uncertain: "Indeterminate", completed: "Completed",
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
const money = (amount, unit) => amount == null ? t("Unknown") : `${amount} ${unit}`;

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
  const [response, setResponse] = useState({});
  const [version, setVersion] = useState(0);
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
  const { data, error } = response;
  return <section aria-label={t("Protected operations")} className="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-5">
    <Card title={t("Protected operations")} icon="account_balance_wallet">
      <p className="mb-3 text-sm text-text-muted">{t("Read-only view of the dedicated OpenRouter gateway.")}</p>
      <Button variant="secondary" onClick={() => { setResponse({}); setVersion(version + 1); }}>{t("Refresh")}</Button>
      {error && <p role="alert" className="mt-3">{t(error === "authentication" ? "Sign in with an administrative session." : "Protected operational data is unavailable.")}</p>}
      {!error && !data && <p role="status" className="mt-3">{t("Loading budgets…")}</p>}
      {data && <div className="mt-4"><Fields fields={[
        ["Submissions today", data.submissions.used], ["Daily submission limit", data.submissions.limit],
        ["Remaining submissions today", data.submissions.remaining], ["Limit renews", date(data.submissions.renewsAt)],
        ["Pending reconciliation", data.pending], ["Execution status", state(data.execution)],
        ["Daily budget", money(data.budget.dailyLimit, "nano-USD")], ["Monthly budget", money(data.budget.monthlyLimit, "nano-USD")],
        ["Daily capacity left", money(data.budget.dailyRemaining, "nano-USD")],
        ["Monthly capacity left", money(data.budget.monthlyRemaining, "nano-USD")],
      ]} /></div>}
    </Card>
    {data && <>
      <Card title={t("Route and evidence")}>
        <Fields fields={[
          ["Model", data.route.model], ["Endpoint", data.route.endpoint],
          ["Output token limit", data.route.maxOutputTokens], ["Current tariff revision", data.route.tariffRevision],
          ["Tariff approved", data.route.tariffAccepted ? t("Yes") : t("No")],
          ["Advertised free variant", data.route.freeAdvertised ? t("Yes") : t("Unknown")],
          ["Current tariff evidence", state(data.route.pricing)], ["Endpoint status", state(data.route.endpointState)],
          ["Evidence valid until", date(data.route.validUntil)], ["Provider key spend capacity", money(data.route.keyRemainingUsd, "USD")],
          ["Execution evidence refresh", state(data.route.refresh)], ["Collector status", state(data.collector.state)],
          ["Periodic discovery", data.collector.enabled == null ? null : t(data.collector.enabled ? "Enabled" : "Disabled")],
          ["Discovery interval (minutes)", data.collector.intervalMinutes],
          ["Last successful collection", date(data.collector.lastSuccess)], ["Next collection", date(data.collector.nextAt)],
        ]} />
      </Card>
      <Card title={t("Recent protected attempts")}>
        <p className="mb-4 text-sm text-text-muted">{t("A dispatch barrier records a possible submission. An upstream HTTP status confirms a response.")}</p>
        {data.attempts.length === 0 && <p>{t("No protected attempts recorded.")}</p>}
        <div className="space-y-2">{data.attempts.map((row, index) => <details key={index} className="rounded-lg bg-surface-2 p-3">
          <summary className="cursor-pointer break-words text-sm font-medium">
            {date(row.at)} · {t(row.dispatchAt == null ? "Not dispatched" : "Dispatch barrier recorded")} · {state(row.outcome ?? row.state)}
          </summary>
          <div className="mt-3"><Fields fields={[
            ["Model", row.model], ["Returned model or snapshot", row.returnedModel], ["Connection", row.connection], ["Endpoint", row.endpoint],
            ["Input tokens", row.inputTokens], ["Output tokens", row.outputTokens], ["Reasoning tokens", row.reasoningTokens],
            ["Attempt status", state(row.state)], ["Reservation status", state(row.settlement)], ["Upstream HTTP status", row.upstreamStatus],
            ["Estimated cost and reservation", money(row.estimateNanoUsd, "nano-USD")],
            ["Calculated cost", money(row.calculatedNanoUsd, "nano-USD")], ["Provider-reported charges", money(row.reportedUsd, "USD")],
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
