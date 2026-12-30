"use client";

import { useEffect, useState } from "react";
import { translate as t } from "@/i18n/runtime";
import { formatUsd } from "@/lib/budget/formatUsd.js";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Select from "@/shared/components/Select";
import { sendOperation } from "./ChangeDialog";
import { errorText } from "./resourceText";

const labels = {
  closed: "Closed UTC day", open: "Day still open, preliminary", outside_gateway: "Outside this gateway",
  not_provisioned: "Not provisioned", unavailable: "Unavailable", missing: "Missing",
  partial_day: "Partial day", collected_after_close: "Collected after the day closed",
  matched_with_pending_submissions: "Measured usage matches, with unresolved submissions",
  attribution_unknown: "Organization not attributed", matched: "Ledger and provider usage match", differs: "Ledger and provider usage differ",
  differs_with_pending_submissions: "Differs, with unresolved submissions", provider_usage_missing: "Provider usage is missing",
  provider_usage_incomplete: "Provider usage is incomplete", organization_not_collected: "This organization is not collected",
  no_rows_on_either_side: "No submissions, and no usage rows reported", provider_reported_no_rows: "The provider reported no usage rows",
  ledger_usage_incomplete: "Ledger usage is incomplete", not_collected: "Not collected", no_rows: "No rows reported",
  collector_store_unavailable: "A Collector store could not be read.", no_collected_organization: "No organization is collected.",
  ledger_unavailable: "A gateway ledger could not be read.", earlier_submissions_unresolved: "Submissions of earlier days are unresolved.",
  submissions_unresolved: "Submissions of this day are unresolved.", submissions_retained: "Submissions of this day have an unknown result and stay reserved, as you approved.",
  earlier_submissions_retained: "Submissions of earlier days have an unknown result and stay reserved in their own day, as you approved.", ledger_coverage_gap: "The ledger has a coverage gap.",
  no_evidence_for_day: "No provider evidence for this day.", usage_day_not_reported: "Usage was not reported for this day.",
  costs_day_not_reported: "Charges were not reported for this day.", usage_never_collected: "Usage was never collected.",
  costs_never_collected: "Charges were never collected.", usage_last_collection_failed: "The last usage collection failed.",
  costs_last_collection_failed: "The last charge collection failed.",
  charge_quantity_differs_from_usage: "Charged quantities differ from the reported usage.",
  incentivized_model_without_group: "Incentivized usage of a model without a configured group.",
};
const label = code => labels[code] ? t(labels[code]) : String(code).replaceAll("_", " ");

function Rows({ rows }) {
  return <div className="space-y-2">{rows.map(({ title, fields }, index) => <div key={index} className="min-w-0 rounded-lg bg-surface-2 p-3">
    <h3 className="break-words text-sm font-medium">{title}</h3>
    <dl className="mt-2 grid min-w-0 grid-cols-2 gap-2 lg:grid-cols-4">{fields.map(([name, value]) => <div key={name} className="min-w-0">
      <dt className="text-xs text-text-muted">{t(name)}</dt>
      <dd className="break-words text-sm font-medium tabular-nums">{value ?? t("Unknown")}</dd>
    </div>)}</dl>
  </div>)}</div>;
}

const utcDay = offset => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);

/** The last saved summary of a day. Unknown values stay unknown. */
export default function DailySummary({ locale, canUpdate = false }) {
  const [day, setDay] = useState("");
  const [version, setVersion] = useState(0);
  const [response, setResponse] = useState({});
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState(null);
  useEffect(() => {
    const abort = new AbortController();
    fetch("/api/budgets/summary" + (day ? "?day=" + day : ""), { signal: abort.signal, cache: "no-store" })
      .then(async result => { if (!result.ok) throw new Error("unavailable"); return result.json(); })
      .then(data => setResponse({ data }))
      .catch(error => { if (!abort.signal.aborted) setResponse({ error: error.message }); });
    return () => abort.abort();
  }, [day, version]);

  const number = value => value == null ? null : new Intl.NumberFormat(locale).format(BigInt(value));
  const partial = (value, unknown) => value == null ? null : number(value) + (unknown ? " · " + t("Partial") : "");
  const usd = (value, unknown = 0) => value == null ? null : (formatUsd(value, locale) ?? t("Unknown")) + (unknown ? " · " + t("Partial") : "");
  const date = value => value == null ? null
    : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(value) + " UTC";
  const { data, error } = response;
  const summary = data?.summary;
  const selected = day || summary?.day || utcDay(1);
  const days = [...new Set([...(canUpdate ? [utcDay(0), utcDay(1)] : []), ...(data?.days ?? [])])].sort().reverse();
  async function update() {
    setUpdating(true);
    setUpdateError(null);
    try {
      await sendOperation({ day: selected }, "/api/budgets/summary");
      setDay(selected);
      setVersion(value => value + 1);
    } catch (failure) { setUpdateError(failure.message); }
    setUpdating(false);
  }
  const join = (...parts) => parts.filter(Boolean).join(" · ");
  return <Card title={t("Daily resource summary")} icon="event_available">
    <p className="mb-3 text-sm text-text-muted">{t(canUpdate ? "Updating reads the ledgers and the last Collector results. It never settles a submission."
      : "Run ./manage summary on the gateway host to update it. Aggregated provider data never settles a submission.")}</p>
    <div className="flex flex-wrap items-end gap-3">
      {days.length > 0 && <div>
        <label htmlFor="summary-day" className="mb-1.5 block text-sm font-medium">{t("UTC day")}</label>
        <Select id="summary-day" value={selected} disabled={updating} onChange={event => { setUpdateError(null); setDay(event.target.value); }}
          options={days.map(value => ({ value, label: value }))} />
      </div>}
      {canUpdate ? <Button variant="secondary" icon="sync" loading={updating} onClick={update}>{t("Update this day")}</Button>
        : <Button variant="secondary" onClick={() => setVersion(version + 1)}>{t("Refresh")}</Button>}
    </div>
    {updateError && <p role="alert" className="mt-3">{t(errorText(updateError))}</p>}
    {error && <p role="alert" className="mt-3">{t("The daily summary is unavailable.")}</p>}
    {!error && !data && <p role="status" className="mt-3">{t("Loading the daily summary…")}</p>}
    {data && !summary && <p className="mt-3">{t(day ? "No summary was saved for this day yet." : "No daily summary was saved yet.")}</p>}
    {summary && <div className="mt-4 space-y-4">
      <p className="text-sm">{label(summary.window.status)} · {t("Read at")} {date(summary.generatedAt)}</p>
      {summary.comparisons.map(item => <p key={join(item.lane, item.organization)} className="text-sm font-medium">{join(item.lane, item.organization)}: {label(item.status)}</p>)}
      <h2 className="text-sm font-semibold">{t("Gateway ledgers")}</h2>
      <Rows rows={summary.ledger.flatMap(ledger => ledger.rows?.length ? ledger.rows.map(row => ({
        title: join(ledger.lane, row.attribution === "unknown" ? label("attribution_unknown") : row.organization, row.model ?? t("Unknown")),
        fields: [["Submissions", number(row.submissions)], ["Settled submissions", number(row.settled)], ["Unresolved submissions", number(row.pending.submissions)],
          ...(row.measured.submissions ? [["Measured input tokens", partial(row.measured.inputTokens, row.measured.inputTokensUnknown)],
            ["Measured output tokens", partial(row.measured.outputTokens, row.measured.outputTokensUnknown)]] : []),
          ...(row.estimated.submissions ? [["Estimated input tokens, not measured", partial(row.estimated.inputTokens, row.estimated.inputTokensUnknown)],
            ["Estimated output tokens, not measured", partial(row.estimated.outputTokens, row.estimated.outputTokensUnknown)]] : []),
          ...(row.pending.submissions ? [["Still reserved, not usage", ledger.control === "quota_guard" ? partial(row.pending.estimatedTokens, row.pending.estimatedTokensUnknown) : usd(row.pending.reservedUsd, row.pending.reservedUsdUnknown)]] : []),
          ...(row.submissions > row.releasedOrRejected || row.reportedChargeUsd !== null ? [["Calculated cost", ledger.control === "quota_guard" ? t("Not applicable") : usd(row.calculatedCostUsd, row.calculatedCostUnknown)],
            ["Charge in the response", usd(row.reportedChargeUsd, row.reportedChargeUnknown)]] : [])],
      })) : [{ title: ledger.lane, fields: [["Status", ledger.state === "read" ? t("No submissions") : label(ledger.state)]] }])} />
      <h2 className="text-sm font-semibold">{t("Reported by the provider")}</h2>
      {summary.provider.filter(item => !item.idle).map(item => <div key={item.organization} className="space-y-2">
        <Rows rows={[
          ...(item.usage ?? []).map(row => ({ title: join(item.organization, label(row.resource), row.model ?? t("Unknown")),
            fields: [["Service tier", row.tier], ["Model group", row.group ?? t("Unclassified")], ["Requests", number(row.requests)],
              ["Input tokens", number(row.inputTokens)], ["Output tokens", number(row.outputTokens)]] })),
          ...(item.charges ?? []).map(row => ({ title: join(t("Reported charge"), label(row.resource), row.model ?? row.lineItem ?? t("Unknown")),
            fields: [["Amount", usd(row.chargeUsd, row.unknownLines)], ["Explicit zero", t(row.explicitZero ? "Yes" : "No")],
              ["Attribution", t(row.basis === "project_used_only_by_gateway" ? "Project used only by the gateway" : "Project total")],
              ["Charged tokens", number(row.chargedQuantityTokens)]] })),
          { title: join(item.organization, t("Evidence")), fields: [
            ...(item.usage?.length === 0 ? [["Reported usage", label("no_rows")]] : []),
            ["Total reported charge", item.charges?.length === 0 ? label("no_rows") : usd(item.totalChargeUsd, item.unknownChargeLines)],
            ...item.evidence.flatMap(view => [[view.source === "usage" ? "Usage evidence" : "Charge evidence", label(view.state)],
              [view.source === "usage" ? "Usage collected" : "Charges collected", date(view.collectedAt)]]),
            ["Provider completeness", t("Unknown")]] },
        ]} />
      </div>)}
      {summary.allowances.length > 0 && <>
        <h2 className="text-sm font-semibold">{t("Declared allowances and credits")}</h2>
        <p className="text-sm text-text-muted">{t("Declared values and local limits. They are not a provider balance.")}</p>
        <Rows rows={summary.allowances.map(item => item.kind === "credit_grant" ? { title: item.lane, fields: [
          ["Declared balance", usd(item.declaredBalanceUsd)], ["Approved limit", usd(item.approvedLimitUsd)],
          ["Used or reserved now", usd(item.usedOrReservedUsd)], ["Declared expiry", item.declaredExpiry], ["Provider balance", null],
        ] } : { title: join(item.lane, item.organization, item.group), fields: item.localCapTokens
          ? [["Local daily cap (estimated tokens)", number(item.localCapTokens)]]
          : [["Nominal daily tokens", number(item.nominalTokens)], ["Reported incentivized tokens", item.observation === "reported" ? partial(item.observedIncentivizedTokens, item.observedIncentivizedUnknown) : label(item.observation)]] })} />
      </>}
      {summary.notices.length > 0 && <>
        <h2 className="text-sm font-semibold">{t("Attention")}</h2>
        <ul className="list-disc space-y-1 pl-5 text-sm">{summary.notices.map((item, index) =>
          <li key={index}>{join(item.subject, label(item.code))}</li>)}</ul>
      </>}
    </div>}
  </Card>;
}
