// Runs offline inside the runner image. The Collector rows arrive on stdin from summary.py.
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const { buildDailySummary, readLedgers, saveDailySummary } = await import("../src/lib/cost/dailySummary.js");
const { formatDailySummary } = await import("../src/lib/cost/dailySummaryText.js");
const root = process.argv[2] ?? "/state";
try {
  const { dayStart, ...collected } = JSON.parse(readFileSync(0, "utf8"));
  const at = Date.now();
  const summary = buildDailySummary({ dayStart, at, collected, ledgers: readLedgers(root, dayStart, at) });
  console.log(formatDailySummary(summary));
  try { saveDailySummary(join(root, "protected"), summary); }
  catch (error) {
    console.error(error.code === "ENOENT" ? "Not saved for the Dashboard: the gateway is not provisioned."
      : "The summary could not be saved for the Dashboard.");
  }
} catch (error) {
  console.error("The daily summary is unavailable: " + (error instanceof TypeError || error instanceof SyntaxError ? "invalid input" : error.code ?? "read failure"));
  process.exitCode = 1;
}
