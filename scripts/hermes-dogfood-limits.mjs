import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { randomUUID } from "node:crypto";
registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });
const root = "/state/protected";
try {
  const [dailyLimit,monthlyLimit] = process.argv.slice(2);
  if (![dailyLimit,monthlyLimit].every(value=>/^[1-9][0-9]{0,19}$/.test(value ?? "")) ||
      BigInt(dailyLimit) > BigInt(monthlyLimit)) throw new Error();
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
    db = await openQuotaPilotWriter(file,{manageSignals:false});
    const {model,connectionIds,provider} = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'").value);
    if (provider !== "openrouter" || model !== "nvidia/nemotron-3.5-lightning:free" || connectionIds.length !== 1) throw new Error();
    const [connectionId] = connectionIds;
    const scopeId = "hermes-dogfood";
    const route = {endpoint:"nvidia/nvfp4",noByok:true,noPrivateRouting:true,revision:"nvidia-nvfp4-v1"};
    const settings = JSON.parse(readFileSync("/state/settings.json","utf8"));
    const tariff = JSON.parse(db.get("SELECT tariff FROM budgetTariffs WHERE scopeId=? AND provider=? AND model=? ORDER BY sequence DESC LIMIT 1",[scopeId,provider,model]).tariff);
    if (tariff.priceKind !== "standard" || Object.values(tariff.rates).some(value => value !== "0")) throw new Error();
    const existing = JSON.parse(db.get("SELECT configuration FROM budgetPolicies WHERE scopeId=? ORDER BY sequence DESC LIMIT 1",[scopeId]).configuration);
    const repo = createBudgetReservationRepository(db);
    repo.savePolicy({...existing, revision:"limits-" + randomUUID(), dailyLimit, monthlyLimit},{expectedRevision:existing.revision});
    createBudgetExecutionBindings(db,{provider,proofKey:readFileSync(root+"/proof-key")}).enable({
      connectionId, scopeId, model, enabled:true, riskAccepted:true, acceptanceVersion:BUDGET_EXECUTION_RISK_VERSION, route,
      profile:{ inputPaddingPercent:120,maxBodyBytes:settings.bodyBytes,maxCompletionTokens:settings.maxCompletionTokens },
    });
    console.log("New limits approved for the existing zero-price route. Prior commitments stay in the ledger.");
  } finally {
    try { db?.close(); } finally { release(); }
  }
} catch {
  console.error("Limit update refused. Keep the service stopped and inspect the approved route and policy.");
  process.exitCode = 1;
}
