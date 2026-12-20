import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createBudgetExecutionBindings } from "../budget/budgetSimulationBindings.js";
import { privateGatewayFile, protectedGatewayFile } from "../routing/protectedGatewayStore.js";
import { exactOpenRouterModel } from "../modelCatalog/openRouterCatalog.js";
import { createOpenRouterEvidenceStore } from "./budgetProvider.js";
import { describeFreeDiscovery, readFreeExecutionObservation } from "./freeDiscovery.js";

/** Read the optional isolated budget store without starting the gateway. */
export function inspectProtectedFreeDiscovery(now = Date.now, env = process.env) {
  const directory = env.PIPOROUTER_PROTECTED_GATEWAY_DIR;
  if (!directory || env.PIPOROUTER_PROTECTED_GATEWAY_MODE !== "budget_manager") return [];
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const sqlite = new DatabaseSync(protectedGatewayFile(directory), { readOnly: true });
  const db = {
    get: (sql, args = []) => sqlite.prepare(sql).get(...args),
    all: (sql, args = []) => sqlite.prepare(sql).all(...args),
  };
  try {
    sqlite.exec("BEGIN");
    const row = db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'");
    if (!row) return [];
    const { provider, model, connectionIds } = JSON.parse(row.value);
    if (provider !== "openrouter" || !exactOpenRouterModel(model) || !model.endsWith(":free") ||
        !Array.isArray(connectionIds) || connectionIds.length > 8) return [];
    const proofKey = readFileSync(privateGatewayFile(join(directory, "proof-key")));
    const store = createOpenRouterEvidenceStore(db, { proofKey });
    const bindings = createBudgetExecutionBindings(db, { proofKey, provider, now });
    const at = now();
    return connectionIds.map(connectionId => {
      const binding = bindings.resolve(connectionId, model, at);
      return describeFreeDiscovery(model, store.read(connectionId, model), at,
        readFreeExecutionObservation(db, { connectionId, model, binding, at }));
    });
  } finally {
    sqlite.close();
  }
}
