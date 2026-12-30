// Offline choice of how the OpenAI lane counts usage by other keys of the organization.
// Usage: openai-usage-policy.mjs STORE separate|combined [--approve]
import { registerHooks } from "node:module";
import { dirname } from "node:path";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const [root, choice, approve] = process.argv.slice(2);
const TERMS = {
  separate: ({ cap, usableCap, allowance, usableAllowance }) => `New terms for the OpenAI lane (quota-guard-risk-v2):
- The local cap stays at ${cap} tokens a day (${usableCap} after the margin), and now counts only what this gateway sends.
- Usage by other keys of the organization counts against the nominal allowance of ${allowance} tokens
  (${usableAllowance} after the margin), before and after a restart. This gateway's usage is counted there once.
- Without a usage report for the current UTC day from the last 30 minutes, the lane stays closed.
- This can allow more spending than today: the gateway may send while other keys have already used more than the local cap.
- The allowance is the value you declared, not a balance confirmed by OpenAI. Reports arrive late, so OpenAI can still charge.`,
  combined: ({ cap, usableCap }) => `Terms for the OpenAI lane (quota-guard-risk-v1):
- One cap of ${cap} tokens a day (${usableCap} after the margin).
- If admission opens during the day, usage already reported for other keys counts against that same cap.
- In a window sealed before midnight, usage by other keys is not counted. OpenAI can still charge.`,
};

try {
  if (!Object.hasOwn(TERMS, choice ?? "") || ![undefined, "--approve"].includes(approve)) throw new Error("invalid_choice");
  const { applyChange, describeChange } = await import("./hermes-dogfood-changes.mjs");
  const state = dirname(root), change = { type: "openai_policy", usage: choice };
  const { basis, unchanged, proposed, allowance } = await describeChange(state, change);
  if (unchanged) console.log("This policy is already in force. Nothing was changed.");
  else {
    console.log(TERMS[choice]({ cap: proposed.localCap, usableCap: proposed.usableCap, allowance: allowance.nominal, usableAllowance: allowance.usable }));
    if (approve) {
      await applyChange(state, change, basis);
      console.log("Approved. The ledger, the limits and the earlier policy were kept.");
    } else console.log("Nothing was changed. Repeat the command with --approve to accept.");
  }
} catch (error) {
  console.error("Usage policy not changed: " + (/^[a-z_]{1,80}$/.test(error?.message) ? error.message : "check the private store") + ".");
  process.exitCode = 1;
}
