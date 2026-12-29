import { startDogfoodEgress } from "./hermes-dogfood-relay.mjs";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createOpenRouterResourceClient } from "../src/lib/openrouter/client.js";
import { openRouterTokenRates } from "../src/lib/modelCatalog/openRouterCatalog.js";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

async function configureDailyLimit(scopeId, limit) {
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { claimGuardPilotOwner } = await import("../src/lib/quota/guardPilotFiles.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createBudgetReservationRepository } = await import("../src/lib/db/repos/budgetReservationRepo.js");
  const file = protectedGatewayFile("/state/protected");
  const release = claimGuardPilotOwner(file);
  let db;
  try {
    db = await openQuotaPilotWriter(file, { manageSignals: false });
    createBudgetReservationRepository(db).configureDailySubmissionLimit(scopeId, limit);
    const stored = db.get("SELECT value FROM kv WHERE scope='budgetDailySubmissionLimits' AND key=?", [scopeId]);
    if (JSON.parse(stored?.value ?? "null") !== limit) throw new Error();
  } finally {
    try { db?.close(); } finally { release(); }
  }
}

const egress = process.env.DOGFOOD_RELAY === "1" ? await startDogfoodEgress("/state") : [];
try {
  const input = JSON.parse(readFileSync(0,"utf8"));
  const expected = input.connections[0].route.endpoint;
  const key = input.connections[0].providerApiKey;
  const dailyLimit = input.dailySubmissionLimit;
  if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 100000) throw new Error();
  const evidence = await createOpenRouterResourceClient().inspect({ model:input.model, apiKey:key });
  const candidates = evidence.endpoints.filter(row => row.tag === expected || row.tag?.startsWith(expected + "/"));
  const row = candidates[0];
  const rates = row && openRouterTokenRates(row);
  if (!input.model.endsWith(":free") || evidence.model?.id !== input.model || !evidence.model.exactSelection ||
      !evidence.model.textOnly || !evidence.key || evidence.endpoints.some(item=>!item.tag) || candidates.length !== 1 ||
      row.tag !== expected || row.status !== 0 || row.contextLength < 65536 ||
      (evidence.model.contextLength != null && evidence.model.contextLength < 65536) ||
      row.maxOutput < input.connections[0].profile.maxCompletionTokens ||
      !["max_tokens","tools","reasoning"].every(parameter => row.parameters.includes(parameter)) ||
      !evidence.model.parameters.includes("tools") || !rates || Object.values(rates).some(rate => rate !== "0")) throw new Error();
  const init = spawnSync(process.execPath, ["/code/scripts/budget-manager-pilot.mjs","init","/state/protected"],
    { input:JSON.stringify(input), stdio:["pipe","ignore","ignore"], timeout:30000 });
  if (init.status !== 0) throw new Error();
  // The service stays closed unless this limit is stored and matches settings.json.
  await configureDailyLimit(input.policy.scopeId, dailyLimit);
  console.log("Private OpenRouter route provisioned. Review service status before opening a conversation.");
} catch {
  console.error("Provisioning refused. Verify the dedicated credential, exact free route and a fresh private store.");
  process.exitCode = 1;
}
finally {
  for (const relay of egress) relay.close();
}
