const unknown = reason => ({ status: "unknown", reason });
const fresh = (value, at) => value && value.observedAt <= at && at < value.validUntil;
const sum = (rows, read) => rows.reduce((total, row) => total + BigInt(read(row)), 0n).toString();

function readReport(report, at) {
  if (!report) return unknown("provider_report_unavailable");
  return { ...report, freshness: fresh(report, at) ? "current" : "expired" };
}

function readDeclaredBalance(credit, proof, at) {
  if (credit == null) return unknown("balance_unverified");
  const cutoff = Math.min(credit.validUntil, credit.expiresAt ?? Infinity, credit.renewsAt ?? Infinity);
  const available = proof.declaredAt <= at && at < cutoff;
  return { ...proof, ...credit, currency: "USD", status: !available ? "expired" : credit.remainingNanoUsd === null
    ? "unknown" : credit.remainingNanoUsd === "0" ? "declared_exhausted" : "declared", verifiedRemaining: null };
}

export function readAnthropicResourceEconomics(resource, snapshot, at) {
  const subscription = resource.kind === "subscription";
  const scope = subscription ? resource.subscriptionScope : "console_organization";
  const proof = { source: "administrator_declaration", declaredAt: resource.declaredAt, revision: resource.revision, scope };
  const { terms } = resource;
  const usableIdentity = fresh(snapshot?.identity, at) &&
    !["authorization", "configuration"].includes(snapshot.lastAttempt?.code);
  const provider = snapshot ? {
    usage: readReport(snapshot.usage, at),
    cost: readReport(snapshot.cost, at),
    limits: snapshot.limits?.map(limit => ({ ...limit, freshness: fresh(limit, at) ? "current" : "expired" })) ?? [],
    catalog: readReport(snapshot.catalog, at),
  } : null;
  const cost = provider?.cost;
  const providerCost = cost?.state === "observed" ? {
    status: "provider_reported_pre_credit", currency: "USD", unit: "nano-USD",
    amount: sum(cost.rows, row => row.amountNanoUsd), listAmount: sum(cost.rows, row => row.listNanoUsd),
    discount: sum(cost.rows, row => row.discountNanoUsd), window: cost.window, source: cost.source,
    observedAt: cost.observedAt, validUntil: cost.validUntil, freshness: cost.freshness,
  } : unknown("provider_cost_unavailable");
  const possible = terms.autoReload === true || (subscription ? terms.extraUsage === true : terms.billingMode === "invoiced");
  const readCredits = credits => Object.fromEntries(["included", "purchased", "promotional", "other"]
    .map(kind => [kind, readDeclaredBalance(credits?.[kind], proof, at)]));
  return {
    access: { status: "declared", ...proof, kind: resource.kind,
      autoReload: terms.autoReload ?? null,
      ...(subscription ? { plan: terms.plan ?? null, linkedOrganizationId: terms.linkedOrganizationId ?? null }
        : { billingMode: terms.billingMode ?? null }) },
    identity: usableIdentity ? { status: "verified_organization", ...snapshot.identity }
      : unknown("current_provider_identity_unavailable"),
    consumption: subscription ? {
      quota: terms.windows ? { status: "declared", ...proof, windows: terms.windows.map(window => ({
        ...window, freshness: proof.declaredAt <= at && window.renewsAt > at && window.validUntil > at ? "current" : "expired",
        verifiedRemaining: null,
      })) } : unknown("subscription_window_unverified"),
      usageCredits: readCredits(terms.usageCredits),
      verifiedRemaining: null,
    } : {
      credits: readCredits(terms.credits),
      verifiedRemaining: null,
    },
    exposure: possible ? { ...proof, status: "possible" } : unknown("additional_charge_exclusion_unproven"),
    valuation: { estimate: unknown("no_approved_operational_tariff"), calculated: unknown("no_attributable_local_usage"),
      providerCost, reported: unknown("final_charge_unavailable") },
    provider,
    dispatch: "not_authorized",
  };
}
