"use client";

import { useId, useState } from "react";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Select from "@/shared/components/Select";

const MODES = { observation: "Observation", quota_guard: "Quota Guard", quota_only: "Quota Only" };
const SOURCES = [{ value: "local_only", label: "Local only" }, { value: "reconciled", label: "Reconciled remote and local" }];
const REASONS = {
  authentication_required: "Sign in with the local administrative password.",
  local_admin_required: "A local administrator session is required.",
  invalid_quota_guard_origin: "This update must come from this Dashboard.",
  invalid_quota_guard_request: "Check limits, model, policy settings and consent.",
  unsupported_quota_scope: "This scope is unavailable for Guard configuration.",
  policy_changed: "The policy changed. Reload before continuing.",
  modality_conflict: "A protected modality or existing commitment conflicts with this change.",
  QUOTA_CREDENTIAL_CONFLICT: "A protected credential conflicts with another connection.",
  unverified_binding: "The connection is no longer linked to this organization.",
  guard_policy_unavailable: "Save the Guard policy before protecting a connection.",
  quota_guard_unavailable: "Quota Guard settings are temporarily unavailable.",
  isolated_admission_required: "Guard admission is available only in the isolated pilot.",
  risk_acceptance_required: "The current risk terms have not been accepted.",
  local_only_external_risk_acceptance_required: "Unknown external exposure requires separate acceptance.",
  local_coverage_unknown: "Local coverage is unknown.",
  local_coverage_partial: "Local coverage is partial.",
  quota_storage_unavailable: "The required native SQLite storage is unavailable.",
  remote_coverage_missing: "Waiting for administrative usage data.",
  remote_collection_not_recent: "Administrative usage data is not recent.",
  remote_horizon_insufficient: "The administrative observation does not cover enough of the window.",
  prior_window_unresolved: "Commitments from a prior window remain unresolved.",
  zero_charge_requirement: "This scope requires zero additional charges and cannot use Quota Guard.",
};

const field = "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text-main";
const tokens = value => value == null ? "Unavailable" : `${value} tokens`;
const time = value => value == null ? "Unavailable" : new Date(value).toISOString().replace("T", " ").replace(".000Z", " UTC");
const message = code => REASONS[code] ?? code?.replaceAll("_", " ") ?? REASONS.quota_guard_unavailable;

function NumberField({ name, initial, min, max, step = "1" }) {
  return <label className="grid gap-1 text-sm text-text-muted">
    {name}
    <input className={field} name={name} type="number" defaultValue={initial ?? ""} min={min} max={max} step={step} required />
  </label>;
}

function Flag({ children, checked, setChecked }) {
  return <label className="flex items-start gap-2 text-sm text-text-main">
    <input type="checkbox" className="mt-1" checked={checked} onChange={event => setChecked(event.target.checked)} />
    <span>{children}</span>
  </label>;
}

function Stat({ label, children }) {
  return <div><dt className="text-xs text-text-muted">{label}</dt><dd className="text-sm font-medium text-text-main">{children}</dd></div>;
}

function GuardConfiguration({ data, update, busy }) {
  const { policy, risk } = data;
  const [source, setSource] = useState(policy?.source ?? "local_only");
  const [consent, setConsent] = useState(false);
  const [external, setExternal] = useState(false);
  const sourceId = useId();
  const modelId = useId();
  const estimator = policy?.estimator;
  function save(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const number = key => Number(form.get(key));
    update({
      action: "save_policy", expectedRevision: policy?.revision ?? null, source,
      nominalLimit: number("Nominal allowance (tokens)"), safetyMargin: number("Organization safety margin (%)") / 100,
      localCap: source === "local_only" ? form.get("Local daily cap (tokens)") : null,
      maxCollectionAgeMs: number("Maximum administrative data age (seconds)") * 1000,
      maxObservationTailMs: policy?.maxObservationTailMs ?? 60_000, maxReportingLagMs: policy?.maxReportingLagMs ?? 0,
      zeroAdditionalChargesRequired: form.get("zero-charges") === "on",
      estimator: {
        model: form.get("model"), inputPaddingPercent: number("Input estimate factor (%)"),
        maxBodyBytes: number("Maximum body bytes"), maxCompletionTokens: number("Maximum completion tokens"),
      },
    });
  }
  return <div className="grid gap-5">
    <form onSubmit={save} className="grid gap-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div className="grid gap-1"><label htmlFor={sourceId} className="text-sm text-text-muted">Usage source</label>
          <Select id={sourceId} value={source} options={SOURCES} onChange={event => setSource(event.target.value)} />
        </div>
        <NumberField name="Nominal allowance (tokens)" initial={data.nominalLimit} min="1" />
        {source === "local_only" && <NumberField name="Local daily cap (tokens)" initial={policy?.localCap} min="1" />}
        <NumberField name="Organization safety margin (%)" initial={data.safetyMargin * 100} min="0" max="99.9999" step="any" />
        <NumberField name="Maximum administrative data age (seconds)" initial={(policy?.maxCollectionAgeMs ?? 300000) / 1000} min="0" step="any" />
        <label className="grid gap-1 text-sm text-text-muted" htmlFor={modelId}>Estimator model
          <select id={modelId} name="model" className={field} defaultValue={estimator?.model ?? data.models[0]} required>
            {data.models.map(model => <option key={model} value={model}>{model}</option>)}
          </select>
        </label>
        <NumberField name="Input estimate factor (%)" initial={estimator?.inputPaddingPercent ?? 150} min="100" max="1000" />
        <NumberField name="Maximum body bytes" initial={estimator?.maxBodyBytes ?? 2048} min="256" max="65536" />
        <NumberField name="Maximum completion tokens" initial={estimator?.maxCompletionTokens ?? 100} min="1" max="256" />
      </div>
      <p className="text-xs text-text-muted">Estimator method · {data.estimatorMethod}. The safety margin applies to all groups in this organization.</p>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="zero-charges"
        defaultChecked={policy?.zeroAdditionalChargesRequired} /> This scope requires zero additional charges</label>
      <div><Button type="submit" variant="primary" disabled={busy || !data.models.length}>Save Guard policy</Button></div>
    </form>
    <section aria-label="Risk acceptance" className="grid gap-2 border-t border-border pt-4">
      <h3 className="text-sm font-semibold">Risk acceptance</h3>
      <p className="text-sm text-text-muted">Terms version · {risk.version}. Estimates can differ from billed usage.</p>
      {risk.accepted ? <>
        <p className="text-sm text-text-main">Accepted for the saved revision · {time(risk.acceptedAt)}</p>
        {risk.externalUnknownAccepted && <p className="text-sm text-text-muted">Unknown external usage accepted.</p>}
        <div><Button variant="outline" disabled={busy} onClick={() => update({ action: "revoke_risk", revision: policy.revision })}>Revoke acceptance</Button></div>
      </> : <>
        <Flag checked={consent} setChecked={setConsent}>I accept the residual risk of additional charges for the saved policy.</Flag>
        {policy?.source === "local_only" && <Flag checked={external} setChecked={setExternal}>I accept that usage outside this gateway is unknown.</Flag>}
        <div><Button variant="outline" disabled={busy || policy?.state !== "saved" || policy?.zeroAdditionalChargesRequired ||
          !consent || (policy.source === "local_only" && !external)} onClick={() => update({
          action: "accept_risk", revision: policy.revision, version: risk.version, accepted: true, externalUnknownAccepted: external,
        })}>Accept saved risk terms</Button></div>
      </>}
    </section>
  </div>;
}

function ConnectionModes({ connections, update, busy }) {
  const [selected, setSelected] = useState("");
  const [mode, setMode] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const connection = connections.find(item => item.id === selected) ?? connections[0];
  const connectionId = useId();
  const modeId = useId();
  if (!connection) return <p className="text-sm text-text-muted">No direct OpenAI API-key connection is linked to this organization.</p>;
  return <div className="grid gap-3">
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="grid gap-1"><label htmlFor={connectionId} className="text-sm text-text-muted">Managed connection</label>
        <Select id={connectionId} value={connection.id} options={connections.map(item => ({
          value: item.id, label: `${item.label ?? item.id} · ${MODES[item.mode]}`,
        }))} onChange={event => { setSelected(event.target.value); setMode(""); setConfirmed(false); }} />
      </div>
      <div className="grid gap-1"><label htmlFor={modeId} className="text-sm text-text-muted">Connection modality</label>
        <Select id={modeId} value={mode || connection.mode} disabled={busy || connection.mode !== "observation"}
          options={Object.entries(MODES).map(([value, label]) => ({ value, label }))}
          onChange={event => { setMode(event.target.value); setConfirmed(false); }} />
      </div>
    </div>
    <p className="text-sm text-text-muted">Credential confirmation · {connection.credential === "confirmed" ? "Confirmed" :
      connection.credential === "configured" ? "Configured only" : "Unknown"}{!connection.active && " · Connection inactive"}</p>
    {connection.mode === "observation" && mode && mode !== "observation" && <>
      <Flag checked={confirmed} setChecked={setConfirmed}>Remove this connection from legacy routing. Saving a protected modality does not admit traffic.</Flag>
      <div><Button variant="outline" disabled={busy || !confirmed} onClick={() => update({
        action: "protect_connection", connectionId: connection.id, mode, acknowledged: true,
      })}>Save protected modality</Button></div>
    </>}
    {connection.mode !== "observation" && <p className="text-sm text-text-muted">Protected connections cannot be downgraded or rotated here.</p>}
  </div>;
}

export default function QuotaGuardPanel({ data, error, url, refresh }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  async function update(payload) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await fetch(url, {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Quota-Admin": "1" }, body: JSON.stringify(payload),
      });
      if (!result.ok) setNotice({ error: true, text: message((await result.json()).code) });
      else {
        setNotice({ text: "Saved. Dispatch remains subject to independent admission." });
        refresh();
      }
    } catch {
      setNotice({ error: true, text: REASONS.quota_guard_unavailable });
    } finally {
      setBusy(false);
    }
  }
  const diagnostics = data?.diagnostics;
  return <Card>
    <section className="grid gap-4" aria-label="Quota Guard administration">
      <div>
        <h2 className="text-lg font-semibold text-text-main">Quota Guard</h2>
        <p className="text-sm text-text-muted">Observation leaves attempts unprotected. Guard requires isolated pilot admission. Quota Only is unavailable for live traffic.</p>
      </div>
      {error && <p role="status" className="text-sm text-text-muted">{message(
        { 401: "authentication_required", 403: "local_admin_required", 404: "unsupported_quota_scope" }[error] ?? "quota_guard_unavailable")}</p>}
      {notice && <p role={notice.error ? "alert" : "status"} className="text-sm">{notice.text}</p>}
      {data && <>
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Policy">{data.policy?.state === "saved" ? "Saved" : data.policy ? "Review required" : "Not configured"}</Stat>
          <Stat label="Risk acceptance">{data.risk.accepted ? "Accepted" : "Pending"}</Stat>
          <Stat label="Admission">Not available on this server</Stat>
          <Stat label="Dispatch">Not authorized here</Stat>
          <Stat label="Operational coverage">{diagnostics.coverage}</Stat>
          <Stat label="UTC window">{diagnostics.window ? `${time(diagnostics.window.start)} – ${time(diagnostics.window.end)}` : "Unavailable"}</Stat>
          <Stat label="Measured usage">{tokens(diagnostics.ledger?.observed)}</Stat>
          <Stat label="Pending exposure">{tokens(diagnostics.ledger?.pending)}</Stat>
          <Stat label="Estimates on pending attempts">{tokens(diagnostics.ledger?.estimated)}</Stat>
          <Stat label="Estimated capacity">{tokens(diagnostics.capacity)}</Stat>
        </dl>
        <p className="text-xs text-text-muted">Pending exposure already includes the outstanding estimates. Capacity is an estimate. Pilot renewal is manual.</p>
        <ul className="list-disc space-y-1 pl-5 text-sm text-text-muted">
          {diagnostics.blockers.map(reason => <li key={reason}>{message(reason)}</li>)}
        </ul>
        <details className="border-t border-border pt-3">
          <summary className="cursor-pointer text-sm font-semibold">Connection modalities</summary>
          <div className="mt-3"><ConnectionModes connections={data.connections} update={update} busy={busy} /></div>
        </details>
        <details className="border-t border-border pt-3">
          <summary className="cursor-pointer text-sm font-semibold">Guard policy and risk</summary>
          <div className="mt-3"><GuardConfiguration key={data.policy?.revision ?? "new"} data={data} update={update} busy={busy} /></div>
        </details>
      </>}
    </section>
  </Card>;
}
