import openai from "./registry/openai.js";

const reviewed = openai.models.filter(model => model.catalog);
const exactIds = new Map(reviewed.flatMap(({ id, catalog }) => {
  const identity = { provider: openai.id, model: id, ...catalog };
  return [id, ...catalog.aliases, ...catalog.snapshots].map(identifier => [identifier, identity]);
}));

/** Resolve reviewed identities only. This mapping is neither a routing alias nor a quota entitlement. */
export function resolveReviewedModel(provider, identifier) {
  return provider === openai.id ? exactIds.get(identifier) ?? null : null;
}
