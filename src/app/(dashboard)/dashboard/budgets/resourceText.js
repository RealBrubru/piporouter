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
  unresolved_submission: ["A message was sent and its result is unknown.", "It stays reserved and blocks this resource. This version cannot resolve it from here."],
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
  collector_unavailable: "The Collector could not be read. The saved summary was kept.", gateway_unavailable: "The gateway did not answer. Check the current state before trying again.",
};
/** Opening again cannot help here. */
export const cannotReopen = new Set(["unrecovered_owner_epoch", "unresolved_submission", "not_running", "changing", "stopped", "closed_until",
  "quota_exhausted", "shared_allowance_exhausted", "daily_submission_limit_reached", "daily_limit_reached", "monthly_limit_reached", "credit_grant_limit_reached"]);

export const errorText = code => errors[code] ?? "The operation failed. Check the current state before trying again.";

/** Setup of a resource that does not exist yet. Keys are typed only in the server terminal. */
export const setup = {
  openrouter: { needs: ["A dedicated OpenRouter key, created for this gateway."], command: "./manage provision" },
  openai: { needs: ["A dedicated service account key, with its original creation response.", "An Admin key of the organization, used once and not stored.",
    "The conventional PipoRouter databases listed in the settings file."], command: "./manage provision-openai" },
  "openai-credits": { needs: ["The personal organization already set up.", "A dedicated key of the second organization, with its original creation response.",
    "An Admin key of that organization, used once and not stored.", "The daily and monthly limits in USD and the end date that you approve."], command: "./manage provision-openai-credits DAILY_USD MONTHLY_USD YYYY-MM-DD" },
};

/** Nano-USD as an integer string, or null. Accepts a comma or a dot. */
export function usdToNano(text) {
  const match = /^(\d{1,9})(?:[.,](\d{1,9}))?$/.exec(String(text).trim());
  return match ? String(BigInt(match[1] + (match[2] ?? "").padEnd(9, "0"))) : null;
}
export function nanoToUsd(value) {
  const digits = String(value).padStart(10, "0");
  return (digits.slice(0, -9) + "." + digits.slice(-9)).replace(/\.?0+$/, "");
}
