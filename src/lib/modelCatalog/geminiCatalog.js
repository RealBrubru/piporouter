const ID = /^(?!sk-|gh[pousr]_|github_pat_)[a-z0-9][a-z0-9_.-]{0,119}$/;
const METHODS = /^[a-z][a-zA-Z0-9]{0,47}$/;
const limit = value => Number.isSafeInteger(value) && value > 0 ? value : null;
export const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
export const GEMINI_PRICING = "https://ai.google.dev/gemini-api/docs/pricing";
export const GEMINI_DEPRECATIONS = "https://ai.google.dev/gemini-api/docs/deprecations";
export const isGeminiModel = value => typeof value === "string" && ID.test(value) && value.startsWith("gemini-");

export function normalizeGeminiModel(row) {
  const id = typeof row?.name === "string" && row.name.startsWith("models/") ? row.name.slice(7) : null;
  const methods = row?.supportedGenerationMethods;
  if (!id || !ID.test(id) || (methods !== undefined && (!Array.isArray(methods) ||
      methods.length > 32 || !methods.every(method => typeof method === "string" && METHODS.test(method))))) return null;
  const baseModelId = typeof row.baseModelId === "string" && ID.test(row.baseModelId) ? row.baseModelId : null;
  return {
    id, baseModelId, version: typeof row.version === "string" && /^\d[\d.a-z-]{0,39}$/.test(row.version) ? row.version : null,
    inputTokenLimit: limit(row.inputTokenLimit), outputTokenLimit: limit(row.outputTokenLimit),
    methods: methods === undefined ? null : [...new Set(methods)].sort(),
  };
}
