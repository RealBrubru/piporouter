"use client";

import { useState } from "react";
import { translate as t } from "@/i18n/runtime";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";

const scopeLabels = { personal: "Personal account", organization: "Organization", enterprise: "Enterprise" };
const statuses = { observed: "Observed", empty: "No usage rows reported", unavailable: "Unavailable", unknown: "Unknown",
  current: "Current", expired: "Evidence expired", succeeded: "Succeeded", rate_limited: "Rate limit observed",
  authorization: "Permission denied", partial_response: "Partial response", http_error: "Service unavailable",
  configuration: "Configuration required", backoff: "Collection delayed", disabled: "Disabled", busy: "Collection in progress",
  verified: "Verified", declared: "Administrator declared", exhausted: "Exhausted" };
const changeLabels = { declaration_changed: "Declaration changed", report_changed: "Report availability changed",
  report_rates_changed: "Reported rates changed", usage_evidence_changed: "Usage evidence changed" };
const selectedClass = "w-full rounded-lg border border-border bg-bg px-3 py-2 text-sm";
const show = value => value ?? t("Unknown");
const status = value => t(statuses[value] ?? "Unknown");
const amount = (value, unit) => value == null ? t("Unknown") : `${value} ${unit}`;
const optional = (form, field) => String(form.get(field) ?? "").trim() || null;

function BillingReport({ title, report }) {
  return <details className="rounded-lg border border-border p-3">
    <summary className="cursor-pointer font-medium">{t(title)} · {report.month} · {status(report.state)}</summary>
    <p className="my-2 text-text-muted">{status(report.freshness)}{report.availability && <> · {status(report.availability)}</>}
      {report.code && <> · {status(report.code)}</>}</p>
    {report.rows?.length > 0 && <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead><tr>{["Model", "Reported unit price (USD)", "Gross", "Discount", "Net", "Input / output tokens", "Cache read / write tokens"]
          .map(label => <th key={label} className="px-2 py-1">{t(label)}</th>)}</tr></thead>
        <tbody>{report.rows.map((row, index) => <tr key={index} className="border-t border-border">
          <td className="px-2 py-2">{show(row.model)}<span className="block text-text-muted">{row.sku}</span></td>
          <td className="px-2">{row.pricePerUnit}</td>
          {["gross", "discount", "net"].map(key => <td key={key} className="px-2">{row[key + "Quantity"]} {report.unit}
            <span className="block text-text-muted">{row[key + "Amount"]} USD</span></td>)}
          <td className="px-2">{show(row.tokens.tokenInput)} / {show(row.tokens.tokenOutput)}</td>
          <td className="px-2">{show(row.tokens.tokenCacheRead)} / {show(row.tokens.tokenCacheWrite)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </details>;
}

function Declaration({ resource, connections, save, busy }) {
  const account = resource?.declaration;
  const [scope, setScope] = useState(account?.billingScope ?? "personal");
  function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const spend = optional(form, "additionalSpend");
    save({ action: "declare_copilot_account", expectedRevision: account?.revision ?? null, declaration: {
      accountId: account?.accountId ?? optional(form, "accountId"), username: optional(form, "username"), billingScope: scope,
      billingEntityId: scope === "personal" ? null : account?.billingEntityId ?? optional(form, "billingEntityId"),
      credentialRef: scope === "personal" ? optional(form, "credentialRef") : null,
      connectionIds: form.getAll("connectionIds"), plan: optional(form, "plan"),
      baseCredits: optional(form, "baseCredits"), flexCredits: optional(form, "flexCredits"),
      subscriptionUsd: optional(form, "subscriptionUsd"), additionalSpend: spend === null ? null : spend === "possible",
      legacyMonth: scope === "personal" ? optional(form, "legacyMonth") : null, remainingCredits: account?.remainingCredits ?? null,
    } });
  }
  return <details className="rounded-lg border border-border p-3">
    <summary className="cursor-pointer font-medium">{t(account ? "Edit Copilot declaration" : "Declare Copilot account")}</summary>
    <form onSubmit={submit} className="mt-3 grid gap-3 sm:grid-cols-2">
      <label>{t("Billing scope")}
        <select value={scope} disabled={Boolean(account)} onChange={event => setScope(event.target.value)} className={selectedClass}>
          {Object.entries(scopeLabels).map(([id, label]) => <option key={id} value={id}>{t(label)}</option>)}
        </select>
      </label>
      <Input id="copilot-accountId" name="accountId" label={t("GitHub user ID")} defaultValue={account?.accountId} readOnly={Boolean(account)} required />
      <Input id="copilot-username" name="username" label={t("GitHub username")} defaultValue={account?.username} required />
      {scope === "personal" ? <Input id="copilot-credentialRef" name="credentialRef" label={t("Private billing credential reference")}
        placeholder="ref:copilot-personal" required /> : <Input id="copilot-billingEntityId" name="billingEntityId" label={t("Billing entity ID")}
        defaultValue={account?.billingEntityId} readOnly={Boolean(account)} required />}
      <label>{t("Declared plan")}
        <select name="plan" key={scope} defaultValue={account?.plan ?? ""} className={selectedClass}>
          <option value="">{t("Unknown")}</option>
          {(scope === "personal" ? ["free", "student", "pro", "pro_plus", "max"] : ["business", "enterprise"]).map(plan =>
            <option key={plan} value={plan}>{plan}</option>)}
        </select>
      </label>
      <Input id="copilot-subscriptionUsd" name="subscriptionUsd" label={t("Declared monthly subscription (USD)")} defaultValue={account?.subscriptionUsd} />
      <Input id="copilot-baseCredits" name="baseCredits" label={t("Declared monthly base credits")} defaultValue={account?.baseCredits} />
      <Input id="copilot-flexCredits" name="flexCredits" label={t("Declared monthly flex allotment")} defaultValue={account?.flexCredits} />
      <label>{t("Additional spending declaration")}
        <select name="additionalSpend" defaultValue={account?.additionalSpend == null ? "" : account.additionalSpend ? "possible" : "disabled"} className={selectedClass}>
          <option value="">{t("Unknown")}</option><option value="possible">{t("Possible")}</option>
          <option value="disabled">{t("Disabled according to administrator")}</option>
        </select>
      </label>
      {scope === "personal" && <Input id="copilot-legacy-month" type="month" name="legacyMonth" label={t("Historical premium requests month")} defaultValue={account?.legacyMonth} />}
      {connections.length > 0 && <fieldset className="space-y-1 sm:col-span-2">
        <legend>{t("Connections sharing this billing account")}</legend>
        {connections.map(item => <label key={item.id} className="block">
          <input type="checkbox" name="connectionIds" value={item.id} defaultChecked={account?.connectionIds.includes(item.id)} /> {item.name ?? item.id}
        </label>)}
      </fieldset>}
      <Button type="submit" size="sm" disabled={busy}>{t("Save declaration")}</Button>
    </form>
  </details>;
}

export default function CopilotResources({ accounts, connections, runtimeEnabled, api, locale }) {
  const [entries, setEntries] = useState(accounts);
  const [resource, setResource] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  async function act(request) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await api(request);
      setResource(result.resource);
      if (request.action === "declare_copilot_account") {
        const { id, declaration } = result.resource;
        setEntries(current => [...current.filter(item => item.id !== id), { id, ...declaration }]);
      }
      if (result.refresh) setMessage(status(result.refresh.state));
    } catch { setMessage(t("Copilot billing information could not be loaded or saved.")); }
    finally { setBusy(false); }
  }
  const economics = resource?.economics;
  const collector = resource?.collector;
  const quota = economics?.consumption.quota;
  return <Card title={t("GitHub Copilot billing evidence")} icon="account_balance_wallet">
    <div className="space-y-4 text-sm">
      <p>{t("Dispatch not authorized")}. {t("Usage report amounts may differ from the final invoice.")}</p>
      <label className="block">{t("Billing account")}
        <select value={resource?.id ?? ""} disabled={busy} className={selectedClass} onChange={event => {
          const id = event.target.value;
          if (id) void act({ action: "read_copilot_resources", id });
          else setResource(null);
        }}>
          <option value="">{t("New billing account")}</option>
          {entries.map(item => <option key={item.id} value={item.id}>{item.username} · {t(scopeLabels[item.billingScope])}</option>)}
        </select>
      </label>
      <Declaration key={resource?.declaration.revision ?? "new"} resource={resource} connections={connections} save={act} busy={busy} />
      {message && <p role="status">{message}</p>}
      {economics && <>
        <dl className="grid gap-1 sm:grid-cols-[auto_1fr]">
          <dt>{t("GitHub account identity")}</dt><dd>{status(economics.accountIdentity.status)}</dd>
          <dt>{t("Declared plan")}</dt><dd>{show(economics.access.plan)} · {t("Administrator declared")}</dd>
          <dt>{t("Declared monthly subscription (USD)")}</dt><dd>{show(economics.valuation.subscription.amount)}</dd>
          <dt>{t("Declared monthly base credits")}</dt><dd>{show(quota.baseCredits)}</dd>
          <dt>{t("Declared monthly flex allotment")}</dt><dd>{show(quota.flexCredits)}</dd>
          <dt>{t("Declared remaining credits")}</dt><dd>{amount(quota.remaining.amount, "AI credits")} · {status(quota.remaining.status)}</dd>
          <dt>{t("Verified remaining capacity")}</dt><dd>{show(quota.verifiedRemaining)}</dd>
          <dt>{t("Additional charge exposure")}</dt><dd>{economics.exposure.status === "possible" ? t("Possible") : t("Unknown")}</dd>
          {quota.renewal && <><dt>{t("Documented credit renewal")}</dt><dd>
            {new Date(quota.renewal.at).toLocaleString(locale, { timeZone: "UTC", timeZoneName: "short" })}</dd></>}
        </dl>
        {collector ? <>
          {!runtimeEnabled && <p>{t("Copilot billing collection is disabled in the runtime.")}</p>}
          <p>{t("Last successful collection")} {collector.lastSuccess == null ? t("Unknown")
            : new Date(collector.lastSuccess).toLocaleString(locale)} · {status(collector.lastAttempt?.code)}</p>
          <form key={resource.id + collector.enabled + collector.intervalMinutes} className="flex flex-wrap items-end gap-3" onSubmit={event => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            void act({ action: "configure_copilot_billing", id: resource.id, enabled: form.has("enabled"),
              intervalMinutes: Number(form.get("intervalMinutes")) });
          }}>
            <label><input type="checkbox" name="enabled" defaultChecked={collector.enabled} /> {t("Periodic collection")}</label>
            <Input id="copilot-intervalMinutes" name="intervalMinutes" type="number" min="1" max="1440" label={t("Interval (minutes)")} defaultValue={collector.intervalMinutes} required />
            <Button type="submit" size="sm" variant="secondary" disabled={busy}>{t("Save")}</Button>
            <Button type="button" size="sm" variant="secondary" disabled={busy || !runtimeEnabled}
              onClick={() => act({ action: "refresh_copilot_billing", id: resource.id })}>{t("Refresh")}</Button>
          </form>
          <BillingReport title="AI Credits usage" report={economics.consumption.billable.credits} />
          <BillingReport title="Historical premium requests" report={economics.consumption.billable.premiumRequests} />
          {economics.consumption.billable.historical.credits.map(report =>
            <BillingReport key={report.month} title="AI Credits usage" report={report} />)}
          {economics.consumption.billable.historical.premiumRequests.map(report =>
            <BillingReport key={report.month} title="Historical premium requests" report={report} />)}
          {collector.history.length > 0 && <details>
            <summary className="cursor-pointer">{t("Collection history")}</summary>
            <ul className="mt-2 space-y-1">{collector.history.map(run => <li key={run.startedAt}>
              {new Date(run.finishedAt).toLocaleString(locale)} · {status(run.code)} · {run.changeCount} {t("Changes")}
              {run.changes.length > 0 && <ul className="ml-4 text-text-muted">{run.changes.map((change, index) => <li key={index}>
                {t(changeLabels[change.kind] ?? "Unknown")}{change.month && <> · {change.month}</>}
              </li>)}</ul>}
            </li>)}</ul>
          </details>}
        </> : <p>{t("Organization and enterprise evidence is administrator-declared only.")}</p>}
      </>}
    </div>
  </Card>;
}
