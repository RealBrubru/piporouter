import { validProtectedGatewayKey } from "../src/lib/routing/protectedGatewayKey.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, statSync, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { registerHooks } from "node:module";

const DAY = 86_400_000;
const organizationId = "pilot-org";
const groupId = "pilot-group";
const routerConnectionId = "7c3d8e8f-eb74-48f6-902b-d512ba882d65";
const localKeyId = "pilot-local";
const fleetKey = "routerFleet";
const safeId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(value) && !/^sk-/i.test(value);

async function readPrivateInput() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function main() {
  const [command, dir, ...args] = process.argv.slice(2);
  const portArg = command === "serve" ? args.shift() : undefined;
  const smartRouter = args.length === 1 && args[0] === "--smart-router";
  const unified = args.length === 1 && args[0] === "--unified";
  const multi = args.length === 1 && args[0] === "--smart-router-multi";
  const availability = command === "availability" && args.length === 1 && ["strict", "cold-start"].includes(args[0]);
  const port = Number(portArg);
  if (!dir || (!["init", "serve"].includes(command) && !availability) ||
      (!availability && args.length && !smartRouter && !multi && !unified) ||
      (command === "serve" && (!Number.isInteger(port) || port < 1024 || port > 65535))) throw new Error();
  process.umask(0o077);
  const directory = resolve(dir);
  const file = resolve(directory, "db/data.sqlite");
  const proofPath = resolve(directory, "budget-proof-key");
  process.env.DATA_DIR = directory;
  registerHooks({ resolve(specifier, context, next) {
    const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
      : specifier.startsWith("open-sse/") ? "../" + specifier : null;
    if (alias) return next(new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href, context);
    return next(specifier, context);
  } });
  const { guardPilotIsolated, markGuardPilotDirectory } = await import("../src/lib/quota/guardPilotFiles.js");
  if (command === "init") {
    const input = await readPrivateInput();
    const { model, localApiKey, inputPaddingPercent, maxBodyBytes, maxCompletionTokens, strategy = "quota_first" } = input;
    const { conversation, reasoningEffort, resumeAfterIdle, credentialInventory, sameDayAdmission, previousUsage } = input;
    const profile = { model, inputPaddingPercent, maxBodyBytes, maxCompletionTokens,
      ...(conversation === undefined ? {} : { conversation }), ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
    const entries = multi || unified ? input.connections : [input];
    const budget = unified ? input.budget : null;
    const budgetEntries = budget?.connections;
    const { BUDGET_EXECUTION_RISK_VERSION } = await import("../src/lib/budget/budgetExecutionConstants.js");
    const validConnection = ({ openAiOrganizationId, projectId, issuance, nominalTokens, localCap, safetyMargin,
      acceptResidualRisk, acceptUnknownExternalUse } = {}) =>
      [openAiOrganizationId, projectId].every(safeId) &&
      issuance?.object === "organization.project.service_account" && safeId(issuance.api_key?.id) &&
      typeof issuance.api_key?.value === "string" && issuance.api_key.value &&
      Number.isSafeInteger(nominalTokens) && Number.isSafeInteger(localCap) && localCap < nominalTokens && localCap > 0 &&
      Number.isFinite(safetyMargin) && safetyMargin > 0 && safetyMargin < 1 &&
      acceptResidualRisk === true && acceptUnknownExternalUse === true;
    const { isOpenAiGuardProfile } = await import("../src/lib/quota/openAiGuardEstimate.js");
    const { OPENAI_SCOPE_CHECK } = await import("../src/lib/quota/openAiProtectedRequest.js");
    if (!isOpenAiGuardProfile(profile) || typeof localApiKey !== "string" || (!/^[a-f0-9]{64}$/.test(localApiKey) && !validProtectedGatewayKey(localApiKey)) ||
        (resumeAfterIdle !== undefined && (typeof resumeAfterIdle !== "boolean" || !multi || input.connections.length !== 1)) ||
        (sameDayAdmission !== undefined && (sameDayAdmission !== true || !resumeAfterIdle ||
          !Number.isSafeInteger(previousUsage?.windowStart) || previousUsage.windowStart < 0 || previousUsage.windowStart % 86_400_000 !== 0 ||
          typeof previousUsage.tokens !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/.test(previousUsage.tokens))) ||
        Boolean(resumeAfterIdle) !== (credentialInventory !== undefined) ||
        (credentialInventory !== undefined && (!Array.isArray(credentialInventory?.storeDigests) ||
          !credentialInventory.storeDigests.length || !credentialInventory.storeDigests.every(store => /^[a-f0-9]{64}$/.test(store)) ||
          !input.connections?.every(entry => entry?.scopeCheck?.method === OPENAI_SCOPE_CHECK &&
            entry.scopeCheck.organizationId === entry.openAiOrganizationId && entry.scopeCheck.projectId === entry.projectId &&
            typeof entry.scopeCheck.serviceAccountId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(entry.scopeCheck.serviceAccountId) &&
            Number.isSafeInteger(entry.scopeCheck.checkedAt) && entry.scopeCheck.checkedAt >= entry.issuance?.api_key?.created_at * 1000 &&
            entry.scopeCheck.checkedAt <= Date.now()))) ||
        !Array.isArray(entries) || (multi && (entries.length < (validProtectedGatewayKey(localApiKey) ? 1 : 2) || entries.length > 8)) ||
        !entries.every(validConnection) ||
        new Set(entries.map(entry => entry.openAiOrganizationId)).size !== entries.length ||
        ((multi || unified) && !["priority_order", "quota_first", "lowest_estimated_cost"].includes(strategy)) ||
        (unified && (entries.length < 1 || !Array.isArray(budgetEntries) || !budgetEntries.length ||
          entries.length + budgetEntries.length > 8 || budget.policy?.zeroAdditionalChargesRequired !== false ||
          (budget.allowTransition !== undefined && typeof budget.allowTransition !== "boolean") ||
          (input.allowColdStart !== undefined && typeof input.allowColdStart !== "boolean") ||
          budgetEntries.some(entry => !entry || ![entry.openAiOrganizationId, entry.projectId].every(safeId) ||
            entry.issuance?.object !== "organization.project.service_account" || !safeId(entry.issuance.api_key?.id) ||
            entry.acceptLiveSpend !== true || entry.acceptanceVersion !== BUDGET_EXECUTION_RISK_VERSION) ||
          new Set([...entries, ...budgetEntries].map(entry => entry.openAiOrganizationId)).size !== entries.length + budgetEntries.length))) {
      throw new Error();
    }
    mkdirSync(directory, { mode: 0o700 });
    mkdirSync(resolve(directory, "db"), { mode: 0o700 });
    markGuardPilotDirectory(file);
    const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
    const { runMigrationOnce } = await import("../src/lib/db/migrate.js");
    const { createQuotaRepository } = await import("../src/lib/db/repos/quotaRepo.js");
    const { createQuotaEnforcementRepository } = await import("../src/lib/db/repos/quotaEnforcementRepo.js");
    const { QUOTA_GUARD_RISK_VERSION } = await import("../src/lib/quota/quotaGuard.js");
    const { recordOpenAiGuardIssuance } = await import("../src/lib/quota/openAiGuardBinding.js");
    const db = await openQuotaPilotWriter(file, { manageSignals: false });
    try {
      await runMigrationOnce(db);
      const quota = createQuotaRepository(db);
      const repository = createQuotaEnforcementRepository(db, { mode: "quota_guard" });
      const start = Date.now();
      const timestamp = new Date(start).toISOString();
      const connectionIds = [];
      for (const [index, entry] of entries.entries()) {
        const { openAiOrganizationId, projectId, issuance, nominalTokens, localCap, safetyMargin } = entry;
        const connectionId = multi || unified ? randomUUID() : smartRouter ? routerConnectionId : "pilot-connection";
        const orgId = multi || unified ? `pilot-org-${index + 1}` : organizationId;
        connectionIds.push(connectionId);
        quota.putOrganization({ id: orgId, provider: "openai", externalId: openAiOrganizationId,
          credentialRef: "ref:pilot-collector-disabled", config: { safetyMargin, groups: [{ id: groupId, limit: nominalTokens, models: [model] }] } });
        db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
          VALUES (?,'openai','apikey',1,?,?,?)`, [connectionId, JSON.stringify({ apiKey: issuance.api_key.value }), timestamp, timestamp]);
        quota.bindConnection({ organizationId: orgId, connectionId, projectId, apiKeyId: issuance.api_key.id, validFrom: start });
        const scope = { organizationId: orgId, groupId };
        const revision = repository.setGuardPolicy({ ...scope, source: "local_only", localCap: String(localCap),
          zeroAdditionalChargesRequired: false, estimator: profile, ...(resumeAfterIdle ? { unresolvedBlocksDispatch: true } : {}), maxCollectionAgeMs: 300000, maxObservationTailMs: 60000, maxReportingLagMs: 0 });
        repository.acceptGuardRisk({ ...scope, revision, version: QUOTA_GUARD_RISK_VERSION, accepted: true, externalUnknownAccepted: true });
        repository.protectConnection(connectionId);
        recordOpenAiGuardIssuance(db, { connectionId, projectId, apiKey: issuance.api_key });
        if (credentialInventory) {
          const { method, checkedAt, serviceAccountId } = entry.scopeCheck;
          db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardOpenAiScopeCheck',?,?)", [connectionId,
            JSON.stringify({ method, checkedAt, serviceAccountId, organizationId: openAiOrganizationId, projectId, apiKeyId: issuance.api_key.id,
              credentialDigest: createHash("sha256").update(issuance.api_key.value).digest("hex") })]);
        }
      }
      const budgetIds = [];
      if (unified) {
        const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
        const { createBudgetReservationRepository } = await import("../src/lib/db/repos/budgetReservationRepo.js");
        const proofKey = randomBytes(32);
        writeFileSync(proofPath, proofKey, { flag: "wx", mode: 0o600 });
        const bindings = createBudgetExecutionBindings(db, { proofKey });
        const ledger = createBudgetReservationRepository(db);
        ledger.savePolicy(budget.policy, { expectedRevision: null });
        ledger.saveTariff({ ...budget.tariff, scopeId: budget.policy.scopeId, provider: "openai", model });
        for (const [index, entry] of budgetEntries.entries()) {
          const { openAiOrganizationId, projectId, issuance } = entry;
          const connectionId = randomUUID(), orgId = `pilot-budget-org-${index + 1}`;
          budgetIds.push(connectionId);
          quota.putOrganization({ id: orgId, provider: "openai", externalId: openAiOrganizationId,
            credentialRef: "ref:pilot-collector-disabled", config: {} });
          db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
            VALUES (?,'openai','apikey',1,?,?,?)`, [connectionId, JSON.stringify({ apiKey: issuance.api_key.value }), timestamp, timestamp]);
          quota.bindConnection({ organizationId: orgId, connectionId, projectId, apiKeyId: issuance.api_key.id, validFrom: start });
          bindings.enable({ connectionId, model, scopeId: budget.policy.scopeId, profile: entry.profile,
            enabled: true, riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION });
          recordOpenAiGuardIssuance(db, { connectionId, projectId, apiKey: issuance.api_key, budgetModel: model });
        }
      }
      const allIds = [...connectionIds, ...budgetIds];
      db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
        VALUES (?,?,1,?,1,?,?)`, [localKeyId, localApiKey, timestamp, JSON.stringify(["openai/" + model]),
        JSON.stringify({ mode: "restricted", connectionIds: allIds })]);
      if (multi || unified) {
        const { readSmartRouterPreferences, writeSmartRouterPreferences } = await import("../src/lib/routing/smartRouterPreferences.js");
        const defaults = readSmartRouterPreferences(db);
        if (!writeSmartRouterPreferences(db, { ...defaults, strategy, priorityOrder: allIds,
          allowedModes: unified ? ["quota_guard", "budget_manager"] : ["quota_guard"], allowMonetarySpend: true,
          allowColdStart: (unified || validProtectedGatewayKey(localApiKey)) && input.allowColdStart === true })) throw new Error();
        db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardPilot',?,?)", [fleetKey, JSON.stringify({ profile, connectionIds, ...(resumeAfterIdle ? { resumeAfterIdle, credentialInventory: { storeDigests: credentialInventory.storeDigests } } : {}), ...(sameDayAdmission ? { sameDayAdmission, previousUsage } : {}), ...(unified ? { budgetConnectionIds: budgetIds,
          allowBudgetTransition: budget.allowTransition === true } : {}) })]);
      }
    } finally {
      db.close();
    }
    console.log("Initialized isolated Quota Guard database.");
    return;
  }
  if (!guardPilotIsolated(file) || !existsSync(file) || (statSync(directory).mode & 0o077)) throw new Error();
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createGuardPilotListener } = await import("../src/lib/quota/guardPilotListener.js");
  const db = await openQuotaPilotWriter(file, { manageSignals: false });
  let controller, server;
  try {
    const fleet = JSON.parse(db.get("SELECT value FROM kv WHERE scope='quotaGuardPilot' AND key=?", [fleetKey])?.value ?? "null");
    if (availability) {
      if (!fleet && !db.get("SELECT 1 FROM providerConnections WHERE id=?", [routerConnectionId])) throw new Error();
      const { readSmartRouterPreferences, writeSmartRouterPreferences } = await import("../src/lib/routing/smartRouterPreferences.js");
      const current = readSmartRouterPreferences(db);
      if (!writeSmartRouterPreferences(db, { ...current, allowColdStart: args[0] === "cold-start" })) throw new Error();
      db.close();
      console.log("Isolated Smart Router availability policy set to " + args[0] + ".");
      return;
    }
    if (Boolean(fleet) !== (multi || unified) || Boolean(fleet?.budgetConnectionIds) !== unified) throw new Error("Select the matching isolated pilot mode");
    const settings = db.get("SELECT settings FROM quotaGuardPolicies WHERE organizationId=? AND groupId=?", [organizationId, groupId]);
    const profile = fleet?.profile ?? (settings && JSON.parse(settings.settings).estimator) ??
      JSON.parse(db.get("SELECT value FROM kv WHERE scope='quotaGuardPilot' AND key='profile'")?.value ?? "null");
    if (!profile) throw new Error("Guard estimator unavailable");
    if (multi && !Array.isArray(fleet.connectionIds)) throw new Error("Guard inventory unavailable");
    const guard = { db, model: profile.model, profile };
    if (unified) {
      const proof = lstatSync(proofPath);
      if (!proof.isFile() || proof.uid !== process.getuid() || (proof.mode & 0o077)) throw new Error();
      const { createUnifiedResourceRouting } = await import("../src/lib/routing/unifiedResourceRouting.js");
      controller = createUnifiedResourceRouting({ ...guard, expectedKeyId: localKeyId,
        guardConnectionIds: fleet.connectionIds, budgetConnectionIds: fleet.budgetConnectionIds,
        budgetProofKey: readFileSync(proofPath), allowBudgetTransition: fleet.allowBudgetTransition });
    } else if (smartRouter || multi) {
      const { createSmartRouterExecution } = await import("../src/lib/routing/smartRouterExecution.js");
      controller = createSmartRouterExecution({ ...guard, expectedKeyId: localKeyId,
        ...(fleet ? { connectionIds: fleet.connectionIds } : { connectionId: routerConnectionId }) });
    } else {
      const { createGuardAdmissionController } = await import("../src/lib/quota/guardAdmissionController.js");
      // Plain serve can still run the separately authorized single-connection baseline.
      const connectionId = db.get("SELECT 1 FROM providerConnections WHERE id=?", [routerConnectionId])
        ? routerConnectionId : "pilot-connection";
      controller = createGuardAdmissionController({ ...guard, connectionId, singleSubmission: true });
    }
    const window = await controller.stage((Math.floor(Date.now() / DAY) + 1) * DAY);
    server = createGuardPilotListener(controller, profile);
    await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    console.log("Listening on IPv4 loopback. Window opens " + new Date(window.start).toISOString());
    const shutdown = async () => {
      server.close();
      try { await controller.close(); db.close(); }
      catch { process.exitCode = 1; }
      server.closeAllConnections();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    try { await controller?.close(); } finally { db.close(); }
    throw error;
  }
}

main().catch(() => {
  console.error("Quota Guard pilot setup failed. Check the private configuration and admission prerequisites.");
  process.exitCode = 1;
});
