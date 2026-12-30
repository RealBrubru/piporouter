// Approves, shows or turns off automatic selection. It only changes `automatic` in settings.json.
// Usage: hermes-dogfood-automatic.mjs off | RESOURCE[,RESOURCE...] [--approve]
import { applyChange, describeChange } from "./hermes-dogfood-changes.mjs";

const state = process.env.DOGFOOD_STATE ?? "/state";
const TERMS = {
  openrouter: "your text goes to OpenRouter and the model's host. Exact zero price, up to the daily submission limit.",
  openai: "your text goes to OpenAI, which can use it under the data sharing program. Estimated token cap; OpenAI can still charge.",
  "openai-credits": "your text goes to OpenAI, in the second organization. It SPENDS that organization's API credits, within the approved USD limits.",
};
const REASONS = {
  invalid_change: "Choose from: " + Object.keys(TERMS).join(", ") + ".",
  resource_not_provisioned: "A resource of this list is not provisioned, so it cannot be approved.",
  resource_model_invalid: "The configured model of a resource is invalid.",
  approval_inputs_unavailable: "Approval inputs are unavailable. Check the private resource stores.",
  settings_busy: "The settings changed at the same time. Repeat the command.",
  state_changed: "The settings changed at the same time. Repeat the command.",
};
const [choice, approve, ...rest] = process.argv.slice(2);
const refuse = message => { console.error(message); process.exit(2); };
if (!choice || rest.length || ![undefined, "--approve"].includes(approve)) refuse("Usage: automatic {off | openrouter,openai[,openai-credits] [--approve]}");

try {
  const change = { type: "automatic", order: choice === "off" ? [] : choice.split(",") };
  const { basis, proposed: { order, models } } = await describeChange(state, change);
  if (order.length) {
    console.log("In ./chat --auto and with piporouter/auto in Hermes, each new conversation goes to the first of these resources that can take it:");
    order.forEach((name, index) => console.log(`${index + 1}. ${models[name]}: ${TERMS[name]}`));
    console.log("The conversation then stays with that resource. A message is never resent to another one.");
  }
  if (!order.length || approve) {
    await applyChange(state, change, basis);
    console.log(order.length ? "Approved. No restart is needed." : "Automatic selection is off. Manual selection is unchanged.");
  } else console.log("Nothing was changed. Repeat the command with --approve to accept.");
} catch (error) { refuse(REASONS[error?.message] ?? "Automatic selection was not changed. Check the private stores."); }
