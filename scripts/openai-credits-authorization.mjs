// Offline approval of a new credit grant or local budget for the provisioned OpenAI credits store.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

try {
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { claimGuardPilotOwner } = await import("../src/lib/quota/guardPilotFiles.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { saveCreditAuthorization } = await import("../src/lib/budget/openAiCredits.js");
  const file = protectedGatewayFile(process.argv[2] ?? "/state/openai-credits");
  const authorization = JSON.parse(readFileSync(0, "utf8"));
  const release = claimGuardPilotOwner(file);
  let db;
  try {
    db = await openQuotaPilotWriter(file, { manageSignals: false });
    const { connectionIds, credits } = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'").value);
    saveCreditAuthorization(db, { connectionId: connectionIds[0], scopeId: credits.scopeId, authorization });
    console.log("Approval stored. Usage already counted stays counted. Earlier submissions and authorizations stay in the ledger.");
  } finally {
    try { db?.close(); } finally { release(); }
  }
} catch (error) {
  console.error("Credit authorization refused: " + (/^[a-z_]{1,80}$/.test(error?.message) ? error.message : "check the private store") + ".");
  process.exitCode = 1;
}
