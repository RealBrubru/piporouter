// Shows, and with --approve keeps, the reservation of submissions without a conclusive result.
// Usage: hermes-dogfood-resolve.mjs openai|openai-credits running|stopped [--approve]
// With the gateway running, its private socket applies the change and only that resource pauses.
import { request } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { applyChange, describeChange } from "./hermes-dogfood-changes.mjs";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const state = process.env.DOGFOOD_STATE ?? "/state";
const REASONS = {
  resource_not_provisioned: "This resource is not provisioned.",
  submission_in_progress: "A submission is still open. If the gateway is running, wait two minutes. If it stopped abruptly, run ./manage recover first.",
  recovery_required: "The gateway stopped abruptly before. Run ./manage stop, ./manage recover for this resource and ./manage start first.",
  exposure_period_unclear: "The recorded times do not fit the UTC day of the submission. The resource stays blocked.",
  service_tier_incompatible: "OpenAI answered with another price tier, so the reservation does not limit the cost. The resource stays blocked.",
  exposure_unbounded: "What is known about the submission does not fit its reservation, so the exposure has no safe limit. The resource stays blocked.",
  state_changed: "The ledger changed at the same time. Repeat the command.",
  lane_busy: "Another operation is in progress. Repeat the command.", change_in_progress: "Another operation is in progress. Repeat the command.",
  restart_required: "The running gateway does not have this resource open. Restart it first.",
};
const OUTCOMES = { no_answer: "no answer arrived, so it may have been processed", answered_without_usage: "answered, without complete usage",
  provider_error: "the provider answered with an error, which does not prove that nothing was charged" };
const CLOSED = { quota_exhausted: "the local cap has no room", shared_allowance_exhausted: "the organization's allowance has no room",
  shared_usage_unavailable: "it waits for a current usage report", daily_limit_reached: "the daily USD limit is reached", monthly_limit_reached: "the monthly USD limit is reached",
  credit_grant_limit_reached: "the approved credit limit is reached", credit_authorization_expired: "the approval to spend ended",
  dedicated_usage_unattributed: "OpenAI reported more usage for this key than the ledger can explain" };
const refuse = message => { console.error(message); process.exit(2); };
const [resource, mode, approve, ...rest] = process.argv.slice(2);
if (!["openai", "openai-credits"].includes(resource) || !["running", "stopped"].includes(mode) || ![undefined, "--approve"].includes(approve) || rest.length) {
  refuse("Usage: resolve {openai|openai-credits} [--approve]");
}
const change = { type: "retain_unresolved", resource };

function control(path, body) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: join(state, "control/admin.sock"), path, method: body ? "POST" : "GET", timeout: 180_000 }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk)).on("error", reject).on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks));
          if (res.statusCode === 200) resolve(value); else reject(new Error(value.code));
        } catch (error) { reject(error); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout"))).on("error", reject);
    req.end(body && JSON.stringify(body));
  });
}
const usd = nano => { const text = String(nano).padStart(10, "0"); return "USD " + (text.slice(0, -9) + "." + text.slice(-9)).replace(/\.?0+$/, ""); };

try {
  const running = mode === "running";
  const plan = running ? await control("/preview", { change }) : await describeChange(state, change);
  if (plan.unchanged) { console.log("No submission of this resource needs a decision. Nothing was changed."); process.exit(0); }
  const amount = value => plan.proposed.unit === "tokens" ? `${value} tokens` : usd(value);
  const { after } = plan.proposed;
  console.log("Submissions without a conclusive result:");
  for (const item of plan.current.submissions) {
    console.log(`- ${new Date(item.dispatchAt).toISOString()}: ${OUTCOMES[item.outcome]}${item.httpStatus === null ? "" : ` (HTTP ${item.httpStatus})`}. Reserved: ${amount(item.reserved)}.`);
  }
  console.log(`\nYou approve keeping ${amount(plan.proposed.retained)} as estimated exposure. It is not measured usage and not a confirmed charge.`);
  console.log("It counts in its own UTC day and in the next one, because OpenAI may have finished it later. Limits by month and by approval count it too.");
  console.log("No limit changes, nothing is released and no message is sent again.");
  if (plan.terms.includes("retain_tier_unknown")) console.log("The price tier of an answer is unknown. The reservation assumes the standard tier that was requested.");
  console.log("The real usage and charge stay unknown. OpenAI may have charged this submission.");
  for (const [label, room] of [["Local cap", after.local], ["Organization allowance", after.organization], ["Day", after.day], ["Month", after.month], ["Approved credits", after.grant]]) {
    if (room) console.log(`${label}: ${amount(room.used)} of ${amount(room.limit)} used or reserved.`);
  }
  console.log(after.until ? `The resource stays closed until ${new Date(after.until).toISOString()}.`
    : after.reason ? `The resource stays closed after the approval: ${CLOSED[after.reason] ?? after.reason.replaceAll("_", " ")}.`
      : `By the current limits, the resource can open again${running ? "" : " when the gateway starts"}.`);
  if (!approve) console.log("\nNothing was changed. Repeat the command with --approve to accept.");
  else {
    if (running) await control("/apply", { change, confirmation: plan.confirmation, accepted: true });
    else await applyChange(state, change, plan.basis);
    const now = running ? (await control("/resources").catch(() => null))?.resources.find(item => item.resource === resource) : null;
    console.log("\nApproved." + (now ? now.available ? " The resource is available." : ` The resource is closed: ${now.reason.code.replaceAll("_", " ")}. See ./manage status.` : " Check it with ./manage status."));
  }
} catch (error) { refuse(REASONS[error?.message] ?? "The approval was not confirmed. Run ./manage status before repeating the command."); }
