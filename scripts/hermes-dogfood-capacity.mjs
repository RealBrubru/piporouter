import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });
try {
  const [output, daily] = process.argv.slice(2);
  if (![output, daily].every(value => /^[1-9][0-9]*$/.test(value ?? ""))) throw new Error();
  const { applyChange, describeChange } = await import("./hermes-dogfood-changes.mjs");
  const state = "/state", change = { type: "openrouter_limits", maxCompletionTokens: Number(output), dailySubmissionLimit: Number(daily) };
  await applyChange(state, change, (await describeChange(state, change)).basis);
  console.log("Dogfood capacity configured for the approved zero-price route.");
} catch {
  console.error("Capacity update refused. Keep the dedicated service stopped and inspect its settings.");
  process.exitCode = 1;
}
