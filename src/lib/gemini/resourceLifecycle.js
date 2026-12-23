import { createGeminiResourceClient } from "./client.js";
import { createResourceLifecycle } from "../quota/resourceLifecycle.js";

export const GEMINI_LIFECYCLE_JOB = "gemini:resource-lifecycle";
const fields = ["baseModelId", "version", "inputTokenLimit", "outputTokenLimit", "methods"];

export function createGeminiLifecycle(db, { proofKey, now = Date.now, client = createGeminiResourceClient({ now }) } = {}) {
  const lifecycle = createResourceLifecycle(db, { provider: "gemini", namespace: "geminiLifecycle", proofKey, now,
    async observe({ target, previous, signal }) {
      const catalog = await client.catalog(target.apiKey, signal);
      const prior = new Map((previous?.catalog?.models ?? []).map(model => [model.id, model]));
      const changes = [];
      for (const model of catalog.models) {
        const old = prior.get(model.id);
        if (!old) changes.push({ kind: "model_listed", model: model.id });
        else if (fields.some(key => JSON.stringify(old[key]) !== JSON.stringify(model[key]))) {
          changes.push({ kind: "model_metadata_changed", model: model.id });
        }
        prior.delete(model.id);
      }
      for (const model of prior.keys()) changes.push({ kind: "credential_listing_changed", model, before: true, after: false });
      return { catalog, changes: changes.slice(0, 100), partial: false };
    },
  });
  function status(id) {
    const current = lifecycle.status(id);
    if (!current) return null;
    const { previous, ...view } = current;
    const catalog = previous?.catalog ?? null;
    return { ...view, catalog, catalogStatus: !catalog ? "unknown" : now() >= catalog.evidence.validUntil ? "expired" : "current",
      dispatch: "not_authorized" };
  }
  return { ...lifecycle, status };
}
