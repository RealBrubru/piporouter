// Offline choice of how the OpenAI lane counts usage by other keys of the organization.
// Usage: openai-usage-policy.mjs STORE separate|combined [--approve]
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const [root, choice, approve] = process.argv.slice(2);
const TERMS = {
  separate: ({ cap, usableCap, allowance, usableAllowance }) => `New terms for the OpenAI lane (quota-guard-risk-v2):
- The local cap stays at ${cap} tokens a day (${usableCap} after the margin), and now counts only what this gateway sends.
- Usage by other keys of the organization counts against the nominal allowance of ${allowance} tokens
  (${usableAllowance} after the margin), before and after a restart. This gateway's usage is counted there once.
- Without a usage report for the current UTC day from the last 30 minutes, the lane stays closed.
- This can allow more spending than today: the gateway may send while other keys have already used more than the local cap.
- The allowance is the value you declared, not a balance confirmed by OpenAI. Reports arrive late, so OpenAI can still charge.`,
  combined: ({ cap, usableCap }) => `Terms for the OpenAI lane (quota-guard-risk-v1):
- One cap of ${cap} tokens a day (${usableCap} after the margin).
- If admission opens during the day, usage already reported for other keys counts against that same cap.
- In a window sealed before midnight, usage by other keys is not counted. OpenAI can still charge.`,
};

try {
  if (!Object.hasOwn(TERMS, choice ?? "") || ![undefined, "--approve"].includes(approve)) throw new Error("invalid_choice");
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { claimGuardPilotOwner } = await import("../src/lib/quota/guardPilotFiles.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createQuotaEnforcementRepository } = await import("../src/lib/db/repos/quotaEnforcementRepo.js");
  const { createQuotaRepository } = await import("../src/lib/db/repos/quotaRepo.js");
  const { guardCapAfterMargin, guardRiskVersion } = await import("../src/lib/quota/quotaGuard.js");
  const file = protectedGatewayFile(root);
  const release = claimGuardPilotOwner(file);
  let db;
  try {
    db = await openQuotaPilotWriter(file, { manageSignals: false });
    const rows = db.all("SELECT * FROM quotaGuardPolicies");
    const settings = rows.length === 1 ? JSON.parse(rows[0].settings) : null;
    if (settings?.source !== "local_only") throw new Error("policy_unsupported");
    const [{ organizationId, groupId, revision, acceptance }] = rows, separate = choice === "separate";
    const { config } = createQuotaRepository(db).getOrganization(organizationId);
    const { limit } = config.groups.find(group => group.id === groupId);
    const usable = value => String(guardCapAfterMargin(BigInt(value), String(config.safetyMargin)));
    if (Boolean(settings.sharedAllowance) === separate && acceptance) {
      console.log("This policy is already in force. Nothing was changed.");
    } else {
      console.log(TERMS[choice]({ cap: settings.localCap, usableCap: usable(settings.localCap), allowance: limit, usableAllowance: usable(limit) }));
      if (!approve) {
        console.log("Nothing was changed. Repeat the command with --approve to accept.");
      } else {
        const repository = createQuotaEnforcementRepository(db, { mode: "quota_guard" });
        const { sharedAllowance: _previous, ...kept } = settings;
        const next = { ...kept, ...(separate ? { sharedAllowance: true } : {}) };
        db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardPolicyHistory',?,?) ON CONFLICT DO NOTHING",
          [revision, JSON.stringify({ settings, acceptance: JSON.parse(acceptance), replacedAt: Date.now() })]);
        // Until the acceptance is stored the lane has no accepted policy and stays closed.
        const accepted = repository.setGuardPolicy({ organizationId, groupId, ...next, expectedRevision: revision });
        repository.acceptGuardRisk({ organizationId, groupId, revision: accepted, version: guardRiskVersion(next), accepted: true, externalUnknownAccepted: true });
        console.log("Approved. The ledger, the limits and the earlier policy were kept.");
      }
    }
  } finally {
    try { db?.close(); } finally { release(); }
  }
} catch (error) {
  console.error("Usage policy not changed: " + (/^[a-z_]{1,80}$/.test(error?.message) ? error.message : "check the private store") + ".");
  process.exitCode = 1;
}
