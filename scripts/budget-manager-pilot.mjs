import { validProtectedGatewayKey } from "../src/lib/routing/protectedGatewayKey.js";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

async function stdin() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) throw new Error("Private input is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const keyId = "budget-pilot-local";
const profileScope = "budgetExecutionPilot";
const profileKey = "listener";

async function main() {
  const [command, directory, argument, ...extra] = process.argv.slice(2);
  const port = Number(argument);
  if (!directory || extra.length || !["init", "serve", "revoke", "refresh", "reconcile", "reconcile-apply", "verify-gemini"].includes(command) ||
      (command === "init" && argument !== undefined) ||
      (command === "serve" && (!Number.isInteger(port) || port < 1024 || port > 65535)) ||
      (["revoke", "refresh", "reconcile", "reconcile-apply", "verify-gemini"].includes(command) && !argument)) throw new Error("Invalid Budget Manager pilot command");
  process.umask(0o077);
  const root = resolve(directory);
  const file = resolve(root, "db/data.sqlite");
  const proofPath = resolve(root, "proof-key");
  process.env.DATA_DIR = root;
  const { claimGuardPilotOwner, guardPilotIsolated, markGuardPilotDirectory } = await import("../src/lib/quota/guardPilotFiles.js");
  const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
  const { readSmartRouterPreferences, writeSmartRouterPreferences, validId } = await import("../src/lib/routing/smartRouterPreferences.js");

  if (command === "init") {
    const { model, localApiKey, policy, tariff, connections, provider = "openai", strategy = "lowest_estimated_cost", allowColdStart = false, geminiProject, credits } = await stdin();
    const { exactOpenRouterModel } = await import("../src/lib/modelCatalog/openRouterCatalog.js");
    const openrouter = provider === "openrouter";
    const gemini = provider === "gemini";
    const { BUDGET_EXECUTION_RISK_VERSION } = await import("../src/lib/budget/budgetExecutionConstants.js");
    const { saveCreditAuthorization, saveCreditIdentity, validCreditAuthorization } = await import("../src/lib/budget/openAiCredits.js");
    if (!["openai", "openrouter", "gemini"].includes(provider) ||
        (openrouter ? !exactOpenRouterModel(model) : typeof model !== "string" || !/^[a-z0-9][a-z0-9_.:-]{0,100}$/.test(model)) ||
        typeof localApiKey !== "string" || (!/^[a-f0-9]{64}$/.test(localApiKey) && !validProtectedGatewayKey(localApiKey)) ||
        (gemini && (!validProtectedGatewayKey(localApiKey) || !geminiProject || connections?.length !== 1 || !allowColdStart)) ||
        (credits !== undefined && (provider !== "openai" || connections?.length !== 1 || !validProtectedGatewayKey(localApiKey) ||
          !validCreditAuthorization(credits?.authorization) || !credits.credentialInventory?.storeDigests?.length ||
          !credits.credentialInventory.storeDigests.every(store => /^[a-f0-9]{64}$/.test(store)))) ||
        typeof allowColdStart !== "boolean" || policy?.zeroAdditionalChargesRequired !== false ||
        !Array.isArray(connections) || !connections.length || connections.length > 8 ||
        connections.some(item => !item || typeof item.providerApiKey !== "string" || !item.providerApiKey.trim() ||
          item.providerApiKey !== item.providerApiKey.trim() ||
          item.acceptanceVersion !== BUDGET_EXECUTION_RISK_VERSION || item.acceptLiveSpend !== true) ||
        new Set(connections.map(item => item.providerApiKey)).size !== connections.length) {
      throw new Error("Invalid dedicated budget policy or live risk acceptance");
    }
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(resolve(root, "db"), { mode: 0o700 });
    markGuardPilotDirectory(file);
    const proofKey = randomBytes(32);
    writeFileSync(proofPath, proofKey, { flag: "wx", mode: 0o600 });
    const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
    const db = await openQuotaPilotWriter(file, { manageSignals: false });
    try {
      const { runMigrationOnce } = await import("../src/lib/db/migrate.js");
      const { createBudgetReservationRepository } = await import("../src/lib/db/repos/budgetReservationRepo.js");
      await runMigrationOnce(db);
      const repo = createBudgetReservationRepository(db);
      const bindings = createBudgetExecutionBindings(db, { proofKey, provider });
      repo.savePolicy(policy, { expectedRevision: null });
      repo.saveTariff({ ...tariff, scopeId: policy.scopeId, provider, model });
      const stamp = new Date().toISOString();
      const ids = [];
      let maxBodyBytes = 0;
      for (const item of connections) {
        const id = randomUUID();
        ids.push(id);
        db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
          VALUES (?,?,'apikey',1,?,?,?)`, [id, provider, JSON.stringify({ apiKey: item.providerApiKey }), stamp, stamp]);
        let route = item.route;
        if (gemini) {
          const { createGeminiProjectResources } = await import("../src/lib/gemini/projectResources.js");
          const projects = createGeminiProjectResources(db, { proofKey });
          const number = geminiProject.projectNumber;
          const binding = projects.bind(id, number, null);
          const evidence = binding && projects.declare(id, geminiProject.declaration);
          if (!evidence?.revision) throw new Error("Gemini declaration required");
          route = { revision: "gemini-pilot-v1", projectNumber: number, projectRevision: evidence.revision };
          repo.configureDailySubmissionLimit(policy.scopeId, 1);
        }
        bindings.enable({ connectionId: id, scopeId: policy.scopeId, model,
          profile: credits ? { ...item.profile, serviceTier: "default" } : item.profile, enabled: true,
          riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION, ...(openrouter || gemini ? { route } : {}) });
        maxBodyBytes = Math.max(maxBodyBytes, item.profile.maxBodyBytes);
        if (credits) {
          saveCreditIdentity(db, id, credits.identity);
          saveCreditAuthorization(db, { connectionId: id, scopeId: policy.scopeId, authorization: credits.authorization });
        }
      }
      db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
        VALUES (?,?,1,?,1,?,?)`, [keyId, localApiKey, stamp, JSON.stringify([provider + "/" + model]),
        JSON.stringify({ mode: "restricted", connectionIds: ids })]);
      if (!writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), strategy, allowColdStart,
        priorityOrder: ids, allowedModes: ["budget_manager"], allowMonetarySpend: true })) throw new Error("Routing consent unavailable");
      db.run("INSERT INTO kv(scope,key,value) VALUES (?,?,?)",
        [profileScope, profileKey, JSON.stringify({ model, connectionIds: ids, maxBodyBytes, ...(provider !== "openai" ? { provider } : {}),
          ...(credits ? { credits: { scopeId: policy.scopeId }, profile: { ...connections[0].profile, model, serviceTier: "default" }, resumeAfterIdle: true,
            credentialInventory: { storeDigests: credits.credentialInventory.storeDigests } } : {}) })]);
      console.log("Initialized private Budget Manager pilot. Connection IDs in priority order: " + ids.join(", "));
    } finally { db.close(); }
    return;
  }

  const ownerOnly = (path, directoryExpected) => {
    const info = lstatSync(path);
    return (directoryExpected ? info.isDirectory() : info.isFile()) && info.uid === process.getuid() && !(info.mode & 0o077);
  };
  if (!existsSync(file) || !guardPilotIsolated(file) || !ownerOnly(root, true) || !ownerOnly(proofPath, false)) {
    throw new Error("Private Budget Manager pilot directory required");
  }
  let db;
  const applyReconciliation = command === "reconcile-apply";
  let releaseOwner;
  if (command === "reconcile") {
    const { DatabaseSync } = await import("node:sqlite");
    const reader = new DatabaseSync(file, { readOnly: true });
    db = {
      get: (sql, parameters = []) => reader.prepare(sql).get(...parameters),
      all: (sql, parameters = []) => reader.prepare(sql).all(...parameters),
      close: () => reader.close(),
    };
  } else {
    const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
    if (applyReconciliation) releaseOwner = claimGuardPilotOwner(file);
    try { db = await openQuotaPilotWriter(file, { manageSignals: false }); }
    catch (error) { releaseOwner?.(); throw error; }
  }
  let execution;
  try {
    const { model, connectionIds, maxBodyBytes, provider = "openai", credits } = JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?",
      [profileScope, profileKey])?.value ?? "null");
    const proofKey = readFileSync(proofPath);
    if (command === "reconcile" || applyReconciliation) {
      if (provider !== "openrouter" || !validId(argument)) throw new Error("Unknown OpenRouter attempt");
      const { reconcileOpenRouterGeneration } = await import("../src/lib/openrouter/generationReconciliation.js");
      const { createOpenRouterResourceClient } = await import("../src/lib/openrouter/client.js");
      const bindings = createBudgetExecutionBindings(db, { proofKey, provider });
      const result = await reconcileOpenRouterGeneration(db, { attemptId: argument, apply: applyReconciliation, readGeneration: async evidence => {
        const { generationId, connectionId, model: attemptModel, bindingRevision, endpoint } = evidence;
        if (model !== attemptModel || !connectionIds.includes(connectionId) ||
            bindings.resolve(connectionId, attemptModel, Date.now()).revision !== bindingRevision) {
          throw new Error("OpenRouter reconciliation scope changed");
        }
        const { apiKey } = JSON.parse(db.get("SELECT data FROM providerConnections WHERE id=?", [connectionId]).data);
        if (!apiKey) throw new Error("OpenRouter reconciliation scope changed");
        const generation = await createOpenRouterResourceClient().generation(generationId, apiKey);
        const current = bindings.resolve(connectionId, attemptModel, Date.now(), apiKey);
        if (current.revision !== bindingRevision || (applyReconciliation && current.route?.endpoint !== endpoint)) {
          throw new Error("OpenRouter reconciliation scope changed");
        }
        return generation;
      } });
      console.log(JSON.stringify(result));
      db.close();
      return;
    }
    if (command === "verify-gemini") {
      if (provider !== "gemini" || !connectionIds.includes(argument)) throw new Error("Unknown Gemini pilot connection");
      const { createGeminiProjectVerifier } = await import("../src/lib/gemini/projectVerifier.js");
      const { privateGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
      const binding = createBudgetExecutionBindings(db, { proofKey, provider }).resolve(argument, model, Date.now());
      if (binding.reason) throw new Error("Gemini consent unavailable");
      const verify = createGeminiProjectVerifier({
        readToken: () => readFileSync(privateGatewayFile(resolve(root, "gemini-verifier-token")), "utf8").trim(),
      });
      const { apiKey } = JSON.parse(db.get("SELECT data FROM providerConnections WHERE id=?", [argument]).data);
      const result = await verify({ apiKey, projectNumber: binding.route.projectNumber, model });
      console.log(JSON.stringify(result.reason ? { state: "unverified", reason: result.reason } : {
        state: "verified", keyType: result.keyType, billing: result.billing, model: result.model.id,
        validUntil: result.validUntil, verifiedRemaining: result.verifiedRemaining,
      }));
      if (result.reason) process.exitCode = 1;
      db.close();
      return;
    }
    if (command === "refresh") {
      if (provider !== "openrouter" || !validId(argument) || !connectionIds.includes(argument)) throw new Error("Unknown OpenRouter pilot connection");
      const { createOpenRouterResourceClient } = await import("../src/lib/openrouter/client.js");
      const { createOpenRouterEvidenceStore } = await import("../src/lib/openrouter/budgetProvider.js");
      const row = db.get("SELECT data FROM providerConnections WHERE id=?", [argument]);
      await createOpenRouterEvidenceStore(db, { proofKey }).refresh(argument, model, createOpenRouterResourceClient(), JSON.parse(row.data).apiKey);
      db.close();
      console.log("OpenRouter resource evidence refreshed. No inference requested.");
      return;
    }
    if (command === "revoke") {
      if (!validId(argument) || !connectionIds.includes(argument)) throw new Error("Unknown pilot connection");
      createBudgetExecutionBindings(db, { proofKey, provider }).revoke(argument, model);
      db.close();
      console.log("Live budget consent revoked. Existing commitments remain recorded.");
      return;
    }
    if (credits) throw new Error("OpenAI credits require the Protected Gateway");
    if (provider === "gemini") throw new Error("Gemini execution requires the isolated Protected Gateway");
    const { createBudgetManagerExecution } = await import("../src/lib/routing/budgetManagerExecution.js");
    const { createGuardPilotListener } = await import("../src/lib/quota/guardPilotListener.js");
    const providerAdapter = provider === "openrouter"
      ? (await import("../src/lib/openrouter/budgetProvider.js")).createOpenRouterBudgetProvider({ db, model, proofKey })
      : undefined;
    execution = createBudgetManagerExecution({ db, proofKey, expectedKeyId: keyId, connectionIds, model, providerAdapter });
    const server = createGuardPilotListener(execution, { maxBodyBytes });
    await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
    console.log("Isolated Budget Manager listening on IPv4 loopback.");
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      server.close();
      try { await execution.close(); }
      catch { process.exitCode = 1; }
      finally { db.close(); server.closeAllConnections(); }
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    try { await execution?.close(); } finally { db.close(); }
    throw error;
  } finally {
    releaseOwner?.();
  }
}

main().catch(() => {
  console.error("Budget Manager pilot setup failed. Check the private policy, tariff, credential, and isolation.");
  process.exitCode = 1;
});
