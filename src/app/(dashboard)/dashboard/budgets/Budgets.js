"use client";

import Link from "next/link";
import { useEffect, useState, useSyncExternalStore } from "react";
import { getCurrentLocale, onLocaleChange, translate as t } from "@/i18n/runtime";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";
import Select from "@/shared/components/Select";

const modes = { fixed_daily: "Fixed Daily", adaptive_daily: "Adaptive Daily", monthly_only: "Monthly Only" };
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const allDays = weekdays.map((_, index) => index);
const workdays = [1, 2, 3, 4, 5];
const rates = { input: "Input", cachedInput: "Cached input", cacheWrite: "Cache writes", output: "Output", reasoning: "Reasoning" };
const labels = {
  authentication_required: "Sign in with an administrative session.",
  local_admin_required: "A local administrative session is required.",
  budget_revision_changed: "The configuration changed. Refresh and try again.",
  budget_assignment_conflict: "This connection and model are assigned to another budget.",
  budget_time_zone_immutable: "The time zone is fixed for a saved scope.",
  invalid_budget_amount: "Enter an exact USD amount with up to nine decimal places.",
  budget_simulation_credential_unavailable: "The credential is unavailable or conflicts with another connection.",
  budget_simulation_policy_or_tariff_unavailable: "Save a policy and tariff before assigning a connection.",
  budget_manager_credential_changed: "The credential changed or is unavailable.",
  budget_manager_policy_changed: "The policy changed. Save the assignment and accept again.",
  budget_manager_tariff_changed: "The tariff changed. Save the assignment and accept again.",
  zero_additional_charges_required: "This resource requires zero additional charges.",
  missing_day_opening: "The accounting day has not been opened.",
  policy_changed_since_opening: "The accounting policy changed after the day opened.",
  ineligible_day: "Today is outside the eligible schedule.",
  no_eligible_days_remaining: "No eligible days remain this month.",
  monthly_limit_reached: "The monthly limit is exhausted.",
  daily_limit_reached: "The daily limit is exhausted.",
  unsettled_usage_evidence: "Usage evidence is awaiting settlement.",
  prior_period_unresolved_dispatch: "A possible dispatch from a previous period still needs attribution.",
};
const explain = code => t(labels[code] ?? "Budget information is unavailable.");
const grid = "grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2";
const formClass = "flex min-w-0 flex-col gap-4";
const decimal = nanos => {
  if (nanos == null) return "";
  const padded = nanos.padStart(10, "0");
  return (padded.slice(0, -9) + "." + padded.slice(-9)).replace(/\.?0+$/, "");
};

async function api(scopeId, options) {
  const result = await fetch("/api/budgets" + (scopeId ? "?scopeId=" + encodeURIComponent(scopeId) : ""), {
    cache: "no-store", ...options,
  });
  const data = await result.json().catch(() => ({}));
  if (!result.ok) throw Object.assign(new Error(), { code: data.code });
  return data;
}

function Field({ name, label, ...props }) {
  return <Input id={"budget-" + name} name={name} label={t(label)} {...props} />;
}

function Choice({ name, label, ...props }) {
  return <div className="min-w-0">
    <label htmlFor={"budget-" + name} className="mb-1.5 block text-sm font-medium text-text-main">{t(label)}</label>
    <Select id={"budget-" + name} name={name} placeholder={t("Select an option")} {...props} />
  </div>;
}

function PolicyForm({ policy, save, busy }) {
  const [mode, setMode] = useState(policy?.mode ?? "adaptive_daily");
  const [days, setDays] = useState(policy?.eligibleWeekdays ?? allDays);
  return <Card title={t(policy ? "Budget policy" : "New budget")}>
    <form className={formClass} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      save({ action: "save_policy", scopeId: policy?.scopeId,
        expectedRevision: policy?.revision ?? null, name: data.get("name"), mode,
        monthlyAmount: data.get("monthlyAmount"), dailyAmount: data.get("dailyAmount"),
        timeZone: policy?.timeZone ?? data.get("timeZone"),
        eligibleWeekdays: [...days].sort((a, b) => a - b), zeroAdditionalChargesRequired: data.has("noCharge") });
    }}>
      <div className={grid}>
        <Field name="name" label="Budget name" required maxLength={80} defaultValue={policy?.name ?? ""} />
        <Field name="monthlyAmount" label="Monthly budget (USD)" inputMode="decimal" required defaultValue={decimal(policy?.monthlyLimit)} />
        <Choice name="mode" label="Distribution mode" value={mode} onChange={event => setMode(event.target.value)}
          options={Object.entries(modes).map(([value, label]) => ({ value, label: t(label) }))} />
        {mode === "fixed_daily" && <Field name="dailyAmount" label="Daily limit (USD)" inputMode="decimal" required defaultValue={decimal(policy?.dailyLimit)} />}
        <Field name="timeZone" label="Accounting time zone" required defaultValue={policy?.timeZone ?? "UTC"} disabled={Boolean(policy)} />
      </div>
      <fieldset>
        <legend className="mb-2 text-sm font-medium">{t("Eligible weekdays")}</legend>
        <div className="mb-3 flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={() => setDays(allDays)}>{t("Select all days")}</Button>
          <Button type="button" size="sm" variant="secondary" onClick={() => setDays(workdays)}>{t("Select Monday through Friday")}</Button>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-2">
        {weekdays.map((day, index) => <label className="flex items-center gap-2 text-sm" key={day}>
          <input type="checkbox" name="weekday" value={index} checked={days.includes(index)}
            onChange={event => {
              const checked = event.target.checked;
              setDays(current => checked ? [...current, index] : current.filter(day => day !== index));
            }} />
          {t(day)}
        </label>)}
        </div>
      </fieldset>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="noCharge"
        defaultChecked={policy?.zeroAdditionalChargesRequired} className="mt-1" />{t("This resource requires zero additional charges.")}</label>
      <Button type="submit" className="self-start" loading={busy}>{t("Save budget")}</Button>
    </form>
  </Card>;
}

function Diagnostics({ data, locale }) {
  const view = data.diagnostics;
  const currency = { style: "currency", currency: "USD", minimumFractionDigits: 2 };
  const rounded = new Intl.NumberFormat(locale, { ...currency, maximumFractionDigits: 2 });
  const exact = new Intl.NumberFormat(locale, { ...currency, maximumFractionDigits: 9 });
  const format = value => {
    if (value == null) return t("Unknown");
    if (value !== "0" && value.length < 8) return "< " + rounded.format("0.01");
    return rounded.format(decimal(value));
  };
  const projected = data.policy.mode === "adaptive_daily";
  const projectionLabel = "Next adaptive allocation (projection)";
  const amounts = [
    ["Monthly budget (USD)", data.policy.monthlyLimit], ["Calculated exposure", view.exposure],
    ["Calculated spend", view.monthly?.spent], ["Pending commitments", view.monthly?.pending],
    ["Monthly capacity left", view.monthly?.remaining], ["Daily allocation", view.daily?.allocation],
    ["Daily capacity left", view.daily?.remaining], ["Provider-reported charges", view.providerReportedCharge],
    ["Provider credit balance", view.providerCreditBalance],
  ];
  if (view.earlierUncertain) amounts.push(["Unresolved commitments from previous periods", view.earlierUncertain.reserved]);
  const indicators = [...amounts.map(([label, value]) => [label, format(value)]),
    ["Eligible days left", view.calendar?.eligibleDaysRemaining ?? t("Unknown")]];
  const exactAmounts = (projected ? [...amounts, [projectionLabel, view.projection?.allocation]] : amounts)
    .filter(([, value]) => value != null);
  return <Card title={t("Budget diagnostics")}>
    <p className="mb-4 text-sm text-text-muted">{t("Local estimates do not guarantee provider charges.")}</p>
    <dl className="grid min-w-0 grid-cols-1 gap-4 min-[420px]:grid-cols-2 lg:grid-cols-3">
      {indicators.map(([label, value]) => <div key={label} className="min-w-0">
        <dt className="text-sm text-text-muted">{t(label)}</dt><dd className="break-words font-semibold tabular-nums">{value}</dd>
      </div>)}
    </dl>
    {projected && <p className="mt-4 text-sm">
      <span>{t(projectionLabel)}</span>{" "}
      <span className="font-semibold">{format(view.projection?.allocation)}</span>{" "}
      {view.projection?.day && <time dateTime={view.projection.day}>{view.projection.day}</time>}
    </p>}
    <p className="mt-4 text-sm">{t("Policy status")}{" · "}{t(view.state === "available" ? "Available" : view.state === "limited" ? "Limited" : "Paused")}</p>
    {view.reasons?.length > 0 && <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-text-muted">
      {view.reasons.map(reason => <li key={reason}>{explain(reason)}</li>)}
    </ul>}
    <details className="mt-4 rounded-lg bg-surface-2 p-3">
      <summary className="cursor-pointer text-sm font-medium">{t("Technical details and exact amounts")}</summary>
      <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
        <div className="min-w-0"><dt>{t("Scope ID")}</dt><dd><code className="break-all">{data.policy.scopeId}</code></dd></div>
        {exactAmounts.map(([label, value]) => <div key={label} className="min-w-0">
          <dt>{t(label)}</dt><dd className="break-words tabular-nums">{exact.format(decimal(value))}</dd>
        </div>)}
      </dl>
    </details>
  </Card>;
}

function TariffForm({ data, busy, save }) {
  const [model, setModel] = useState("");
  const current = data.tariffs.find(item => item.model === model);
  return <Card title={t("USD tariff per million tokens")}>
    <form className={formClass} onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const entered = Object.fromEntries(Object.keys(rates).filter(key => values.get(key) !== "").map(key => [key, values.get(key)]));
      save({ action: "save_tariff", scopeId: data.policy.scopeId, model: model.trim(),
        expectedRevision: current?.revision ?? null, revision: values.get("revision"),
        priceKind: values.get("priceKind"), rates: entered });
    }}>
      <Field name="tariffModel" label="Canonical model ID" required value={model} onChange={event => setModel(event.target.value)} list="budget-tariff-models" />
      <datalist id="budget-tariff-models">{data.tariffs.map(item => <option value={item.model} key={item.model} />)}</datalist>
      {current && <p className="text-sm text-text-muted break-words">{t("Current tariff revision")}{" · "}{current.revision}</p>}
      <div key={current?.revision + model} className={grid}>
        <Field name="revision" label="New tariff revision" required />
        <Choice name="priceKind" label="Price type" defaultValue={current?.priceKind ?? "standard"}
          options={[{ value: "standard", label: t("Standard") }, { value: "discounted", label: t("Discounted") }]} />
        {Object.entries(rates).map(([key, label]) => <Field key={key} name={key} label={label} inputMode="decimal" defaultValue={current?.rates[key] ?? ""} />)}
      </div>
      <Button type="submit" className="self-start" loading={busy}>{t("Save tariff")}</Button>
    </form>
  </Card>;
}

function Consent({ assignment, scopeId, version, busy, save }) {
  return <form className="flex flex-col items-start gap-2" onSubmit={event => {
    event.preventDefault();
    save({ action: assignment.acceptedAt == null ? "accept_risk" : "revoke_risk", scopeId,
      connectionId: assignment.connectionId, model: assignment.model, revision: assignment.revision,
      acceptanceVersion: version, confirmed: new FormData(event.currentTarget).has("consent") });
  }}>
    {assignment.acceptedAt == null && !assignment.reason && <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" required name="consent" className="mt-1" />
      {t("I accept the risk of charges beyond the estimated budget.")}
    </label>}
    {(assignment.acceptedAt != null || !assignment.reason) && <Button type="submit" variant="secondary" loading={busy}>
      {t(assignment.acceptedAt != null ? "Revoke risk acceptance" : "Accept estimated spending")}
    </Button>}
  </form>;
}

function Assignments({ data, connections, busy, save }) {
  const [connectionId, setConnectionId] = useState("");
  const [model, setModel] = useState("");
  const saved = data.assignments.find(row => row.connectionId === connectionId && row.model === model);
  return <Card title={t("Connection assignments")}>
    <p className="mb-4 text-sm text-text-muted">{t("The saved connection supplies the credential. A tariff must exist before assignment.")}</p>
    <form className={formClass} onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      save({ action: "save_assignment", scopeId: data.policy.scopeId, connectionId, model, expectedRevision: saved?.revision ?? null,
        profile: { inputPaddingPercent: Number(values.get("padding")), maxBodyBytes: Number(values.get("bytes")),
          maxCompletionTokens: Number(values.get("completion")) } });
    }}>
      <div className={grid}>
        <Choice name="connection" label="OpenAI connection" required value={connectionId} onChange={event => setConnectionId(event.target.value)}
          options={connections.map(item => ({ value: item.id, label: item.name ?? item.id }))} />
        <Choice name="assignmentModel" label="Model with tariff" required value={model} onChange={event => setModel(event.target.value)}
          options={data.tariffs.map(item => ({ value: item.model, label: item.model }))} />
      </div>
      <details key={saved?.revision ?? "draft"} className="rounded-lg bg-surface-2 p-3">
        <summary className="cursor-pointer text-sm font-medium">{t("Estimator settings")}</summary>
        <div className={"mt-3 " + grid}>
          <Field name="padding" label="Input padding (%)" type="number" min="100" max="1000" required defaultValue={saved?.profile.inputPaddingPercent ?? 150} />
          <Field name="bytes" label="Maximum request bytes" type="number" min="256" max="65536" required defaultValue={saved?.profile.maxBodyBytes ?? 2048} />
          <Field name="completion" label="Maximum completion tokens" type="number" min="1" max="256" required defaultValue={saved?.profile.maxCompletionTokens ?? 100} />
        </div>
      </details>
      <Button type="submit" className="self-start" loading={busy} disabled={!connectionId || !model}>{t("Save assignment")}</Button>
    </form>
    {data.assignments.length > 0 && <ul className="mt-5 space-y-3">
      {data.assignments.map(item => <li key={item.connectionId + "/" + item.model} className="space-y-2 rounded-lg border border-border-subtle p-3">
        <h3 className="break-words font-semibold">{connections.find(connection => connection.id === item.connectionId)?.name ?? item.connectionId}{" · "}{item.model}</h3>
        <p className="text-sm text-text-muted">{t("Credential status")}{" · "}{t(item.credential === "configured" ? "Configured" : "Changed or unavailable")}</p>
        <p className="text-sm text-text-muted">{t("Risk acceptance")}{" · "}{t(item.accepted ? "Accepted" : "Pending")}{" · "}{data.riskVersion}</p>
        <p className="break-words text-sm text-text-muted">{t("Assigned tariff revision")}{" · "}{item.tariffRevision}</p>
        {item.reason && <p className="text-sm">{explain(item.reason)}</p>}
        <Consent key={item.revision} assignment={item} scopeId={data.policy.scopeId} version={data.riskVersion} busy={busy} save={save} />
      </li>)}
    </ul>}
  </Card>;
}

export default function Budgets() {
  const locale = useSyncExternalStore(onLocaleChange, getCurrentLocale, () => "en");
  const [selection, setSelection] = useState(null);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    const options = { signal: abort.signal };
    Promise.all([api(null, options), selection ? api(selection, options) : null])
      .then(([index, detail]) => { if (!abort.signal.aborted) setState({ index, detail, selection }); })
      .catch(error => { if (!abort.signal.aborted) setState({ error: error.code ?? "network_error", selection }); });
    return () => abort.abort();
  }, [selection, revision]);

  async function save(input) {
    setBusy(true);
    setMessage(null);
    try {
      const saved = await api(null, { method: "POST", headers: { "Content-Type": "application/json", "x-budget-admin": "1" }, body: JSON.stringify(input) });
      setSelection(saved.scopeId ?? input.scopeId);
      setRevision(value => value + 1);
      setMessage({ saved: true });
    } catch (error) { setMessage({ error: error.code ?? "network_error" }); }
    finally { setBusy(false); }
  }

  const { index, detail, error } = state?.selection === selection ? state : {};
  return <section aria-label={t("Budgets")} className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-5">
    <Card title={t("Budgets")} icon="account_balance_wallet">
      <div className="mb-4 space-y-1 rounded-lg border border-border-subtle bg-surface-2 p-3 text-sm">
        <p className="font-semibold">{t("Protected Budget Manager transport is simulated only.")}</p>
        <p>{t("Conventional routing is not protected by these budgets.")}</p>
      </div>
      {index?.geminiResources && <Link className="mb-3 block text-sm text-primary underline" href="/dashboard/smart-router#gemini-resources">
        {t("View Gemini economic evidence (read-only)")}
      </Link>}
      {index && <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <Choice name="selectedScope" label="Choose budget" value={selection ?? ""} onChange={event => { setSelection(event.target.value || null); setMessage(null); }}
            options={index.budgets.map(item => ({ value: item.scopeId, label: item.name ?? item.scopeId }))} />
        </div>
        <Button type="button" variant="secondary" onClick={() => { setSelection(null); setMessage(null); }}>{t("New budget")}</Button>
        <Button type="button" variant="secondary" onClick={() => setRevision(value => value + 1)}>{t("Refresh")}</Button>
      </div>}
    </Card>
    {message && <p role={message.error ? "alert" : "status"} className="text-sm">{message.saved ? t("Budget settings saved.") : explain(message.error)}</p>}
    {error && <p role="alert" className="text-sm">{explain(error)}</p>}
    {!index && !error && <p role="status" className="text-sm">{t("Loading budgets…")}</p>}
    {(index?.truncated || detail?.truncated) && <p className="text-sm">{t("Only the first 100 entries are shown.")}</p>}
    {detail && <Diagnostics data={detail} locale={locale} />}
    {index && <PolicyForm key={detail?.policy.revision ?? "new"} policy={detail?.policy} save={save} busy={busy} />}
    {detail && <div className="grid min-w-0 grid-cols-1 gap-5 xl:grid-cols-2">
      <TariffForm key={detail.policy.scopeId} data={detail} save={save} busy={busy} />
      <Assignments key={detail.policy.scopeId} data={detail} connections={index.connections} save={save} busy={busy} />
    </div>}
  </section>;
}
