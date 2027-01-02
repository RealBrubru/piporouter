// Plain words for the gateway's codes. Every text is a key of the translation files.
export const names = {
  openrouter: "OpenRouter", openai: "OpenAI, personal organization", "openai-credits": "OpenAI, second organization (API credits)",
};

/** code: [what happened, what to do, terminal command]. */
const reasons = {
  provisioning_required: ["Not set up yet.", "Follow the setup steps below."],
  not_running: ["The gateway is not running.", "Start it on the server.", "./manage start"],
  stopped: ["The gateway is stopping.", "Start it again on the server.", "./manage start"],
  not_started: ["The gateway did not open this resource yet.", "Wait a minute and refresh."],
  starting: ["Opening.", "Wait a few seconds and refresh."],
  changing: ["An approved change is being applied.", "Wait. A message in progress finishes first."],
  unresolved_submission: ["A message was sent and its result is unknown.", "It stays reserved and blocks this resource until you decide."],
  daily_submission_limit_reached: ["Today's submission limit was reached.", "Wait for the renewal or approve a higher limit."],
  openrouter_rate_limited: ["OpenRouter limited our queries.", "It opens again on its own."],
  openrouter_evidence_expired: ["The price evidence expired.", "The gateway renews it on its own. If it stays like this, use Try again."],
  unrecovered_owner_epoch: ["The gateway stopped abruptly before.", "Recover the ledger on the server, then start the gateway."],
  settings_do_not_match_provisioning: ["The settings file differs from the approved policy.", "Review the limits here and approve them again."],
  route_not_approved: ["The approved route changed.", "Do not approve it again without reviewing the price evidence."],
  startup_failed: ["The resource could not be opened.", "Use Try again. If it fails, check the gateway log on the server."],
  quota_exhausted: ["The local cap has no room for a new message.", "Wait for the renewal or approve a new cap."],
  shared_allowance_exhausted: ["The organization's allowance has no room for a new message.", "Usage by other keys counts here. Wait for the renewal."],
  shared_usage_unavailable: ["There is no recent usage report for today.", "The Collector must report again. This is normal in the first minutes of a UTC day."],
  prior_usage_expired: ["There is no recent usage report for today.", "The Collector must report again. This is normal in the first minutes of a UTC day."],
  admission_evidence_missing: ["There is no recent usage report for today.", "The Collector must report again. This is normal in the first minutes of a UTC day."],
  closed_until: ["Closed until the next window.", "It opens on its own at the time shown."],
  conventional_inventory_unavailable: ["The list of conventional credentials could not be read.", "Check that every declared PipoRouter database and container is running."],
  conventional_credential_conflict: ["This key is also registered in a conventional PipoRouter.", "Remove it there. A protected key cannot be shared."],
  credential_expired: ["The credential expired.", "Issue a new dedicated key at the provider."],
  credential_evidence_missing: ["The credential evidence is missing.", "Keep it closed and check the provisioning on the server."],
  guard_policy_unavailable: ["The policy has no valid approval.", "Review the limits here and approve them again."],
  daily_limit_reached: ["The daily USD limit was reached.", "Wait for the renewal."],
  monthly_limit_reached: ["The monthly USD limit was reached.", "Wait for next month."],
  credit_grant_limit_reached: ["The approved credit limit was reached.", "Check the balance at the provider before approving another grant."],
  status_unavailable: ["The state could not be read.", "Refresh. If it stays like this, check the gateway log on the server."],
};
export function reasonText(code, resource) {
  if (code === "unrecovered_owner_epoch") {
    return [...reasons[code], `./manage stop && ./manage recover${resource === "openrouter" ? "" : " " + resource} && ./manage start`];
  }
  return Object.hasOwn(reasons, code) ? reasons[code] : [String(code).replaceAll("_", " "), "Check the gateway log on the server."];
}

export const terms = {
  automatic_openrouter: "OpenRouter: your text goes to OpenRouter and the model's host. Exact zero price, up to the daily submission limit.",
  automatic_openai: "OpenAI: your text goes to OpenAI, which can use it under the data sharing program. OpenAI can still charge.",
  automatic_openai_credits: "Second organization: your text goes to OpenAI and spends that organization's API credits, within the approved USD limits.",
  automatic_conversation: "Each conversation stays with the resource chosen for its first message. A message is never resent to another one.",
  automatic_off: "Automatic selection stops, including conversations already started with it. Manual selection does not change.",
  openai_separate: "The local cap counts only this gateway. Usage by other keys counts against the declared allowance, so the gateway may send while other keys have already used more than the local cap.",
  openai_combined: "One cap for this gateway and other keys. After a restart or a change during the day, usage by other keys starts to count and can close this resource.",
  cap_increase: "A higher cap lets this gateway send more each day.",
  openai_can_charge: "The allowance is the value you declared, not a balance confirmed by OpenAI. Reports arrive late, so OpenAI can still charge.",
  openrouter_zero_price: "The exact route and its zero price do not change. A price above zero still blocks every message.",
  ledger_kept: "The ledger, pending reservations and earlier policies are kept.",
  retain_exposure: "The full reservation stays as estimated exposure, for its own UTC day and the next one, because OpenAI may have finished later. Limits by month and by approval count it too. It is not measured usage or a confirmed charge.",
  retain_tier_unknown: "The price tier of the answer is unknown. The reservation assumes the standard tier that was requested.",
  retain_openai: "The real usage is unknown. It can be part of the daily allowance, and OpenAI can still charge.",
  retain_credits: "The real charge is unknown. OpenAI may have used credits of the second organization.",
  retain_not_resent: "The message is not sent again. The limits do not change, and the resource opens only if they still have room.",
  reopen: "The resource closes, finishes the message in progress and opens again with the same checks as a restart. No limit changes.",
};

export const errors = {
  authentication_required: "Sign in with an administrative session.", local_admin_required: "Sign in with an administrative session.",
  password_invalid: "Incorrect password.", too_many_attempts: "Too many incorrect passwords. Wait and try again.",
  state_changed: "Something changed after your review. Review it again.", settings_busy: "Something changed after your review. Review it again.",
  change_in_progress: "Another operation is in progress. Wait and try again.", lane_busy: "Another operation is in progress. Wait and try again.",
  invalid_change: "Check the values.", local_cap_above_allowance: "The local cap cannot exceed the declared allowance.",
  resource_not_provisioned: "This resource is not set up yet.", restart_required: "Restart the gateway on the server before this change.",
  route_not_approved: "The approved route changed. Nothing was modified.", policy_unsupported: "This policy cannot be changed here.",
  submission_in_progress: "A submission is still open. Wait two minutes and try again.", recovery_required: "The gateway stopped abruptly before. Recover the ledger on the server first.",
  exposure_period_unclear: "The recorded times do not fit the UTC day of the submission. The resource stays blocked.",
  service_tier_incompatible: "OpenAI answered with another price tier, so the reservation does not limit the cost. The resource stays blocked.",
  exposure_unbounded: "What is known about the submission does not fit its reservation. The resource stays blocked, because its exposure has no safe limit.",
  collector_unavailable: "The Collector could not be read. The saved summary was kept.", gateway_unavailable: "The gateway did not answer. Check the current state before trying again.",
};
/** Opening again cannot help here. */
export const cannotReopen = new Set(["unrecovered_owner_epoch", "unresolved_submission", "not_running", "changing", "stopped", "closed_until",
  "quota_exhausted", "shared_allowance_exhausted", "daily_submission_limit_reached", "daily_limit_reached", "monthly_limit_reached", "credit_grant_limit_reached"]);

export const errorText = code => errors[code] ?? "The operation failed. Check the current state before trying again.";

/** Setup of a resource that does not exist yet. Keys are typed only in the server terminal. */
export const setup = {
  openrouter: { about: "Free model with an exact price of zero.", needs: ["A dedicated OpenRouter key, created for this gateway."] },
  openai: { about: "Uses the complimentary daily tokens of your organization, up to a local cap.",
    needs: ["An Admin key of the organization. It is used once and not stored."] },
  "openai-credits": { about: "Spends the API credits of a second organization, up to the limits you choose here.",
    needs: ["The personal organization already set up.", "An Admin key of the second organization. It is used once and not stored."], limits: true },
};
const DAY = 86_400_000;
/** The one command that sets a resource up, or null while a value is missing or outside the rules of the server. */
export function setupCommand(resource, { daily, monthly, until } = {}, now = Date.now()) {
  if (!setup[resource].limits) return "./manage setup " + resource;
  const limits = [daily, monthly].map(usdToNano), end = /^\d{4}-\d{2}-\d{2}$/.test(until ?? "") ? Date.parse(until) : NaN;
  if (limits.some(value => value === null || BigInt(value) < 1n) || BigInt(limits[0]) > BigInt(limits[1]) || !(end > now && end <= now + 31 * DAY)) return null;
  return ["./manage setup", resource, ...limits.map(nanoToUsd), until].join(" ");
}

/** What is known about a submission without a conclusive result. */
export const outcomes = { no_answer: "No answer arrived", answered_without_usage: "Answered, without complete usage", provider_error: "The provider answered with an error" };

/** Nano-USD as an integer string, or null. Accepts a comma or a dot. */
export function usdToNano(text) {
  const match = /^(\d{1,9})(?:[.,](\d{1,9}))?$/.exec(String(text).trim());
  return match ? String(BigInt(match[1] + (match[2] ?? "").padEnd(9, "0"))) : null;
}
export function nanoToUsd(value) {
  const digits = String(value).padStart(10, "0");
  return (digits.slice(0, -9) + "." + digits.slice(-9)).replace(/\.?0+$/, "");
}
