"use client";

import { useEffect, useState } from "react";
import { translate as t } from "@/i18n/runtime";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";

const states = {
  succeeded: "Succeeded", rate_limited: "Rate limit observed", partial_response: "Partial response",
  current: "Current", expired: "Evidence expired", disabled: "Disabled", busy: "Collection in progress",
  backoff: "Collection delayed", credential_changed: "Credential changed", declared: "Administrator declared",
  free: "Free Tier", paid: "Paid Tier", prepay: "Prepay", postpay: "Postpay", none: "No billing declared",
  shutdown_announced: "Shutdown announced", earliest_shutdown_date_reached: "Earliest shutdown date reached",
  model_listed: "Model listed", model_metadata_changed: "Model metadata changed", credential_listing_changed: "Credential listing changed",
  reported_daily_usage_reaches_declared_limit: "Reported daily usage has reached the declared limit.",
};
const label = key => t(states[key] ?? "Unknown");
const value = item => item == null ? t("Unknown") : item;

export function GeminiEconomics({ evidence }) {
  const reference = evidence?.reference;
  return <dl className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr]">
    <dt>{t("Gemini project tier")}</dt><dd>{label(evidence?.tier)}</dd>
    <dt>{t("Gemini billing mode")}</dt><dd>{label(evidence?.billingMode)}</dd>
    <dt>{t("Published Free Tier availability")}</dt><dd>{evidence?.freeTierPublished == null ? t("Unknown") : t(evidence.freeTierPublished ? "Yes" : "No")}</dd>
    <dt>{t("Reference price")}</dt>
    <dd>{reference ? <>
      {t("Input")} {reference.input} · {t("Output")} {reference.output} USD / 1M · {label(reference.status)}
      <span className="block text-text-muted">{t("Maximum input for this price band")} {reference.maxInputTokens}</span>
    </> : t("Unknown")}</dd>
    <dt>{t("Earliest published shutdown date")}</dt><dd>{value(evidence?.earliestShutdown)} · {label(evidence?.lifecycle)}</dd>
    <dt>{t("Monetary authorization")}</dt><dd>{t("Dispatch not authorized")}</dd>
  </dl>;
}

function ProjectQuota({ quotas, locale }) {
  if (!quotas) return null;
  return <div className="space-y-2">
    <p>{t("Gemini quota day")} {quotas.window?.day} · {quotas.window?.timeZone}</p>
    {quotas.window && <p>{t("Limit renews")} {new Date(quotas.window.resetsAt).toLocaleString(locale, { timeZone: quotas.window.timeZone, timeZoneName: "short" })}</p>}
    <dl className="grid grid-cols-1 gap-1 sm:grid-cols-[auto_1fr]">
      <dt>{t("Nominal published limits")}</dt><dd>{quotaLimits(quotas.nominal)} · {label(quotas.declarationStatus)}</dd>
      <dt>{t("Project limits declared from AI Studio")}</dt><dd>{quotaLimits(quotas.projectLimits)}</dd>
      <dt>{t("Local usage records today")}</dt><dd>{value(quotas.local.dayRequestRecords)}</dd>
      <dt>{t("Local input tokens in the last minute")}</dt><dd>{value(quotas.local.minuteInputTokens)}</dd>
      <dt>{t("Provider daily usage transcribed by administrator")}</dt><dd>{value(quotas.providerReported?.rpd)}</dd>
      <dt>{t("Verified remaining capacity")}</dt><dd>{value(quotas.verifiedRemaining)}</dd>
    </dl>
    {states[quotas.diagnostic] && <p>{label(quotas.diagnostic)}</p>}
  </div>;
}

function quotaLimits(limits) {
  return limits && Object.keys(limits).length ? Object.entries(limits).map(([key, number]) => `${key.toUpperCase()} ${number}`).join(" · ") : t("Unknown");
}

function ResourceView({ connectionId, runtimeEnabled, api, locale }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [minutes, setMinutes] = useState("15");
  const [projectNumber, setProjectNumber] = useState("");
  const [model, setModel] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    api({ action: "read_gemini_resources", connectionId }, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) {
          setData(result);
          setEnabled(result.lifecycle.enabled);
          setMinutes(String(result.lifecycle.intervalMinutes));
          setProjectNumber(result.resources.binding.projectNumber ?? "");
        }
      })
      .catch(() => { if (!controller.signal.aborted) setMessage("Gemini resource evidence could not be loaded."); });
    return () => controller.abort();
  }, [api, connectionId]);
  async function submit(action, body) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await api({ action, connectionId, ...body });
      setData(result);
      if (result.refresh) setMessage(states[result.refresh.state] ?? "Gemini resource evidence could not be loaded.");
    } catch {
      setMessage("Gemini resource evidence could not be loaded.");
    } finally {
      setBusy(false);
    }
  }
  return <div className="space-y-4 text-sm">
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
      event.preventDefault();
      void submit("configure_gemini_lifecycle", { enabled, intervalMinutes: Number(minutes) });
    }}>
      <label className="flex items-center gap-2 self-center"><input type="checkbox" checked={enabled}
        onChange={event => setEnabled(event.target.checked)} />{t("Enable periodic collection")}</label>
      <Input label={t("Interval in minutes")} required type="number" min={1} max={1440} value={minutes}
        onChange={event => setMinutes(event.target.value)} />
      <Button type="submit" size="sm" disabled={busy || !data}>{t("Save collection settings")}</Button>
      <Button type="button" size="sm" variant="secondary" disabled={busy || !runtimeEnabled}
        onClick={() => submit("refresh_gemini_lifecycle", {})}>{t("Collect resource metadata")}</Button>
    </form>
    {!runtimeEnabled && <p>{t("Gemini collection is disabled in this runtime.")}</p>}
    {message && <p role="status">{t(message)}</p>}
    {data && <>
      <p>{t("Gemini catalog evidence")} · {label(data.lifecycle.catalogStatus)}{data.lifecycle.lastAttempt && <> · {label(data.lifecycle.lastAttempt.code)}</>}</p>
      {data.lifecycle.catalog && <p>{t("Valid until")} {new Date(data.lifecycle.catalog.evidence.validUntil).toLocaleString(locale)}</p>}
      <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
        event.preventDefault();
        void submit("bind_gemini_project", { projectNumber, expectedRevision: data.resources.binding.revision });
      }}>
        <Input label={t("Google Cloud project number")} required pattern="[1-9][0-9]{0,19}" inputMode="numeric"
          value={projectNumber} onChange={event => setProjectNumber(event.target.value)} />
        <Button type="submit" size="sm" disabled={busy}>{t("Declare project binding")}</Button>
        <span>{label(data.resources.binding.state)}</span>
      </form>
      <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
        event.preventDefault();
        void submit("read_gemini_resources", { model });
      }}>
        <Input label={t("Exact Gemini model ID")} value={model} required list="gemini-resource-models"
          pattern="gemini-[a-z0-9_.-]+" onChange={event => setModel(event.target.value)} />
        <datalist id="gemini-resource-models">{data.lifecycle.catalog?.models.filter(item => item.id.startsWith("gemini-"))
          .map(item => <option key={item.id} value={item.id} />)}</datalist>
        <Button type="submit" size="sm" disabled={busy}>{t("Read quota and price evidence")}</Button>
      </form>
      {data.lifecycle.history.length > 0 && <details>
        <summary>{t("Recent collection changes and failures")}</summary>
        <ul className="mt-2 space-y-1">{data.lifecycle.history.map(run => <li key={run.startedAt + ":" + run.finishedAt}>
          {new Date(run.finishedAt).toLocaleString(locale)} · {label(run.code)}
          {run.changes.length > 0 && <ul className="ml-4 list-disc">{run.changes.map(change => <li key={change.kind + ":" + change.model}>
            {label(change.kind)} · {change.model}
          </li>)}</ul>}
        </li>)}</ul>
      </details>}
      {data.resources.quotas && <ProjectQuota quotas={data.resources.quotas} locale={locale} />}
      {data.resources.resourceEconomics && <GeminiEconomics evidence={data.resources.resourceEconomics} />}
      {data.lifecycle.catalog && <details>
        <summary>{t("Discovered model capabilities")}</summary>
        <ul className="mt-2 space-y-1 break-words">{data.lifecycle.catalog.models.map(item => <li key={item.id}>
          {item.id} · {value(item.baseModelId)} · {t("Version")} {value(item.version)} · {t("Input tokens")} {value(item.inputTokenLimit)}
          {" · "}{t("Output tokens")} {value(item.outputTokenLimit)} · {item.methods === null ? t("Capabilities unknown") : item.methods.length ? item.methods.join(", ") : t("No generation methods listed")}
        </li>)}</ul>
      </details>}
    </>}
  </div>;
}

export default function GeminiResources({ connections, runtimeEnabled, api, locale }) {
  const [connectionId, setConnection] = useState("");
  if (!connections.length) return null;
  return <Card title={t("Gemini resource evidence")} icon="info" className="min-w-0">
    <p id="gemini-resources" className="mb-3 text-sm text-text-muted">{t("Gemini Developer API metadata is read-only. Project declarations do not authorize dispatch.")}</p>
    <label className="mb-3 grid gap-1 text-sm">{t("Connection")}
      <select className="rounded-lg border border-border bg-surface p-2" value={connectionId} onChange={event => setConnection(event.target.value)}>
        <option value="">{t("Select a connection")}</option>
        {connections.map(item => <option key={item.id} value={item.id}>{item.name ?? item.id}</option>)}
      </select>
    </label>
    {connectionId && <ResourceView key={connectionId} connectionId={connectionId} runtimeEnabled={runtimeEnabled} api={api} locale={locale} />}
  </Card>;
}
