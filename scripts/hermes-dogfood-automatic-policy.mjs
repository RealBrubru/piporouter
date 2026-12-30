import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const stores = { openrouter: "protected", openai: "openai", "openai-credits": "openai-credits" };
const queries = [
  "SELECT id, provider, authType, isActive, data FROM providerConnections ORDER BY id",
  "SELECT id, key, isActive, accessRestricted, accessAllow, connectionPolicy FROM apiKeys ORDER BY id",
  "SELECT id, provider, externalId, enabled, config FROM quotaOrganizations ORDER BY id",
  "SELECT * FROM quotaConnectionBindings ORDER BY connectionId, validFrom",
  "SELECT * FROM quotaEnforcementConnections ORDER BY connectionId",
  "SELECT * FROM quotaGuardPolicies ORDER BY organizationId, groupId",
  "SELECT * FROM budgetPolicies ORDER BY sequence",
  "SELECT * FROM budgetTariffs ORDER BY sequence",
  `SELECT scope, key, value FROM kv WHERE scope IN ('smartRouter','quotaGuardPilot','quotaGuardOpenAiIssuance',
    'quotaGuardOpenAiScopeCheck','budgetExecutionPilot','budgetExecutionBindings','budgetDailySubmissionLimits',
    'openAiCreditResources','openAiCreditAuthorizations','modelAliases') ORDER BY scope,key`,
];

/** Hash only approval-relevant configuration. Usage, availability and ledgers are deliberately excluded. */
export function automaticResourceRevision(state, name, settings) {
  const { automatic: _automatic, openai, openaiCredits, ...router } = settings;
  const section = name === "openai" ? openai : name === "openai-credits" ? openaiCredits : router;
  const db = new DatabaseSync(join(state, stores[name], "db/data.sqlite"), { readOnly: true });
  try {
    db.exec("BEGIN");
    const inputs = queries.map(sql => db.prepare(sql).all());
    if (!inputs[0].length || !inputs[1].length || !section) throw new Error("Resource approval inputs unavailable");
    return createHash("sha256").update(JSON.stringify([section, inputs])).digest("hex");
  } finally {
    db.close();
  }
}
