const tokens = value => value === null || value === undefined ? "unknown" : String(value).replace(/\B(?=(\d{3})+$)/g, ",");
const usd = value => value === null || value === undefined ? "unknown" : "USD " + value;
const time = value => value === null ? "never" : new Date(value).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const words = value => String(value).replaceAll("_", " ");
const part = unknown => unknown ? ` (partial, ${unknown} unknown)` : "";
const partial = (value, unknown) => usd(value) + (value !== null ? part(unknown) : "");
const known = (value, unknown) => tokens(value) + (value !== null ? part(unknown) : "");
const sides = item => `${known(item.inputTokens, item.inputTokensUnknown)} in + ${known(item.outputTokens, item.outputTokensUnknown)} out`;
const observed = item => item.observation === "not_collected" ? "usage not collected" : item.observation === "no_rows" ? "no usage rows reported"
  : "reported incentivized " + known(item.observedIncentivizedTokens, item.observedIncentivizedUnknown);

/** Plain text for ./manage summary. Unknown values are always written as unknown. */
export function formatDailySummary(summary) {
  const lines = [`Daily summary ${summary.day} UTC (${summary.window.status === "closed" ? "closed day" : "day still open, preliminary"})`,
    `Read at ${time(summary.generatedAt)}`, "", "GATEWAY LEDGERS"];
  for (const ledger of summary.ledger) {
    const title = `  ${ledger.lane}`;
    if (ledger.state !== "read") { lines.push(`${title}: ${words(ledger.state)}`); continue; }
    if (!ledger.rows.length) lines.push(`${title}: no submissions`);
    for (const row of ledger.rows) {
      const owner = row.attribution === "unknown" ? " · organization not attributed" : row.organization ? " · " + row.organization : "";
      lines.push(`${title}${owner} · ${row.model ?? "unknown model"}`,
        `    submissions ${row.submissions}, settled ${row.settled}, unresolved ${row.pending.submissions}${row.pending.retained ? ` (${row.pending.retained} approved as retained exposure)` : ""}, released or rejected ${row.releasedOrRejected}`);
      if (row.measured.submissions) {
        lines.push(`    measured tokens: ${sides(row.measured)}${row.measured.submissions > row.settled ? ", including submissions not settled" : ""}`);
      }
      if (row.submissions > row.releasedOrRejected || row.reportedChargeUsd !== null) {
        lines.push(`    calculated cost: ${ledger.control === "quota_guard" ? "not calculated (token quota)" : partial(row.calculatedCostUsd, row.calculatedCostUnknown)}`,
          `    charge in the response: ${partial(row.reportedChargeUsd, row.reportedChargeUnknown)}`);
      }
      if (row.estimated.submissions) lines.push(`    estimated usage, not measured: ${sides(row.estimated)}`);
      if (row.pending.submissions) {
        lines.push(`    still reserved, not usage: ${ledger.control === "quota_guard" ? known(row.pending.estimatedTokens, row.pending.estimatedTokensUnknown) + " estimated tokens" : partial(row.pending.reservedUsd, row.pending.reservedUsdUnknown)}`);
      }
    }
    if (ledger.retainedBefore) lines.push(`    approved as retained exposure on earlier days, result unknown: ${ledger.retainedBefore}`);
    if (ledger.pendingBefore) lines.push(`    unresolved from earlier days: ${ledger.pendingBefore}`);
  }
  lines.push("", "REPORTED BY THE PROVIDER");
  if (!summary.provider.length) lines.push("  nothing collected");
  for (const item of summary.provider) {
    lines.push(`  ${item.provider} · ${item.organization ?? "unnamed organization"}${item.idle ? ": no evidence for this day" : ""}`);
    if (item.idle) continue;
    if (!item.usage) lines.push("    usage: unknown");
    else if (!item.usage.length) lines.push("    usage: no rows reported");
    for (const row of item.usage ?? []) {
      lines.push(`    ${words(row.resource)} · ${row.model ?? "unknown model"} · tier ${row.tier ?? "unknown"} · group ${row.group ?? "unclassified"}: ` +
        `${tokens(row.inputTokens)} in + ${tokens(row.outputTokens)} out, ${tokens(row.requests)} request(s)`);
    }
    if (!item.charges) lines.push("    charges: unknown");
    else if (!item.charges.length) lines.push("    charges: no rows reported");
    for (const row of item.charges ?? []) {
      lines.push(`    charge ${words(row.resource)} · ${row.model ?? row.lineItem ?? "unknown item"}: ${partial(row.chargeUsd, row.unknownLines)}` +
        `${row.explicitZero ? ", explicit zero" : ""} (${words(row.basis)}, quantity ${words(row.quantityCheck)})`);
    }
    if (item.charges?.length) lines.push(`    total reported charge: ${partial(item.totalChargeUsd, item.unknownChargeLines)}`);
    for (const view of item.evidence) lines.push(`    ${view.source} evidence: ${words(view.state)}, ${view.collectedAt === null ? "last collection" : "collected"} ${time(view.collectedAt ?? view.lastSuccessAt)}, provider completeness ${view.providerCompleteness}`);
  }
  lines.push("", "ALLOWANCES AND CREDITS (declared, not a provider balance)");
  if (!summary.allowances.length) lines.push("  none declared");
  for (const item of summary.allowances) {
    if (item.kind === "credit_grant") {
      lines.push(`  ${item.lane}: declared ${usd(item.declaredBalanceUsd)}, approved ${usd(item.approvedLimitUsd)}, used or reserved now ${usd(item.usedOrReservedUsd)}, ` +
        `expiry ${item.declaredExpiry ?? "unknown"}, provider balance unknown`);
    } else if (item.localCapTokens) lines.push(`  ${item.lane}${item.organization ? " · " + item.organization : ""}: local daily cap ${tokens(item.localCapTokens)} estimated tokens`);
    else lines.push(`  ${item.organization} · ${item.group} (${item.source}): nominal ${tokens(item.nominalTokens)} tokens, ${observed(item)}`);
  }
  lines.push("", "RECONCILIATION");
  for (const item of summary.comparisons) {
    lines.push(`  ${item.lane}${item.organization ? " · " + item.organization : ""}: ${words(item.status)}` + (item.difference && item.status !== "matched"
      ? ` (provider minus ledger: ${["requests", "inputTokens", "outputTokens"].map(key => `${item.difference[key] ?? "unknown"} ${key === "requests" ? "requests" : key === "inputTokens" ? "in" : "out"}`).join(", ")})` : ""));
  }
  if (!summary.comparisons.length) lines.push("  no ledger to compare");
  if (summary.notices.length) lines.push("", "ATTENTION", ...summary.notices.map(item => `  ${words(item.code)}${item.subject ? " · " + item.subject : ""}`));
  return lines.join("\n");
}
