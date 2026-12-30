import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });
try {
  const [dailyNanoUsd, monthlyNanoUsd] = process.argv.slice(2);
  if (!dailyNanoUsd || !monthlyNanoUsd) throw new Error();
  const { applyChange, describeChange } = await import("./hermes-dogfood-changes.mjs");
  const state = "/state", change = { type: "openrouter_limits", dailyNanoUsd, monthlyNanoUsd };
  await applyChange(state, change, (await describeChange(state, change)).basis);
  console.log("New limits approved for the existing zero-price route. Prior commitments stay in the ledger.");
} catch {
  console.error("Limit update refused. Keep the service stopped and inspect the approved route and policy.");
  process.exitCode = 1;
}
