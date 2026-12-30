// Approves, shows or turns off automatic selection. It only changes `automatic` in settings.json.
// Usage: hermes-dogfood-automatic.mjs off | RESOURCE[,RESOURCE...] [--approve]
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { automaticResourceRevision } from "./hermes-dogfood-automatic-policy.mjs";
import { join } from "node:path";
import { AUTOMATIC_POLICY_VERSION } from "../src/lib/routing/operationalGateway.js";

const state = process.env.DOGFOOD_STATE ?? "/state", file = join(state, "settings.json");
const LANES = {
  openrouter: { store: "protected", model: () => "openrouter/nvidia/nemotron-3.5-lightning:free",
    terms: "your text goes to OpenRouter and the model's host. Exact zero price, up to the daily submission limit." },
  openai: { store: "openai", model: settings => settings.openai?.model,
    terms: "your text goes to OpenAI, which can use it under the data sharing program. Estimated token cap; OpenAI can still charge." },
  "openai-credits": { store: "openai-credits", model: settings => settings.openaiCredits?.model,
    terms: "your text goes to OpenAI, in the second organization. It SPENDS that organization's API credits, within the approved USD limits." },
};
const [choice, approve, ...rest] = process.argv.slice(2);
const refuse = message => { console.error(message); process.exit(2); };
if (!choice || rest.length || ![undefined, "--approve"].includes(approve)) refuse("Usage: automatic {off | openrouter,openai[,openai-credits] [--approve]}");

const settings = JSON.parse(readFileSync(file, "utf8"));
function save(automatic) {
  const { automatic: _previous, ...others } = settings;
  writeFileSync(file + ".automatic", JSON.stringify({ ...others, ...(automatic ? { automatic } : {}) }, null, 2) + "\n", { mode: 0o600 });
  renameSync(file + ".automatic", file);
}
if (choice === "off") {
  save(null);
  console.log("Automatic selection is off. Manual selection is unchanged.");
} else {
  const order = choice.split(",");
  if (new Set(order).size !== order.length || !order.every(name => Object.hasOwn(LANES, name))) refuse("Choose from: " + Object.keys(LANES).join(", ") + ".");
  const models = {};
  for (const name of order) {
    if (!existsSync(join(state, LANES[name].store, "db/data.sqlite"))) refuse(`${name} is not provisioned, so it cannot be approved.`);
    models[name] = LANES[name].model(settings);
    if (typeof models[name] !== "string" || !models[name].startsWith(name + "/")) refuse(`The configured model of ${name} is invalid.`);
  }
  console.log("In ./chat --auto, each new conversation goes to the first of these resources that can take it:");
  order.forEach((name, index) => console.log(`${index + 1}. ${models[name]}: ${LANES[name].terms}`));
  console.log("The conversation then stays with that resource. A message is never resent to another one.");
  if (approve) {
    let revisions;
    try { revisions = Object.fromEntries(order.map(name => [name, automaticResourceRevision(state, name, settings)])); }
    catch { refuse("Approval inputs are unavailable. Check the private resource stores."); }
    save({ version: AUTOMATIC_POLICY_VERSION, id: randomUUID(), order, models, revisions, approvedAt: Date.now() });
    console.log("Approved. No restart is needed.");
  } else console.log("Nothing was changed. Repeat the command with --approve to accept.");
}
