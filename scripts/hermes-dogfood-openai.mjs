// OpenAI lane of the Hermes gateway. Its store, ledger and admission are separate
// from the OpenRouter ones, and nothing here can stop or widen the OpenRouter lane.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DAY = 86_400_000;
const SUBMISSION_TIMEOUT_MS = 90_000;
// No dispatch in the last ten minutes of a UTC day, so an answer cannot cross midnight.
const DRAIN_MARGIN_MS = 600_000;
export const OPENAI_CLOSED = "openai_daily_admission_closed";
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

export async function createOpenAiLane({ root, inventoryFile, admissionFile, settings }) {
  const { createRetryingLane } = await import("../src/lib/routing/operationalGateway.js");
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createProtectedGateway } = await import("../src/lib/routing/protectedGateway.js");
  let last;
  const lane = createRetryingLane({
    closedCode: OPENAI_CLOSED,
    onChange(state) {
      const text = JSON.stringify(state);
      if (text === last) return;
      last = text;
      try { writeFileSync(admissionFile, text, { mode: 0o600 }); } catch { /* Status only. */ }
      console.log("OpenAI admission: " + (state.reason ? "closed, " + state.reason
        : "window " + new Date(state.admission.start).toISOString().slice(0, 10)));
    },
    async open() {
      const db = await openQuotaPilotWriter(protectedGatewayFile(root), { manageSignals: false });
      try {
        const fleet = JSON.parse(db.get("SELECT value FROM kv WHERE scope='quotaGuardPilot' AND key='routerFleet'")?.value ?? "null");
        const policy = JSON.parse(db.get("SELECT settings FROM quotaGuardPolicies LIMIT 1")?.settings ?? "null");
        if (fleet?.connectionIds.length !== 1 || "openai/" + fleet.profile.model !== settings.model || !fleet.credentialInventory ||
            fleet.profile.maxCompletionTokens !== settings.maxCompletionTokens || policy?.localCap !== String(settings.localCap)) {
          throw new Error("settings_do_not_match_provisioning");
        }
        const gateway = await createProtectedGateway({ db, conventionalCredentialInventory: () => readJson(inventoryFile),
          mode: "quota_guard", expectedKeyId: "pilot-local", timeoutMs: SUBMISSION_TIMEOUT_MS, drainMarginMs: DRAIN_MARGIN_MS });
        return { ...gateway, async close() { try { await gateway.close(); } finally { db.close(); } } };
      } catch (error) {
        db.close();
        throw error;
      }
    },
  });
  return { ...lane, maxBodyBytes: settings.bodyBytes };
}

export async function readOpenAiStatus({ root, inventoryFile, admissionFile, settings }, at = Date.now()) {
  const output = { model: settings.model, control: "estimated local cap; not the official OpenAI balance and not a no-charge guarantee" };
  const file = join(root, "db/data.sqlite");
  if (!existsSync(file)) return { ...output, admission: "closed: provisioning required" };
  let inventory = null, state = null;
  try { inventory = readJson(inventoryFile); } catch { /* The service is not running. */ }
  try { state = readJson(admissionFile); } catch { /* Never started. */ }
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(file, { readOnly: true });
  const all = (sql, ...params) => reader.prepare(sql).all(...params);
  try {
    const today = at - at % DAY, window = state?.admission;
    const rows = all(`SELECT state, submission, measured FROM quotaEnforcementDecisions
      WHERE windowStart=? AND state NOT IN ('denied','released')`, today);
    const sum = (kind, value) => String(rows.filter(row => row.state === kind).reduce((total, row) => total + BigInt(value(row)), 0n));
    const receipt = all("SELECT value FROM kv WHERE scope='quotaGuardAdmission' AND json_extract(value,'$.sealedAt')<=? AND key LIKE ?",
      at, `%,${today}]`).map(row => JSON.parse(row.value))[0];
    const unresolved = all("SELECT COUNT(*) AS count FROM quotaEnforcementDecisions WHERE state='dispatch_possible'")[0].count;
    const inventoryCurrent = inventory?.complete === true && inventory.observedAt <= at && at - inventory.observedAt < 60_000;
    const prior = receipt?.priorUsage;
    return { ...output,
      admission: unresolved ? "closed: unresolved submission" : state?.reason ? "closed: " + state.reason : !window ? "closed: not started"
        : at < window.start ? "closed until " + new Date(window.start).toISOString()
        : !inventoryCurrent ? "closed: conventional inventory unavailable"
        : prior && at - prior.observedAt > 30 * 60_000 ? "closed: prior usage expired"
        : at < window.end - DRAIN_MARGIN_MS ? "open" : "closed until " + new Date(window.end).toISOString(),
      conventionalInventory: inventoryCurrent
        ? `current, ${inventory.stores} store(s)` : "unavailable",
      localCapTokens: String(settings.localCap), safetyMargin: settings.safetyMargin,
      today: { reportedBeforeAdmissionTokens: receipt?.priorUsage ? String(BigInt(receipt.priorUsage.externalTokens) + BigInt(receipt.priorUsage.credentialTokens)) : null, measuredTokens: sum("measured", row => row.measured),
        unresolvedEstimatedTokens: sum("dispatch_possible", row => JSON.parse(row.submission).estimate.tokens), submissions: rows.length },
      unresolvedAllTime: unresolved };
  } finally {
    reader.close();
  }
}
