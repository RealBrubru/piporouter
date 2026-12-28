import { precedingCopilotMonths } from "../copilot/billingClient.js";

const unknown = reason => ({ status: "unknown", reason });

export function readCopilotResourceEconomics(account, observation, at) {
  const scope = account.billingScope === "personal" ? "personal_billing_account" : account.billingScope;
  const kind = account.billingScope !== "personal" ? account.billingScope + "_license"
    : ["pro", "pro_plus", "max"].includes(account.plan) ? "personal_subscription" : "individual_plan";
  const declared = { source: "administrator_declaration", scope, revision: account.revision, declaredAt: account.declaredAt };
  const month = new Date(at).toISOString().slice(0, 7);
  const [year, number] = month.split("-").map(Number);
  const nextUtc = Date.UTC(year, number, 1);
  const fresh = item => item && item.observedAt <= at && at < item.validUntil;
  const balance = account.remainingCredits;
  const remaining = balance && balance.month === month && balance.validUntil > at && account.declaredAt <= at
    ? { status: balance.amount === "0" ? "exhausted" : "declared", ...declared, ...balance, unit: "ai-credits" }
    : unknown("remaining_allowance_unverified");
  const report = (value, period) => {
    if (!value || value.month !== period) return { state: "unknown", month: period };
    return { ...value, freshness: fresh(value) ? "current" : "expired",
      ...(observation.lastAttempt?.code !== "succeeded" && observation.lastAttempt && { collectionStatus: observation.lastAttempt.code }) };
  };
  const reports = observation?.reports;
  const credits = report(reports?.credits, month);
  const premiumRequests = report(reports?.premiumRequests, account.legacyMonth ?? month);
  const historical = Object.fromEntries(["credits", "premiumRequests"].map(key => [
    key, precedingCopilotMonths(month).map(period => report(reports?.history?.[key]?.find(item => item.month === period), period))
      .filter(item => item.state !== "unknown" && item.month !== (key === "premiumRequests" && premiumRequests.month)),
  ]));

  const identity = observation?.reports?.identity;
  const identityCurrent = fresh(identity) && identity.login === account.username &&
    !["authorization", "configuration"].includes(observation?.lastAttempt?.code);

  return {
    access: { status: "declared", kind, billingScope: account.billingScope, plan: account.plan,
      responsibility: unknown("subscription_ownership_not_verified"), ...declared },
    accountIdentity: identityCurrent ? { status: "verified", ...identity }
      : unknown("current_provider_account_identity_unavailable"),
    consumption: {
      quota: { status: account.baseCredits !== null || account.flexCredits !== null ? "declared" : "unknown",
        ...declared, unit: "ai-credits", baseCredits: account.baseCredits, flexCredits: account.flexCredits,
        renewal: account.billingScope === "personal" ? { status: "documented", timeZone: "UTC", at: nextUtc, month } : null,
        remaining, verifiedRemaining: null },
      incentives: unknown("credit_discount_attribution_unverified"),
      promotionalCredits: unknown("promotional_balance_unavailable"),
      purchasedCredits: unknown("purchased_balance_unavailable"),
      billable: { status: observation?.reports ? "provider_usage_report" : "unknown",
        credits, premiumRequests, historical, scope },
    },
    exposure: account.additionalSpend === true && account.billingScope === "personal"
      ? { status: "possible", ...declared }
      : unknown("additional_charge_exclusion_unproven"),
    valuation: {
      subscription: account.subscriptionUsd === null ? unknown("subscription_price_unverified")
        : { status: "declared", ...declared, currency: "USD", unit: "monthly", amount: account.subscriptionUsd },
      reference: unknown("no_approved_model_tariff"),
      estimate: unknown("no_applicable_request_estimate"),
      calculated: unknown("no_attributable_local_usage"),
      reported: unknown("final_invoice_unavailable"),
    },
    dispatch: "not_authorized",
  };
}
