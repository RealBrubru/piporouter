"use client";

import { useEffect, useState } from "react";
import { translate as t } from "@/i18n/runtime";
import Button from "@/shared/components/Button";
import Input from "@/shared/components/Input";
import Modal from "@/shared/components/Modal";
import { errorText, names, terms } from "./resourceText";

export async function sendOperation(body, path = "/api/budgets/resources") {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    .catch(() => null);
  const data = await response?.json().catch(() => null);
  if (!response?.ok) throw new Error(data?.code ?? "gateway_unavailable");
  return data;
}

/** Reviews one change exactly as the gateway described it. Nothing changes without the box and the password. */
export default function ChangeDialog({ title, change, rows, onClose, onApplied }) {
  const [plan, setPlan] = useState(null);
  const [accepted, setAccepted] = useState(false);
  const [password, setPassword] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(null);
  useEffect(() => {
    let current = true;
    sendOperation({ operation: "preview", change }).then(data => { if (current) setPlan(data); })
      .catch(failure => { if (current) setError(failure.message); });
    return () => { current = false; };
  }, [change]);

  async function apply(event) {
    event.preventDefault();
    setWorking(true);
    setError(null);
    try {
      await sendOperation({ operation: "apply", change, confirmation: plan.confirmation, accepted, password });
      onApplied();
    } catch (failure) {
      setError(failure.message);
      setPassword("");
      setWorking(false);
      // A stale review cannot be approved by typing the password again.
      if (failure.message !== "password_invalid") setPlan(null);
    }
  }
  const shown = plan && !plan.unchanged ? rows(plan).filter(([, before, after]) => before !== after) : [];
  return <Modal isOpen onClose={working ? () => {} : onClose} title={t(title)} size="lg" closeOnOverlay={false}>
    <form onSubmit={apply} className="space-y-4 text-sm">
      {!plan && !error && <p role="status">{t("Checking the current state…")}</p>}
      {plan?.unchanged && <p>{t("These values are already in force.")}</p>}
      {plan && !plan.unchanged && <>
        {shown.length > 0 && <dl className="space-y-2">{shown.map(([label, before, after]) => <div key={label} className="rounded-lg bg-surface-2 p-3">
          <dt className="text-text-muted">{t(label)}</dt>
          <dd className="mt-1 break-words font-medium tabular-nums">{before} → {after}</dd>
        </div>)}</dl>}
        <ul className="list-disc space-y-2 pl-5">
          {plan.terms.map(code => <li key={code}>{t(terms[code] ?? code)}</li>)}
          {plan.endsAutomaticApproval && <li className="font-medium">{t("Automatic selection will need your approval again.")}</li>}
          {plan.resource && <li>{t("Only this resource pauses:")} {t(names[plan.resource])}. {t("With a message in progress, it can take up to two minutes.")}</li>}
        </ul>
        <label className="flex items-start gap-2 font-medium">
          <input type="checkbox" className="mt-1" checked={accepted} onChange={event => setAccepted(event.target.checked)} disabled={working} />
          <span>{t("I reviewed and accept these terms.")}</span>
        </label>
        <Input id="change-password" type="password" label={t("Dashboard password")} autoComplete="current-password" value={password}
          onChange={event => setPassword(event.target.value)} disabled={working} />
      </>}
      {error && <p role="alert" className="text-red-600 dark:text-red-400">{t(errorText(error))}</p>}
      {working && <p role="status">{t("Applying. Keep this page open.")}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose} disabled={working}>{t(plan && !plan.unchanged ? "Cancel" : "Close")}</Button>
        {plan && !plan.unchanged && <Button type="submit" loading={working} disabled={!accepted || !password}>{t("Approve")}</Button>}
      </div>
    </form>
  </Modal>;
}
