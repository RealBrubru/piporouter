import { createOpenRouterEvidenceStore } from "./budgetProvider.js";
import { createOpenRouterResourceClient } from "./client.js";
import { describeFreeDiscovery } from "./freeDiscovery.js";
import { exactOpenRouterModel, openRouterProvenance } from "../modelCatalog/openRouterCatalog.js";
import { isDirectOpenAiConnection } from "../quota/openAiProtectedRequest.js";
import { exactFields, validId } from "../routing/smartRouterPreferences.js";

export async function readOpenRouterFreeAdmin(db, input, { proofKey, now, client = createOpenRouterResourceClient({ now }) }) {
  const listing = input.action === "list_openrouter_free";
  if (!exactFields(input, listing ? ["action", "connectionId"] : ["action", "connectionId", "model"]) ||
      !validId(input.connectionId) || (!listing && !exactOpenRouterModel(input.model))) return null;
  const row = db.get(`SELECT data FROM providerConnections
    WHERE provider='openrouter' AND isActive=1 AND authType='apikey' AND id=?`, [input.connectionId]);
  const connection = row && JSON.parse(row.data);
  if (!isDirectOpenAiConnection(connection)) return null;
  const { apiKey } = connection;
  const { connectionId, model } = input;
  if (listing) {
    const catalog = await client.catalog(apiKey);
    if (db.get("SELECT data FROM providerConnections WHERE id=? AND isActive=1", [connectionId])?.data !== row.data) return null;
    const free = catalog.filter(item => item.exactSelection && item.textOnly && item.freeVariant);
    return { models: free.slice(0, 100).map(({ id, provenance }) => ({ id, provenance })),
      truncated: free.length > 100, dispatch: "not_authorized" };
  }
  if (!Buffer.isBuffer(proofKey) || proofKey.length < 32) return null;
  const store = createOpenRouterEvidenceStore(db, { proofKey, administrative: true });
  if (input.action === "refresh_openrouter_free") {
    await store.refresh(connectionId, model, { inspect: async () => {
      const observedAt = now();
      const [publicCatalog, credentialCatalog] = await Promise.all([client.catalog(), client.catalog(apiKey)]);
      const publicRows = publicCatalog.filter(item => item.id === model);
      const credentialRows = credentialCatalog.filter(item => item.id === model);
      if (publicRows.length > 1 || credentialRows.length > 1) throw new Error("Ambiguous OpenRouter catalog identity");
      const [publicListing = null] = publicRows;
      const previous = store.read(connectionId, model);
      const catalog = { ...openRouterProvenance("/api/v1/models/user", observedAt, "credential_catalog"),
        removed: !publicListing && credentialRows.length === 0 &&
          Boolean(previous?.publicListing || previous?.model || previous?.catalog?.removed) };
      // The model listing can validly omit an old model whose endpoint URL no longer exists.
      const inspected = credentialRows.length ? await client.inspect({ model, apiKey }) : {};
      if (credentialRows.length && !inspected.model) throw new Error("OpenRouter catalog changed during refresh");
      return { ...inspected, catalog, publicListing };
    } }, apiKey);
  }
  return { freeDiscovery: describeFreeDiscovery(model, store.read(connectionId, model), now()) };
}
