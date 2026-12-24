import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const gemini = "gemini-3.1-flash-lite";
const openrouter = "nvidia/nemotron-3.5-lightning:free";
const endpoint = "nvidia/nvfp4";
const logicalModel = "piporouter/free-text";
const keyId = "multi-provider-live-local";
const caps = { gemini: 3, openrouter: 1 };
const rates = Object.fromEntries(["input", "cachedInput", "cacheWrite", "output", "reasoning"].map(name => [name, "0"]));
const [command, directory, trial, ...extra] = process.argv.slice(2);
const supports = ["init", "preflight", "serve", "status"];
process.umask(0o077);

async function main() {
  if (!directory || extra.length || !supports.includes(command) ||
      (command === "serve" ? !Object.hasOwn(caps, trial ?? "") : trial !== undefined)) throw new Error("invalid_trial_command");
  const root = resolve(directory);
  const { privateGatewayFile, protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  privateGatewayFile(root, true);
  const store = join(root, "store");
  process.env.DATA_DIR = store;
  const read = file => readFileSync(privateGatewayFile(join(root, file)), "utf8").trim();
  const project = JSON.parse(read("project.json")).projectNumber;
  if (typeof project !== "string" || !/^[1-9][0-9]{0,19}$/.test(project)) throw new Error("invalid_project");
  const { createGeminiProjectVerifier } = await import("../src/lib/gemini/projectVerifier.js");
  const verify = createGeminiProjectVerifier({ readToken: () => read("gemini-verifier-token") });
  const routerKeyAvailable = (() => {
    try { return lstatSync(join(root, "openrouter-key")).isFile(); }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  })();
  const { createOpenRouterResourceClient } = await import("../src/lib/openrouter/client.js");
  const { openRouterTokenRates } = await import("../src/lib/modelCatalog/openRouterCatalog.js");
  const { decimalBudgetRate } = await import("../src/lib/budget/budget.js");
  const routerClient = createOpenRouterResourceClient();
  async function checkOpenRouter(apiKey) {
    const data = await routerClient.inspect({ model: openrouter, apiKey });
    const matching = data.endpoints.filter(item => item.tag === endpoint || item.tag?.startsWith(endpoint + "/"));
    const route = matching[0];
    const actual = route && openRouterTokenRates(route);
    const at = Date.now();
    if (!data.model?.exactSelection || !data.model?.textOnly || !data.key?.evidence ||
        matching.length !== 1 || data.endpoints.some(item => !item.tag) || route.tag !== endpoint ||
        route.status !== 0 || !route.providerName || !route.contextLength || !route.maxOutput ||
        !route.parameters.includes("max_tokens") || !route.parameters.includes("reasoning") ||
        !actual || !Object.values(actual).every(value => decimalBudgetRate(value) === 0n) ||
        [data.model.provenance, route.provenance, data.key.evidence].some(fact => fact.observedAt > at || at >= fact.validUntil)) {
      throw new Error("openrouter_route_unverified");
    }
    return data;
  }
  async function preflight() {
    const g = await verify({ apiKey: read("gemini-key"), projectNumber: project, model: gemini });
    let router;
    try {
      router = routerKeyAvailable ? await checkOpenRouter(read("openrouter-key")) : null;
    } catch (error) {
      router = { reason: ["authorization", "rate_limited", "http_error"].includes(error.code) ? error.code : "openrouter_route_unverified" };
    }
    return { gemini: g.reason ? { state: "closed", reason: g.reason } : { state: "verified", model: gemini,
      billing: g.billing, maxOutput: g.model.outputTokenLimit, validUntil: g.validUntil },
    openrouter: router?.model ? { state: "verified", model: openrouter, endpoint,
      maxOutput: router.endpoints.find(item => item.tag === endpoint).maxOutput, validUntil: router.model.provenance.validUntil }
      : { state: "closed", reason: router?.reason ?? "dedicated_key_required" } };
  }

  if (command === "preflight") {
    const result = await preflight();
    console.log(JSON.stringify(result));
    if (Object.values(result).some(item => item.state !== "verified" || item.maxOutput < 1024)) process.exitCode = 1;
    return;
  }
  if (command === "status") {
    const sql = new DatabaseSync(protectedGatewayFile(store), { readOnly: true });
    try {
      const rows = sql.prepare(`SELECT a.provider, a.state, a.outcome, a.dispatchAt, b.state AS settlement, b.reserved, b.measured,
        json_extract(u.details,'$.inputTokens') AS inputTokens, json_extract(u.details,'$.outputTokens') AS outputTokens,
        json_extract(k.details,'$.httpStatus') AS httpStatus, json_extract(k.details,'$.providerReceipt.reportedCostUsd') AS reportedUsd
        FROM inferenceAttempts a LEFT JOIN budgetCommitments b ON b.attemptId=a.id
        LEFT JOIN inferenceAttemptEvents u ON u.attemptId=a.id AND u.kind='usage'
        LEFT JOIN inferenceAttemptEvents k ON k.attemptId=a.id AND k.kind='acknowledge' ORDER BY a.rowid`).all();
      console.log(JSON.stringify({ attempts: rows, possibleSubmissions: rows.filter(row => row.dispatchAt != null).length,
        openEpochs: sql.prepare("SELECT COUNT(*) AS n FROM inferenceCoverageEpochs WHERE closedAt IS NULL").get().n }));
    } finally { sql.close(); }
    return;
  }

  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  if (command === "init") {
    const checked = await preflight();
    if (Object.values(checked).some(item => item.state !== "verified" || item.maxOutput < 1024)) {
      console.log(JSON.stringify(checked));
      throw new Error("preflight_required");
    }
    mkdirSync(store, { mode: 0o700 });
    mkdirSync(join(store, "db"), { mode: 0o700 });
    const proofKey = randomBytes(32);
    writeFileSync(join(store, "proof-key"), proofKey, { flag: "wx" });
    const file = join(store, "db", "data.sqlite");
    const { markGuardPilotDirectory } = await import("../src/lib/quota/guardPilotFiles.js");
    markGuardPilotDirectory(file);
    const db = await openQuotaPilotWriter(file, { manageSignals: false });
    try {
      const { runMigrationOnce } = await import("../src/lib/db/migrate.js");
      const { createBudgetReservationRepository } = await import("../src/lib/db/repos/budgetReservationRepo.js");
      const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
      const { BUDGET_EXECUTION_RISK_VERSION } = await import("../src/lib/budget/budgetExecutionConstants.js");
      const { createGeminiProjectResources } = await import("../src/lib/gemini/projectResources.js");
      const { readSmartRouterPreferences, writeSmartRouterPreferences } = await import("../src/lib/routing/smartRouterPreferences.js");
      await runMigrationOnce(db);
      const repo = createBudgetReservationRepository(db);
      const routes = [];
      for (const [provider, model] of Object.entries({ gemini, openrouter })) {
        const connectionId = randomUUID(), scopeId = "live-validation-" + provider;
        const apiKey = read(provider + "-key");
        const timestamp = new Date().toISOString();
        db.run("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES (?,?,'apikey',1,?,?,?)",
          [connectionId, provider, JSON.stringify({ apiKey }), timestamp, timestamp]);
        repo.savePolicy({ scopeId, revision: "p1", mode: "fixed_daily", currency: "USD", dailyLimit: "1000000",
          monthlyLimit: "10000000", timeZone: "UTC", eligibleWeekdays: [0,1,2,3,4,5,6], zeroAdditionalChargesRequired: false });
        repo.saveTariff({ scopeId, provider, model, revision: "reviewed-free-v1", currency: "USD", priceKind: "standard", rates });
        repo.configureDailySubmissionLimit(scopeId, caps[provider]);
        let route = { endpoint, noByok: true, noPrivateRouting: true, revision: "r1" };
        if (provider === "gemini") {
          const projects = createGeminiProjectResources(db, { proofKey });
          if (!projects.bind(connectionId, project, null)) throw new Error("project_binding_failed");
          const declaration = projects.declare(connectionId, { expectedRevision: null, tier: "free", billingMode: "none",
            validUntil: Date.now() + 86400000, models: [{ model, freeTier: true, nominalLimits: null, projectLimits: null,
              providerDaily: null, earliestShutdown: null,
              tariff: { input: "0", output: "0", cachedInput: null, maxInputTokens: 65536 } }] });
          if (!declaration?.revision) throw new Error("project_declaration_failed");
          route = { projectNumber: project, projectRevision: declaration.revision, revision: "r1",
            conversation: true, toolCalling: true, thinkingLevels: ["medium"] };
        }
        createBudgetExecutionBindings(db, { now: Date.now, proofKey, provider }).enable({ connectionId, scopeId, model, route, enabled: true,
          riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION,
          profile: { inputPaddingPercent: 150, maxBodyBytes: 32768, maxCompletionTokens: 1024 } });
        routes.push({ connectionId, provider, model });
      }
      const key = "pr-protected-" + randomBytes(32).toString("hex");
      db.run("INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy) VALUES (?,?,1,?,1,?,?)",
        [keyId, key, new Date().toISOString(), JSON.stringify([logicalModel, ...routes.map(item => item.provider + "/" + item.model)]),
          JSON.stringify({ mode: "restricted", connectionIds: routes.map(item => item.connectionId) })]);
      if (!writeSmartRouterPreferences(db, { ...readSmartRouterPreferences(db), strategy: "priority_order",
        allowColdStart: true, allowMonetarySpend: true, allowedModes: ["budget_manager"], priorityOrder: routes.map(item => item.connectionId) })) {
        throw new Error("routing_preferences_unavailable");
      }
      db.run("INSERT INTO kv(scope,key,value) VALUES ('budgetExecutionPilot','listener',?)",
        [JSON.stringify({ provider: "multiple", conversations: true, liveValidation: true, logicalModel, routes })]);
      writeFileSync(join(root, "client-key"), key + "\n", { flag: "wx" });
      console.log("Dedicated trial store initialized.");
    } finally { db.close(); }
    return;
  }

  const db = await openQuotaPilotWriter(protectedGatewayFile(store), { manageSignals: false });
  let gateway;
  try {
    const config = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'").value);
    if (config.liveValidation !== true) throw new Error("dedicated_trial_store_required");
    if (db.get("SELECT 1 FROM budgetCommitments WHERE state='dispatch_possible' LIMIT 1")) throw new Error("unresolved_trial");
    const used = db.get("SELECT 1 FROM inferenceAttempts WHERE provider=? AND dispatchAt IS NOT NULL LIMIT 1", [trial]);
    if (used) throw new Error("trial_already_started");
    const proofKey = readFileSync(privateGatewayFile(join(store, "proof-key")));
    const { createOpenRouterEvidenceStore } = await import("../src/lib/openrouter/budgetProvider.js");
    const { createProtectedGateway } = await import("../src/lib/routing/protectedGateway.js");
    const { createGuardPilotListener } = await import("../src/lib/quota/guardPilotListener.js");
    gateway = await createProtectedGateway({ db, conventionalDb: { all: () => [] }, mode: "multi_provider",
      expectedKeyId: keyId, budgetProofKey: proofKey, verifyGeminiProject: verify, trialProvider: trial });
    const router = config.routes.find(item => item.provider === "openrouter");
    const evidence = createOpenRouterEvidenceStore(db, { proofKey });
    const listener = createGuardPilotListener({ async handle(request) {
      if (trial === "openrouter") {
        const apiKey = JSON.parse(db.get("SELECT data FROM providerConnections WHERE id=?", [router.connectionId]).data).apiKey;
        try { await evidence.refresh(router.connectionId, router.model, { inspect: () => checkOpenRouter(apiKey) }, apiKey); }
        catch { return Response.json({ error: { code: "openrouter_preflight_closed" } }, { status: 403 }); }
      }
      return gateway.handle(request);
    } }, { maxBodyBytes: 32768 });
    await new Promise((done, failed) => listener.once("error", failed).listen(join(root, "gateway.sock"), done));
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      listener.close();
      try { await gateway.close(); }
      finally { listener.closeAllConnections(); db.close(); }
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    try { await gateway?.close(); } finally { db.close(); }
    throw error;
  }
}

main().catch(error => {
  const code = /^[a-z][a-z0-9_]{1,48}$/.test(error?.code ?? error?.message ?? "") ? error.code ?? error.message : "trial_unavailable";
  console.error(code);
  process.exitCode = 1;
});
