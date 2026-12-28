"use client";

import { useState } from "react";
import { translate as t } from "@/i18n/runtime";
import { formatUsd } from "@/lib/budget/formatUsd";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";

const status = {
  observed: "Observed", empty: "No usage rows reported", unavailable: "Unavailable", current: "Current",
  expired: "Evidence expired", succeeded: "Succeeded", rate_limited: "Rate limit observed", partial_response: "Partial response",
  authorization: "Permission denied", configuration: "Configuration required", http_error: "Service unavailable",
  disabled: "Disabled", backoff: "Collection delayed", busy: "Collection in progress", declared: "Administrator declared",
  declared_exhausted: "Exhausted", verified_organization: "Verified",
};
const show = value => value ?? t("Unknown");
const state = value => t(status[value] ?? "Unknown");
const usd = (value, locale) => show(formatUsd(value, locale, { nano: true }));
const date = (value, locale) => value == null ? t("Unknown")
  : new Date(value).toLocaleString(locale, { timeZone: "UTC", timeZoneName: "short" });

function Report({ title, report, cost = false, locale }) {
  if (!report?.window) return <p>{t(title)} · {t("Unknown")}</p>;
  return <details className="rounded-lg border border-border p-3">
    <summary className="cursor-pointer font-medium">{t(title)} · {state(report.state)} · {state(report.freshness)}</summary>
    <p>{date(report.window.starting_at, locale)} – {date(report.window.ending_at, locale)}</p>
    <p>{t("Provider data refreshed at")} {date(report.refreshedAt, locale)}</p>
    {report.rows.length > 0 && <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead><tr>{["Model", "Workspace / product", ...(cost
          ? ["Cost component", "Cost at list rates", "Discount", "Pre-credit cost"]
          : ["Uncached input / output tokens", "Cache read / 5m write / 1h write tokens", "Requests"])]
          .map(label => <th key={label} className="px-2 py-1">{t(label)}</th>)}</tr></thead>
        <tbody>{report.rows.slice(0, 100).map(({ dimensions: d, metrics, ...row }) => <tr key={JSON.stringify(d)} className="border-t border-border">
          <td className="px-2 py-1">{show(d.model)}</td><td className="px-2">{show(d.workspaceId)} / {show(d.product)}</td>
          {cost ? <>
            <td className="px-2">{show(d.costType)} / {show(d.tokenType)}</td>
            <td className="px-2">{usd(row.listNanoUsd, locale)}</td><td className="px-2">{usd(row.discountNanoUsd, locale)}</td>
            <td className="px-2">{usd(row.amountNanoUsd, locale)}</td>
          </> : <>
            <td className="px-2">{show(metrics.uncachedInput)} / {show(metrics.output)}</td>
            <td className="px-2">{show(metrics.cacheRead)} / {show(metrics.cacheWrite5m)} / {show(metrics.cacheWrite1h)}</td>
            <td className="px-2">{show(metrics.requests)}</td>
          </>}
        </tr>)}</tbody>
      </table>
    </div>}
    {report.rows.length > 100 && <p>{t("The first 100 rows are shown. The administrative API includes all collected rows.")}</p>}
  </details>;
}

function Resources({ resource, act, busy, runtimeEnabled, locale }) {
  const { economics, collector } = resource;
  const { access, consumption, provider, valuation } = economics;
  return <>
    <dl className="grid gap-1 sm:grid-cols-[auto_1fr]">
      <dt>{t("Billing scope")}</dt><dd>{access.kind === "subscription" ? t("Claude subscription") : t("Claude Console organization")}</dd>
      <dt>{t("Provider identity")}</dt><dd>{state(economics.identity.status)}</dd>
      <dt>{t(access.kind === "subscription" ? "Declared plan" : "Billing mode")}</dt><dd>{show(access.plan ?? access.billingMode)}</dd>
      <dt>{t("Auto-reload")}</dt><dd>{access.autoReload == null ? t("Unknown") : t(access.autoReload ? "Enabled" : "Disabled")}</dd>
      <dt>{t("Verified remaining capacity")}</dt><dd>{t("Unknown")}</dd>
      <dt>{t("Additional charge exposure")}</dt><dd>{t(economics.exposure.status === "possible" ? "Possible" : "Unknown")}</dd>
      <dt>{t("Pre-credit cost")}</dt><dd>{usd(valuation.providerCost.amount, locale)}
        {valuation.providerCost.freshness && <> · {state(valuation.providerCost.freshness)}</>}</dd>
      <dt>{t("Final provider charge")}</dt><dd>{t("Unknown")}</dd>
    </dl>
    <details>
      <summary className="cursor-pointer">{t(consumption.credits ? "API credits" : "Subscription usage credits")}</summary>
      <ul className="mt-2 space-y-1">
      {Object.entries(consumption.credits ?? consumption.usageCredits).map(([kind, balance]) => <li key={kind}>
        {t({ included: "Included credits", purchased: "Purchased credits", promotional: "Promotional credits", other: "Other credits" }[kind])}
        {" · "}{state(balance.status)}
        {["declared", "declared_exhausted"].includes(balance.status) && <> · {usd(balance.remainingNanoUsd, locale)}</>}
        {balance.expiresAt && <> · {t("Expires")} {date(balance.expiresAt, locale)}</>}
        {balance.renewsAt && <> · {t("Renews")} {date(balance.renewsAt, locale)}</>}
      </li>)}
      </ul>
    </details>
    {consumption.quota?.windows?.map(window => <p key={[window.product, window.period, window.unit].join("/")}>
      {window.product} · {window.period} · {state(window.freshness)} · {t("Renews")} {date(window.renewsAt, locale)}
      {window.freshness === "current" && <> · {show(window.remaining)} / {show(window.limit)} {window.unit}</>}
    </p>)}
    {collector && <>
      <p>{t("Last successful collection")} {date(collector.lastSuccess, locale)} · {state(collector.lastAttempt?.code)}</p>
      {!runtimeEnabled && <p>{t("Anthropic collection is disabled in the runtime.")}</p>}
      <form key={resource.id + collector.enabled + collector.intervalMinutes} className="flex flex-wrap items-end gap-3" onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void act({ action: "configure_anthropic_analytics", id: resource.id, enabled: form.has("enabled"),
          intervalMinutes: Number(form.get("intervalMinutes")) });
      }}>
        <label><input type="checkbox" name="enabled" defaultChecked={collector.enabled} /> {t("Periodic collection")}</label>
        <Input id="anthropic-interval" name="intervalMinutes" type="number" min="1" max="1440"
          label={t("Interval (minutes)")} defaultValue={collector.intervalMinutes} required />
        <Button type="submit" size="sm" variant="secondary" disabled={busy}>{t("Save")}</Button>
        <Button type="button" size="sm" variant="secondary" disabled={busy || !runtimeEnabled}
          onClick={() => act({ action: "refresh_anthropic_analytics", id: resource.id })}>{t("Refresh")}</Button>
      </form>
      <Report title="Anthropic usage report" report={provider?.usage} locale={locale} />
      <Report title="Anthropic cost report" report={provider?.cost} locale={locale} cost />
      <details>
        <summary className="cursor-pointer">{t("Configured rate limits")}</summary>
        {provider?.limits?.map(collection => <div key={collection.workspaceId ?? "organization"} className="mt-2">
          <p>{collection.workspaceId ?? t("Organization")} · {state(collection.freshness)}</p>
          <ul>{collection.rows.map(row => <li key={row.id}>
            {row.models?.join(", ") ?? row.group} · {row.limits.map(item => `${item.type}: ${item.value} (${item.source}) → ${show(item.effectiveConfiguredValue)}`).join(" · ")}
          </li>)}</ul>
        </div>)}
      </details>
      <details>
        <summary className="cursor-pointer">{t("Discovered models")} · {state(provider?.catalog?.freshness)}</summary>
        <ul className="mt-2 space-y-1">{provider?.catalog?.rows?.map(model => <li key={model.id}>
          {model.id} · {show(model.lifecycle)} · {show(model.inputTokenLimit)} / {show(model.outputTokenLimit)} {t("Tokens")}
          {model.retiresAt && <> · {t("Retires")} {date(model.retiresAt, locale)}</>}
          {model.referencePrice ? <details>
            <summary className="cursor-pointer">{t("Published reference price")} · {t("USD per million tokens")}</summary>
            <p>{t("Input / output / cache read / 5m write / 1h write")}</p>
            <ul>{model.referencePrice.bands.map(band => <li key={band.maxPromptTokens ?? "unbounded"}>
              {[band.input, band.output, band.cacheRead, band.cacheWrite5m, band.cacheWrite1h]
                .map(value => formatUsd(value, locale)).join(" / ")}
              {band.maxPromptTokens != null && <> · {t("Up to prompt tokens")} {band.maxPromptTokens}</>}
              {band.maxPromptTokens == null && model.referencePrice.bands.length > 1 &&
                <> · {t("Above prompt tokens")} {model.referencePrice.bands[0].maxPromptTokens}</>}
            </li>)}</ul>
            <a className="underline" href={model.referencePrice.source}>{t("Source")}</a>
          </details> : <> · {t("Published reference price")} · {t("Unknown")}</>}
        </li>)}</ul>
      </details>
      {collector.history.length > 0 && <details>
        <summary className="cursor-pointer">{t("Collection history")}</summary>
        <ul>{collector.history.map(run => <li key={run.startedAt}>
          {date(run.finishedAt, locale)} · {state(run.code)} · {run.changeCount} {t("Changes")}
        </li>)}</ul>
      </details>}
    </>}
  </>;
}

export default function AnthropicResources({ entries, runtimeEnabled, api, locale }) {
  const [resource, setResource] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  async function act(input) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await api(input);
      setResource(result.resource);
      if (result.refresh) setMessage(state(result.refresh.state));
    } catch {
      setMessage(t("Anthropic resource evidence could not be loaded or saved."));
    } finally {
      setBusy(false);
    }
  }

  return <div id="anthropic-resources"><Card title={t("Anthropic and Claude resource evidence")} icon="account_balance_wallet">
    <div className="space-y-4 text-sm">
      <p>{t("Dispatch not authorized")}. {t("Usage report amounts may differ from the final invoice.")}</p>
      {entries.length === 0 ? <p>{t("No Anthropic resources have been provisioned.")}</p> : <label className="block">
        {t("Billing scope")}
        <select value={resource?.id ?? ""} disabled={busy} className="block w-full rounded-lg border border-border bg-bg px-3 py-2"
          onChange={event => {
            if (event.target.value) void act({ action: "read_anthropic_resource", id: event.target.value });
            else setResource(null);
          }}>
          <option value="">{t("Select an option")}</option>
          {entries.map(entry => <option key={entry.id} value={entry.id}>{entry.id}</option>)}
        </select>
      </label>}
      {message && <p role="status">{message}</p>}
      {resource && <Resources key={resource.id} {...{ resource, act, busy, runtimeEnabled, locale }} />}
    </div>
  </Card></div>;
}
