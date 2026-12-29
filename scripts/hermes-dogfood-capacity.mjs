import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });
const root = "/state/protected";
try {
  const [rawOutput, rawDaily] = process.argv.slice(2);
  const output = Number(rawOutput), daily = Number(rawDaily);
  if (!/^[1-9][0-9]*$/.test(rawOutput ?? "") || !/^[1-9][0-9]*$/.test(rawDaily ?? "") ||
      !Number.isSafeInteger(output) || output > 1024 || !Number.isSafeInteger(daily) || daily > 100000) throw new Error();
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { claimGuardPilotOwner } = await import("../src/lib/quota/guardPilotFiles.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
  const { createBudgetReservationRepository } = await import("../src/lib/db/repos/budgetReservationRepo.js");
  const { BUDGET_EXECUTION_RISK_VERSION } = await import("../src/lib/budget/budgetExecutionConstants.js");
  const file = protectedGatewayFile(root);
  const release = claimGuardPilotOwner(file);
  let db;
  try {
    db = await openQuotaPilotWriter(file, { manageSignals: false });
    const { model, connectionIds, provider } = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'").value);
    if (provider !== "openrouter" || model !== "nvidia/nemotron-3.5-lightning:free" || connectionIds.length !== 1) throw new Error();
    const [connectionId] = connectionIds;
    const bindings = createBudgetExecutionBindings(db, { provider, proofKey: readFileSync(root + "/proof-key") });
    const existing = bindings.resolve(connectionId, model, Date.now());
    if (existing?.scopeId !== "hermes-dogfood" || existing?.route?.endpoint !== "nvidia/nvfp4" ||
        existing?.tariff?.priceKind !== "standard" || Object.values(existing.tariff.rates).some(rate => rate !== "0")) throw new Error();
    const repo = createBudgetReservationRepository(db);
    // Stop the service before changing capacity. Keep the approved tariff and route.
    if (existing.profile.maxCompletionTokens !== output) bindings.enable({
      connectionId, scopeId: existing.scopeId, model, enabled: true, riskAccepted: true,
      acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION, route: existing.route,
      profile: { inputPaddingPercent: existing.profile.inputPaddingPercent, maxBodyBytes: existing.profile.maxBodyBytes, maxCompletionTokens: output },
    });
    repo.configureDailySubmissionLimit(existing.scopeId, daily);
    console.log("Dogfood capacity configured for the approved zero-price route.");
  } finally {
    try { db?.close(); } finally { release(); }
  }
} catch {
  console.error("Capacity update refused. Keep the dedicated service stopped and inspect its settings.");
  process.exitCode = 1;
}
