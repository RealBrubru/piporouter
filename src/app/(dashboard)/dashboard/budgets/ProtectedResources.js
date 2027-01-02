"use client";

import { useState } from "react";
import { translate as t } from "@/i18n/runtime";
import { formatUsd } from "@/lib/budget/formatUsd.js";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";
import Modal from "@/shared/components/Modal";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import ChangeDialog from "./ChangeDialog";
import { cannotReopen, errorText, names, nanoToUsd, outcomes, reasonText, setup, setupCommand, usdToNano } from "./resourceText";

const Command = ({ children }) => <code data-i18n-skip="" className="mt-1 block overflow-x-auto rounded-lg bg-surface-3 px-3 py-2 text-xs">{children}</code>;

/** One limit. The value and the bar are the same numbers the gateway uses to refuse. */
function Meter({ label, note, used, limit, format }) {
  const known = used != null && limit != null;
  const share = known && BigInt(limit) > 0n ? Math.min(100, Number(BigInt(used) * 100n / BigInt(limit))) : 0;
  return <div className="min-w-0">
    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
      <span className="text-sm font-medium">{t(label)}</span>
      <span className="text-sm tabular-nums">{known ? `${format(used)} / ${format(limit)}` : t("Unknown")}</span>
    </div>
    {known && <div role="progressbar" aria-label={t(label)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={share}
      className="mt-1 h-2 overflow-hidden rounded-full bg-surface-3">
      <div className={"h-full rounded-full " + (share >= 100 ? "bg-red-500" : share >= 80 ? "bg-yellow-500" : "bg-brand-500")} style={{ width: share + "%" }} />
    </div>}
    {note && <p className="mt-1 text-xs text-text-muted">{note}</p>}
  </div>;
}

/** Collects what is not secret and gives one command. The keys are typed only where that command runs. */
function Setup({ resource, storesDeclared, locale }) {
  const { about, needs, limits } = setup[resource];
  const [values, setValues] = useState({ daily: "", monthly: "", until: "" });
  const { copied, copy } = useCopyToClipboard();
  const command = setupCommand(resource, values), started = Object.values(values).every(Boolean);
  const usd = value => formatUsd(usdToNano(value), locale, { nano: true });
  const field = (name, label, props) => <Input key={name} id={"setup-" + name} label={t(label)} value={values[name]} inputMode="decimal" {...props}
    onChange={event => setValues({ ...values, [name]: event.target.value })} />;
  return <details className="rounded-lg bg-surface-2 p-3 text-sm">
    <summary className="cursor-pointer font-medium">{t("Set up")}</summary>
    <p className="mt-3">{t(about)}</p>
    <ol className="mt-3 list-decimal space-y-3 pl-5">
      <li>{t("Have ready:")}
        <ul className="mt-1 list-disc pl-5">{needs.map(text => <li key={text}>{t(text)}</li>)}</ul>
        {resource !== "openrouter" && !storesDeclared && <p className="mt-1">{t("The setup looks for the other PipoRouter installations of this server, including Docker, and asks you to confirm them.")}</p>}
      </li>
      {limits && <li>{t("Choose your limits:")}
        <div className="mt-2 grid gap-3 sm:grid-cols-3">
          {field("daily", "Daily budget (USD)")}
          {field("monthly", "Monthly budget (USD)")}
          {field("until", "Ends on (UTC)", { type: "date", inputMode: undefined })}
        </div>
        <p className="mt-2 text-text-muted">{t("It stops when that day starts, at most 31 days ahead, and does not renew. The balance and the charge at OpenAI stay unknown, and OpenAI can charge after the credits run out.")}</p>
        {started && !command && <p role="alert" className="mt-1 text-red-600 dark:text-red-400">{t("Check the values.")} {t("The daily budget cannot be above the monthly one, and the date must be in the next 31 days.")}</p>}
      </li>}
      <li>{t("In the gateway folder on the server, run:")}
        {command ? <><Command>{command}</Command>
          <Button type="button" size="sm" variant="secondary" className="mt-2" onClick={() => copy(command)}>{t(copied ? "Copied" : "Copy")}</Button></>
          : <p className="mt-1 text-text-muted">{t("The command appears here when the limits are filled in.")}</p>}
        {resource === "openrouter" ? <p className="mt-2">{t("It asks for the key and your approval.")}</p>
          : <p className="mt-2">{t("It asks for the Admin key, finds the organization and the project, and uses the key already created on this server or creates a dedicated one. Nothing is created or stored before your approval.")}</p>}
        {limits && command && <p className="mt-1">{t("You will be asked to approve:")} {usd(values.daily)} {t("a day")}, {usd(values.monthly)} {t("a month")}.</p>}
      </li>
      <li>{t("Come back here and refresh. The other resources pause only for the last step.")}</li>
    </ol>
    <p className="mt-3 text-text-muted">{t("Keys are never typed, shown or stored in this Dashboard.")}</p>
  </details>;
}

function LimitsForm({ item, onReview, onClose }) {
  const token = item.resource === "openai";
  const [values, setValues] = useState(token ? { usage: item.policy.usage, localCap: item.policy.localCap } : {
    daily: nanoToUsd(item.limits.dailyNanoUsd), monthly: nanoToUsd(item.limits.monthlyNanoUsd),
    submissions: String(item.limits.dailySubmissionLimit ?? ""), output: String(item.limits.maxCompletionTokens) });
  const [invalid, setInvalid] = useState(false);
  const field = (name, label, hint) => <Input key={name} id={"limit-" + name} label={t(label)} hint={hint && t(hint)} inputMode="decimal" value={values[name]}
    onChange={event => setValues({ ...values, [name]: event.target.value })} />;
  function review(event) {
    event.preventDefault();
    let change;
    if (token) {
      const localCap = values.localCap.replace(/[\s.,]/g, "");
      change = /^[1-9]\d{0,15}$/.test(localCap) ? { type: "openai_policy", usage: values.usage, localCap } : null;
    } else {
      const dailyNanoUsd = usdToNano(values.daily), monthlyNanoUsd = usdToNano(values.monthly);
      change = dailyNanoUsd && monthlyNanoUsd && [values.submissions, values.output].every(value => /^[1-9]\d{0,5}$/.test(value.trim()))
        ? { type: "openrouter_limits", dailyNanoUsd, monthlyNanoUsd, maxCompletionTokens: Number(values.output), dailySubmissionLimit: Number(values.submissions) } : null;
    }
    if (change) onReview(change); else setInvalid(true);
  }
  return <Modal isOpen onClose={onClose} title={t("Change limits")} size="lg" closeOnOverlay={false}>
    <form onSubmit={review} className="space-y-4 text-sm">
      {token ? <>
        {field("localCap", "Local daily cap, in tokens", "The safety margin applies on top of this value.")}
        <fieldset className="space-y-3">
          <legend className="mb-2 font-medium">{t("Usage by other keys of the organization")}</legend>
          {[["separate", "Counts against the shared allowance"], ["combined", "Counts against the local cap"]].map(([value, label]) =>
            <label key={value} className="flex items-start gap-2">
              <input type="radio" name="usage" className="mt-1" checked={values.usage === value} onChange={() => setValues({ ...values, usage: value })} />
              <span>{t(label)}</span>
            </label>)}
        </fieldset>
      </> : <>
        {field("submissions", "Submissions a day", "From 1 to 100000.")}
        {field("output", "Output tokens in each answer", "From 1 to 1024, or 4096 with agent access.")}
        {field("daily", "Daily budget (USD)")}
        {field("monthly", "Monthly budget (USD)")}
      </>}
      {invalid && <p role="alert" className="text-red-600 dark:text-red-400">{t("Check the values.")}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>{t("Cancel")}</Button>
        <Button type="submit">{t("Review change")}</Button>
      </div>
    </form>
  </Modal>;
}

function Resource({ item, locale, at, storesDeclared, onEdit, onReopen, onResolve }) {
  const number = value => new Intl.NumberFormat(locale).format(BigInt(value));
  const usd = value => formatUsd(value, locale) ?? t("Unknown"), nano = value => formatUsd(value, locale, { nano: true }) ?? t("Unknown");
  const date = value => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short", timeZone: "UTC" }).format(value) + " UTC";
  const age = value => value == null ? t("Unknown") : value > at ? `${t("valid until")} ${date(value)}` : `${Math.floor((at - value) / 60_000)} ${t("min ago")}`;
  const [what, next, command] = item.reason ? reasonText(item.reason.code, item.resource) : [];
  const margin = item.allowance && new Intl.NumberFormat(locale, { style: "percent" }).format(item.allowance.safetyMargin);
  const separate = item.policy?.usage === "separate";
  const facts = [["Renews", date(item.renewsAt)], ["Pending submissions", item.pending == null ? t("Unknown") : String(item.pending)]];
  if (item.retained) facts.push(["Kept as estimated exposure", String(item.retained)]);
  if (item.resource === "openrouter") facts.push(["Price evidence", item.evidenceValidUntil != null && item.evidenceValidUntil <= at ? t("Expired") : age(item.evidenceValidUntil)],
    ["Output tokens in each answer", item.limits ? number(item.limits.maxCompletionTokens) : t("Unknown")]);
  if (item.resource === "openai") facts.push(["Usage report", item.usageReportedAt == null ? t(separate ? "Unknown" : "Not used in this window") : age(item.usageReportedAt)],
    ["Measured today by this gateway", item.today ? `${number(item.today.measuredTokens)} tokens` : t("Unknown")]);
  if (item.resource === "openai-credits") facts.push(["Declared balance", item.grant ? usd(item.grant.declaredBalanceUsd) : t("Unknown")],
    ["Approved until", item.grant ? date(Date.parse(item.grant.approvedUntil)) : t("Unknown")], ["Calculated this month", item.calculatedUsd ? usd(item.calculatedUsd.month) : t("Unknown")]);
  return <article aria-label={t(names[item.resource])} className="flex min-w-0 flex-col gap-4 rounded-[14px] border border-border-subtle bg-surface p-5 shadow-[var(--shadow-soft)]">
    <header className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        <h3 className="font-semibold">{t(names[item.resource])}</h3>
        <p data-i18n-skip="" className="break-all text-xs text-text-muted">{item.model}</p>
      </div>
      <Badge dot variant={item.available ? "success" : item.provisioned ? "warning" : "default"}>
        {t(item.available ? "Available" : item.provisioned ? "Blocked" : "Not set up")}</Badge>
    </header>
    {item.reason && <div role="status" className="rounded-lg bg-surface-2 p-3 text-sm">
      <p className="font-medium">{t(what)}{item.reason.until && <> {date(item.reason.until)}</>}</p>
      <p className="mt-1 text-text-muted">{t(next)}</p>
      {command && <Command>{command}</Command>}
    </div>}
    {!item.provisioned ? <Setup resource={item.resource} storesDeclared={storesDeclared} locale={locale} /> : <>
      {item.resource === "openrouter" && <>
        <Meter label="Submissions today" used={item.submissions.used} limit={item.submissions.limit} format={number} />
        <Meter label="Daily budget" used={item.used.daily} limit={item.limits?.dailyNanoUsd} format={nano} note={t("The approved price is zero. This is a second barrier.")} />
        <Meter label="Monthly budget" used={item.used.monthly} limit={item.limits?.monthlyNanoUsd} format={nano} />
      </>}
      {item.resource === "openai" && <>
        <Meter label={separate ? "Local cap, only this gateway" : "Local cap, this gateway and other keys"} used={item.local?.used} limit={item.local?.limit} format={number}
          note={item.policy && `${t("Cap")} ${number(item.policy.localCap)} · ${t("safety margin")} ${margin}`} />
        {separate ? <Meter label="Shared allowance, whole organization" used={item.organization?.used} limit={item.organization?.limit} format={number}
          note={item.allowance && `${t("Declared")} ${number(item.allowance.nominal)} · ${t("safety margin")} ${margin}`} />
          : <p className="text-xs text-text-muted">{t("The shared allowance is not checked under the current rule.")}</p>}
        <p className="text-xs text-text-muted">{t("Estimates over declared limits. They are not a balance from OpenAI, which can still charge.")}</p>
      </>}
      {item.resource === "openai-credits" && <>
        <Meter label="Approved credit limit" used={item.grant && usdToNano(item.grant.usedOrReservedUsd)} limit={item.grant && usdToNano(item.grant.limitUsd)} format={nano} />
        <p className="text-xs text-text-muted">{t("Calculated values. The balance and the charge at the provider are unknown.")}</p>
      </>}
      <dl className="grid grid-cols-2 gap-3 text-sm">{facts.map(([label, value]) => <div key={label} className="min-w-0">
        <dt className="text-xs text-text-muted">{t(label)}</dt><dd className="break-words font-medium tabular-nums">{value}</dd></div>)}</dl>
      <div className="mt-auto flex flex-wrap gap-2">
        {(item.policy || item.limits) && <Button size="sm" variant="secondary" onClick={onEdit}>{t("Change limits")}</Button>}
        {item.pending > 0 && item.resource !== "openrouter" && <Button size="sm" onClick={onResolve}>{t("Review unknown result")}</Button>}
        {item.reason && !cannotReopen.has(item.reason.code) && <Button size="sm" variant="secondary" onClick={onReopen}>{t("Try again")}</Button>}
      </div>
    </>}
  </article>;
}

function AutomaticOrder({ data, onReview }) {
  const { automatic, resources } = data;
  const [order, setOrder] = useState(automatic.configured);
  const listed = [...order, ...resources.map(item => item.resource).filter(name => !order.includes(name))];
  const move = (index, step) => {
    const next = [...order];
    [next[index], next[index + step]] = [next[index + step], next[index]];
    setOrder(next);
  };
  const same = automatic.state === "approved" && automatic.order.length === automatic.configured.length && JSON.stringify(order) === JSON.stringify(automatic.configured);
  return <Card title={t("Automatic selection")} icon="route" action={<Badge dot variant={automatic.state === "approved" ? "success" : automatic.state === "off" ? "default" : "warning"}>
    {t(automatic.state === "approved" ? "Approved" : automatic.state === "off" ? "Off" : "Needs approval")}</Badge>}>
    <p className="text-sm text-text-muted">{t("In ./chat --auto, a new conversation goes to the first resource of this list that can take it, and stays there.")}</p>
    {automatic.state === "approved" && <p className="mt-2 text-sm font-medium">{t("Next conversation:")} {automatic.next ? t(names[automatic.next]) : t("no resource available now")}</p>}
    <ol className="mt-4 space-y-2">{listed.map((name, index) => {
      const item = resources.find(row => row.resource === name), chosen = order.includes(name);
      if (!item) return null;
      return <li key={name} className="flex flex-wrap items-center gap-3 rounded-lg bg-surface-2 p-3 text-sm">
        <label className="flex min-w-0 flex-1 items-center gap-2">
          <input type="checkbox" checked={chosen} disabled={!item.provisioned && !chosen}
            onChange={() => setOrder(chosen ? order.filter(other => other !== name) : [...order, name])} />
          <span className="font-medium">{chosen && `${index + 1}. `}{t(names[name])}</span>
          {!item.provisioned && <span className="text-text-muted">{t("Not set up")}</span>}
        </label>
        {chosen && order.length > 1 && <span className="flex gap-1">
          <Button size="sm" variant="ghost" icon="arrow_upward" aria-label={`${t("Move up")}: ${t(names[name])}`} disabled={index === 0} onClick={() => move(index, -1)} />
          <Button size="sm" variant="ghost" icon="arrow_downward" aria-label={`${t("Move down")}: ${t(names[name])}`} disabled={index === order.length - 1} onClick={() => move(index, 1)} />
        </span>}
      </li>;
    })}</ol>
    <div className="mt-4 flex flex-wrap gap-2">
      <Button disabled={!order.length || same} onClick={() => onReview({ type: "automatic", order })}>{t("Review and approve")}</Button>
      {automatic.state !== "off" && <Button variant="secondary" onClick={() => onReview({ type: "automatic", order: [] })}>{t("Turn off")}</Button>}
    </div>
  </Card>;
}

/** Every protected resource, with the changes the owner can approve. `state` is { data } or { error } from the gateway. */
export default function ProtectedResources({ state: { data, error }, locale, onChanged }) {
  const [editing, setEditing] = useState(null);
  const [review, setReview] = useState(null);
  const number = value => new Intl.NumberFormat(locale).format(BigInt(value)), nano = value => formatUsd(value, locale, { nano: true });
  const retained = ({ current, proposed: { unit, retained: total, after } }) => {
    const amount = value => unit === "tokens" ? `${number(value)} tokens` : nano(value);
    const date = value => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short", timeZone: "UTC" }).format(value) + " UTC";
    return [...current.submissions.map(item => [`${date(item.dispatchAt)} · ${t(outcomes[item.outcome])}${item.httpStatus === null ? "" : ` (HTTP ${item.httpStatus})`}`,
      t("Blocks the resource"), `${t("Reserved")}: ${amount(item.reserved)}`]),
    ["Kept as estimated exposure", amount("0"), amount(total)],
    ["Resource", t("Blocked"), after.reason ? `${t("Blocked")}. ${t(reasonText(after.reason, review.resource)[0])}${after.until ? ` ${date(after.until)}` : ""}` : t("Can open by the current limits")]];
  };
  const rows = ({ current, proposed }) => review.type === "openai_policy" ? [
    ["Local daily cap, in tokens", number(current.localCap), number(proposed.localCap)], ["Usable after the margin", number(current.usableCap), number(proposed.usableCap)],
    ["Usage by other keys of the organization", ...[current, proposed].map(item => t(item.usage === "separate" ? "Counts against the shared allowance" : "Counts against the local cap"))],
  ] : review.type === "openrouter_limits" ? [["Submissions a day", String(current.dailySubmissionLimit ?? "–"), String(proposed.dailySubmissionLimit)],
    ["Output tokens in each answer", String(current.maxCompletionTokens), String(proposed.maxCompletionTokens)],
    ["Daily budget (USD)", nano(current.dailyNanoUsd), nano(proposed.dailyNanoUsd)], ["Monthly budget (USD)", nano(current.monthlyNanoUsd), nano(proposed.monthlyNanoUsd)],
  ] : review.type === "retain_unresolved" ? retained({ current, proposed }) : review.type === "automatic" ? [["Order", ...[current, proposed].map(item => item.order.map(name => t(names[name] ?? name)).join(", ") || t("Off"))]] : [];
  if (!data) return <Card title={t("Protected resources")} icon="hub">
    {!error ? <p role="status">{t("Loading…")}</p> : error === "control_not_configured"
      ? <><p>{t("This Dashboard is read-only. Connect it to the gateway's private socket to see every resource and approve changes here.")}</p><Command>./manage dashboard on</Command></>
      : error === "gateway_unavailable" ? <><p role="alert">{t("The gateway did not answer. Check that it is running on the server.")}</p><Command>./manage start && ./manage status</Command></>
        : <p role="alert">{t(errorText(error))}</p>}
  </Card>;
  return <>
    <div className={"grid min-w-0 gap-5 " + (data.resources.length > 1 ? "lg:grid-cols-2" : "")}>{data.resources.map(item => <Resource key={item.resource} item={item} locale={locale} at={data.at}
      storesDeclared={data.conventionalStoresDeclared} onEdit={() => setEditing(item)} onReopen={() => setReview({ type: "reopen", resource: item.resource })}
      onResolve={() => setReview({ type: "retain_unresolved", resource: item.resource })} />)}</div>
    <AutomaticOrder key={JSON.stringify([data.automatic.state, data.automatic.configured])} data={data} onReview={setReview} />
    {editing && <LimitsForm item={editing} onClose={() => setEditing(null)} onReview={change => { setEditing(null); setReview(change); }} />}
    {review && <ChangeDialog title={review.type === "reopen" ? "Try again" : review.type === "retain_unresolved" ? "Review unknown result" : "Review change"} change={review} rows={rows} onClose={() => { setReview(null); onChanged(); }}
      onApplied={() => { setReview(null); onChanged(); }} />}
  </>;
}
