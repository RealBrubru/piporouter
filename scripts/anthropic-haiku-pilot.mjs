import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join } from "node:path";
import { createAnthropicPilotVerifier, validAnthropicFunding } from "../src/lib/anthropic/pilotVerifier.js";
import { isAnthropicDeveloperCredential } from "../src/lib/anthropic/analyticsClient.js";
import { ANTHROPIC_COUNTED_MODEL, ANTHROPIC_PILOT_DAILY, ANTHROPIC_PILOT_MONTHLY, ANTHROPIC_PILOT_OUTPUT,
  anthropicPilotClientBody, anthropicPilotInputBound, anthropicPilotWire, anthropicReviewedRates,
  anthropicWireDigest } from "../src/lib/anthropic/countedPilot.js";
import { rateBudgetUsage } from "../src/lib/budget/budget.js";
import { ANTHROPIC_PILOT_SCOPE, eligibleAnthropicPilotFollowup, reconcileAnthropicPilotRejection } from "../src/lib/anthropic/rejectedPilot.js";
import { privateGatewayFile, protectedGatewayFile } from "../src/lib/routing/protectedGatewayStore.js";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const SCOPE = ANTHROPIC_PILOT_SCOPE;
const TARIFF = "haiku-4-5-standard-global-2026-12-28";
const MODEL = ANTHROPIC_COUNTED_MODEL;
const keyId = "anthropic-haiku-pilot";
const tariff = { scopeId: SCOPE, provider: "anthropic", model: MODEL, revision: TARIFF,
  currency: "USD", priceKind: "standard", rates: anthropicReviewedRates(MODEL) };

function quote(count, conservative = true) {
  const input = String(conservative ? anthropicPilotInputBound(count) : count);
  return rateBudgetUsage({ scopeId: SCOPE, provider: "anthropic", model: MODEL, basis: "estimated", tariff,
    usage: { input, output: String(ANTHROPIC_PILOT_OUTPUT), cachedInput: "0", cacheWrite: "0", cacheWrite1h: conservative ? input : "0", reasoning: "0" } }).amount;
}

function read(root, name) {
  return readFileSync(privateGatewayFile(join(root, name)), "utf8");
}

async function execute(root, approval, apiKey, route, verify, original) {
  if (!validAnthropicFunding(approval, Date.now())) throw new Error("anthropic_preflight_approval_required");
  const prior = JSON.parse(read(root, "preflight.json"));
  if (prior.wireDigest !== anthropicWireDigest(JSON.stringify(anthropicPilotWire())) ||
      route.organizationId !== prior.organizationId || route.workspaceId !== prior.workspaceId ||
      prior.confirmedAt !== approval.confirmedAt) throw new Error("anthropic_preflight_changed");

  // A fresh directory is required even if an earlier invocation crashed.
  // The persistent Attempt Registry independently prevents a second possible send.
  const inventory = JSON.parse(read(root, "conventional-fingerprints.json"));
  const now = Date.now();
  if (!Number.isSafeInteger(inventory.observedAt) || inventory.observedAt > now || now >= inventory.observedAt + 60_000 ||
      !Array.isArray(inventory.fingerprints) || !inventory.fingerprints.every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) {
    throw new Error("anthropic_conventional_inventory_unavailable");
  }
  if (inventory.fingerprints.includes(createHash("sha256").update(apiKey).digest("hex"))) {
    throw new Error("anthropic_credential_not_exclusive");
  }
  let db, gateway;
  try {
    const { markGuardPilotDirectory } = await import("../src/lib/quota/guardPilotFiles.js");
    const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
    const { runMigrationOnce } = await import("../src/lib/db/migrate.js");
    const { createBudgetReservationRepository } = await import("../src/lib/db/repos/budgetReservationRepo.js");
    const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
    const { BUDGET_EXECUTION_RISK_VERSION } = await import("../src/lib/budget/budgetExecutionConstants.js");
    const { readSmartRouterPreferences, writeSmartRouterPreferences } = await import("../src/lib/routing/smartRouterPreferences.js");
    const { createProtectedGateway } = await import("../src/lib/routing/protectedGateway.js");
    let localKey, proofKey, followupAttemptId;
    if (original) {
      db = await openQuotaPilotWriter(protectedGatewayFile(original), { manageSignals: false });
      followupAttemptId = originalAttempt(db, original).attemptId;
      if (!eligibleAnthropicPilotFollowup(db, followupAttemptId, Date.now())) {
        throw new Error("anthropic_followup_requires_reconciliation_and_new_utc_day");
      }
      const policy = JSON.parse(db.get("SELECT configuration FROM budgetPolicies WHERE scopeId=? ORDER BY sequence DESC LIMIT 1", [SCOPE])?.configuration ?? "null");
      const binding = db.get(`SELECT a.connectionId, c.data FROM inferenceAttempts a
        JOIN providerConnections c ON c.id=a.connectionId WHERE a.id=? AND c.provider='anthropic' AND c.isActive=1`, [followupAttemptId]);
      const hint = JSON.parse(read(original, "dispatch-preflight.json"));
      const dailyCap = db.get("SELECT value FROM kv WHERE scope='budgetDailySubmissionLimits' AND key=?", [SCOPE]);
      if (policy?.mode !== "fixed_daily" || policy.timeZone !== "UTC" || policy.dailyLimit !== ANTHROPIC_PILOT_DAILY ||
          policy.monthlyLimit !== ANTHROPIC_PILOT_MONTHLY || dailyCap?.value !== "1" || !binding ||
          JSON.parse(binding.data).apiKey !== apiKey || hint.organizationId !== route.organizationId ||
          hint.workspaceId !== route.workspaceId) throw new Error("anthropic_followup_configuration_changed");
      localKey = db.get("SELECT key FROM apiKeys WHERE id=?", [keyId])?.key;
      proofKey = readFileSync(privateGatewayFile(join(original, "proof-key")));
      // A one-time operator action is consumed even if the process subsequently fails.
      writeFileSync(join(root, "followup-authorized"), new Date().toISOString() + "\n", { flag: "wx", mode: 0o600, flush: true });
    } else {
      const folder = join(root, "db");
      mkdirSync(folder, { mode: 0o700 });
      const file = join(folder, "data.sqlite");
      markGuardPilotDirectory(file);

      localKey = "pr-protected-" + randomBytes(32).toString("hex");
      proofKey = randomBytes(32);
      writeFileSync(join(root, "proof-key"), proofKey, { flag: "wx", mode: 0o600 });
      db = await openQuotaPilotWriter(file, { manageSignals: false });
      await runMigrationOnce(db);
      const repo = createBudgetReservationRepository(db);
      repo.savePolicy({ scopeId: SCOPE, revision: "pilot-v1", currency: "USD", mode: "fixed_daily",
        dailyLimit: ANTHROPIC_PILOT_DAILY, monthlyLimit: ANTHROPIC_PILOT_MONTHLY, timeZone: "UTC",
        eligibleWeekdays: [0,1,2,3,4,5,6], zeroAdditionalChargesRequired: false });
      repo.saveTariff(tariff);
      repo.configureDailySubmissionLimit(SCOPE, 1);
      const connectionId = randomUUID();
      const at = new Date().toISOString();
      db.run("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES (?,'anthropic','apikey',1,?,?,?)",
        [connectionId, JSON.stringify({ apiKey }), at, at]);
      db.run("INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy) VALUES (?,?,1,?,1,?,?)",
        [keyId, localKey, at, JSON.stringify(["anthropic/" + MODEL]),
          JSON.stringify({ mode: "restricted", connectionIds: [connectionId] })]);
      db.run("INSERT INTO kv(scope,key,value) VALUES ('budgetExecutionPilot','listener',?)",
        [JSON.stringify({ provider: "anthropic", model: MODEL, connectionIds: [connectionId] })]);
      createBudgetExecutionBindings(db, { proofKey, provider: "anthropic" }).enable({
        connectionId, scopeId: SCOPE, model: MODEL, enabled: true, riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION,
        route, profile: { inputPaddingPercent: 100, maxBodyBytes: 1024, maxCompletionTokens: ANTHROPIC_PILOT_OUTPUT },
      });
      writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), strategy: "priority_order",
        allowColdStart: true, allowedModes: ["budget_manager"], allowMonetarySpend: true });
    }
    let fresh;
    gateway = await createProtectedGateway({ db, conventionalCredentialInventory: inventory, mode: "budget_manager", expectedKeyId: keyId,
      budgetProofKey: proofKey, timeoutMs: 30_000, anthropicManualPilot: true, anthropicFollowupAttemptId: followupAttemptId,
      verifyAnthropicConsole: async input => {
        const evidence = await verify(input);
        fresh = { ...evidence, validUntil: Math.min(evidence.validUntil, inventory.observedAt + 60_000) };
        writeFileSync(join(root, "dispatch-preflight.json"), JSON.stringify({
          ...fresh, expectedReservationNanoUsd: quote(fresh.inputTokenCount), tariffRevision: TARIFF,
        }, null, 2) + "\n", { flag: "wx", mode: 0o600, flush: true });
        return fresh;
      } });
    const response = await gateway.handle(new Request("http://127.0.0.1/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + localKey },
      body: JSON.stringify(anthropicPilotClientBody()),
    }));
    const body = await response.json();
    const attempt = db.get("SELECT id FROM inferenceAttempts WHERE (? IS NULL OR id<>?) ORDER BY rowid DESC LIMIT 1",
      [followupAttemptId ?? null, followupAttemptId ?? null]);
    const commitment = attempt && db.get("SELECT reserved,measured,state FROM budgetCommitments WHERE attemptId=?", [attempt.id]);
    const usage = attempt && db.get("SELECT details FROM inferenceAttemptEvents WHERE attemptId=? AND kind='usage' ORDER BY rowid DESC LIMIT 1", [attempt.id])?.details;
    const receipt = attempt && db.get("SELECT details FROM inferenceAttemptEvents WHERE attemptId=? AND kind='acknowledge' ORDER BY rowid DESC LIMIT 1", [attempt.id])?.details;
    const transportReceipt = receipt ? JSON.parse(receipt).transportReceipt : null;
    const completion = body.choices?.[0];
    const text = typeof completion?.message?.content === "string" ? completion.message.content.trim() : "";
    const functionalOutcome = !response.ok ? "failed" : completion?.finish_reason === "length" ? "truncated"
      : !text ? "empty_text" : text === "OK" ? "expected_text" : "unexpected_text";
    const result = {
      status: response.status, tariffRevision: TARIFF, wireDigest: fresh?.wireDigest ?? null, selectedModel: MODEL, returnedModel: body.model ?? null,
      responseWasOK: functionalOutcome === "expected_text", functionalOutcome, finishReason: completion?.finish_reason ?? null,
      usageCheck: transportReceipt?.usageCheck ?? null,
      errorCode: body.error?.code ?? null, upstreamError: body.error?.upstream ?? null,
      countEstimate: fresh?.inputTokenCount ?? null,
      estimatedNanoUsd: fresh ? quote(fresh.inputTokenCount, false) : null,
      conservativeInput: anthropicPilotInputBound(fresh?.inputTokenCount),
      possibleSubmissions: db.get("SELECT count(*) n FROM inferenceAttempts WHERE dispatchAt IS NOT NULL AND (? IS NULL OR id<>?)",
        [followupAttemptId ?? null, followupAttemptId ?? null]).n,
      commitment: commitment ?? null, measuredUsage: usage ? JSON.parse(usage) : null,
      requestId: transportReceipt?.requestId ?? null,
      budgetReleasedNanoUsd: commitment?.state === "measured"
        ? String(BigInt(commitment.reserved) > BigInt(commitment.measured) ? BigInt(commitment.reserved) - BigInt(commitment.measured) : 0n) : null,
      creditsConsumed: null, providerBilledNanoUsd: null,
    };
    writeFileSync(join(root, "result.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify(result));
    if (!response.ok) process.exitCode = 1;
  } finally {
    try { await gateway?.close(); } finally { db?.close(); }
  }
}

function originalAttempt(db, original) {
  const result = JSON.parse(read(original, "result.json"));
  const preflight = JSON.parse(read(original, "dispatch-preflight.json"));
  const row = db.get(`SELECT attemptId FROM inferenceAttemptEvents WHERE kind='acknowledge'
    AND json_extract(details, '$.transportReceipt.requestId')=?`, [result.requestId]);
  if (!row) throw new Error("anthropic_rejection_receipt_missing");
  return { ...row, result, preflight };
}

async function reconcile(original) {
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { runMigrationOnce } = await import("../src/lib/db/migrate.js");
  const db = await openQuotaPilotWriter(protectedGatewayFile(original), { manageSignals: false });
  try {
    if (db.get("SELECT 1 FROM inferenceCoverageEpochs WHERE closedAt IS NULL LIMIT 1")) {
      throw new Error("anthropic_reconciliation_owner_active");
    }
    await runMigrationOnce(db);
    const result = reconcileAnthropicPilotRejection(db, originalAttempt(db, original));
    const { audit, ...status } = result;
    console.log(JSON.stringify({ ...status, releasedNanoUsd: audit?.releasedNanoUsd ?? null,
      providerReportedCharge: null, requestId: audit?.requestId ?? null,
      ...(audit && { originalUtcDay: audit.day }) }));
    if (result.state !== "released") process.exitCode = 1;
  } finally {
    db.close();
  }
}

async function main() {
  const [command, root, arg, original, ...rest] = process.argv.slice(2);
  if (!root || !isAbsolute(root) || rest.length || !(
      (command === "preflight" || command === "reconcile") && !arg && !original ||
      command === "run" && arg === "--authorize-one-inference" && !original ||
      command === "followup" && arg === "--authorize-one-followup" && original && isAbsolute(original) && original !== root)) {
    throw new Error("anthropic_pilot_invalid_command");
  }
  process.umask(0o077);
  privateGatewayFile(root, true);
  process.env.DATA_DIR = original ? privateGatewayFile(original, true) : root;
  if (command === "reconcile") return reconcile(root);
  if (!existsSync(join(root, "funding-confirmation.json"))) throw new Error("anthropic_funding_confirmation_missing");
  if (!existsSync(join(root, "developer/api-key"))) throw new Error("anthropic_developer_key_missing");
  const approval = JSON.parse(read(root, "funding-confirmation.json"));
  const apiKey = read(root, "developer/api-key").replace(/\r?\n$/, "");
  if (!apiKey) throw new Error("anthropic_pilot_empty_developer_key");
  if (!isAnthropicDeveloperCredential(apiKey)) throw new Error("anthropic_pilot_invalid_developer_key");
  const route = { organizationId: approval.organizationId, workspaceId: approval.workspaceId, revision: "haiku-counted-v1" };
  const verify = createAnthropicPilotVerifier({ approval });
  if (command === "run" || command === "followup") return execute(root, approval, apiKey, route, verify, original);
  const evidence = await verify({ apiKey, model: MODEL, route, wire: JSON.stringify(anthropicPilotWire()) });
  const reservation = quote(evidence.inputTokenCount);
  if (reservation === null || BigInt(reservation) > BigInt(ANTHROPIC_PILOT_DAILY)) {
    throw new Error("anthropic_preflight_budget_insufficient");
  }
  const snapshot = { ...evidence, confirmedAt: approval.confirmedAt, reservationNanoUsd: reservation };
  writeFileSync(join(root, "preflight.json"), JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify({ model: MODEL, countEstimate: evidence.inputTokenCount,
    conservativeInput: anthropicPilotInputBound(evidence.inputTokenCount), reservationNanoUsd: reservation,
    estimatedNanoUsd: quote(evidence.inputTokenCount, false), possibleSubmissions: 0, periodicCollection: false }));
}

main().catch(error => {
  const code = /^anthropic_[a-z0-9_]+$/.test(error?.message) ? error.message : "anthropic_pilot_unavailable";
  console.error(code);
  process.exitCode = 1;
});
