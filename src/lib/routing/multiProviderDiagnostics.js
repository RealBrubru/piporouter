import { protectedGatewayFile } from "./protectedGatewayStore.js";
import { isGeminiModel } from "../modelCatalog/geminiCatalog.js";
import { exactOpenRouterModel } from "../modelCatalog/openRouterCatalog.js";

export function inspectMultiProviderDiagnostics(dir = process.env.PIPOROUTER_PROTECTED_READ_DIR ?? process.env.PIPOROUTER_PROTECTED_GATEWAY_DIR) {
  if (!dir) return null;
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(protectedGatewayFile(dir), { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM kv WHERE scope='multiProviderDiagnostics' AND key='latest'").get();
    if (!row) return null;
    const view = JSON.parse(row.value);
    if (!Number.isSafeInteger(view.at) || !Array.isArray(view.considered)) return null;
    const considered = view.considered.slice(0, 2).flatMap(({ provider, model, eligible, reasons }) => {
      const known = provider === "gemini" ? isGeminiModel(model) : provider === "openrouter" && exactOpenRouterModel(model);
      return known && !/(?:^|\/)(?:sk-|AIza|gh[pousr]_|github_pat_)/i.test(model)
        ? [{ provider, model, eligible: eligible === true, reasons: Array.isArray(reasons)
          ? reasons.slice(0, 20).filter(reason => typeof reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(reason)) : [] }] : [];
    });
    return { at: view.at, considered, selected: considered.some(item => item.provider === view.selected && item.eligible)
      ? view.selected : null, dispatch: "not_authorized" };
  } finally { db.close(); }
}
