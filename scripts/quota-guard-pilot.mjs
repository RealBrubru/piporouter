import { mkdirSync, statSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { registerHooks } from "node:module";

const DAY = 86_400_000;
const organizationId = "pilot-org";
const groupId = "pilot-group";
const routerConnectionId = "7c3d8e8f-eb74-48f6-902b-d512ba882d65";
const localKeyId = "pilot-local";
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
  const availability = command === "availability" && args.length === 1 && ["strict", "cold-start"].includes(args[0]);
  const port = Number(portArg);
  if (!dir || (!["init", "serve"].includes(command) && !availability) ||
      (!availability && args.length && !smartRouter) ||
      (command === "serve" && (!Number.isInteger(port) || port < 1024 || port > 65535))) throw new Error();
  process.umask(0o077);
  const directory = resolve(dir);
  const file = resolve(directory, "db/data.sqlite");
  process.env.DATA_DIR = directory;
  registerHooks({ resolve(specifier, context, next) {
    const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
      : specifier.startsWith("open-sse/") ? "../" + specifier : null;
    if (alias) return next(new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href, context);
    return next(specifier, context);
  } });
  const { guardPilotIsolated, markGuardPilotDirectory } = await import("../src/lib/quota/guardPilotFiles.js");
  if (command === "init") {
    const connectionId = smartRouter ? routerConnectionId : "pilot-connection";
    const input = await readPrivateInput();
    const { openAiOrganizationId, projectId, issuance, model, nominalTokens, localCap, localApiKey,
      inputPaddingPercent, maxBodyBytes, maxCompletionTokens, safetyMargin } = input;
    const profile = { model, inputPaddingPercent, maxBodyBytes, maxCompletionTokens };
    const { isOpenAiGuardProfile } = await import("../src/lib/quota/openAiGuardEstimate.js");
    if (![openAiOrganizationId, projectId].every(safeId) || !isOpenAiGuardProfile(profile) || typeof localApiKey !== "string" || !/^[a-f0-9]{64}$/.test(localApiKey) ||
        issuance?.object !== "organization.project.service_account" || !safeId(issuance.api_key?.id) ||
        typeof issuance.api_key?.value !== "string" || !issuance.api_key.value ||
        !Number.isSafeInteger(nominalTokens) || !Number.isSafeInteger(localCap) || localCap >= nominalTokens || localCap < 1 ||
        !Number.isFinite(safetyMargin) || safetyMargin <= 0 || safetyMargin >= 1 ||
        input.acceptResidualRisk !== true || input.acceptUnknownExternalUse !== true) throw new Error();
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
      quota.putOrganization({ id: organizationId, provider: "openai", externalId: openAiOrganizationId,
        credentialRef: "ref:pilot-collector-disabled", config: { safetyMargin, groups: [{ id: groupId, limit: nominalTokens, models: [model] }] } });
      db.run(`INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt)
        VALUES (?,'openai','apikey',1,?,?,?)`, [connectionId, JSON.stringify({ apiKey: issuance.api_key.value }), timestamp, timestamp]);
      quota.bindConnection({ organizationId, connectionId, projectId, apiKeyId: issuance.api_key.id, validFrom: start });
      const scope = { organizationId, groupId };
      const revision = repository.setGuardPolicy({ ...scope, source: "local_only", localCap: String(localCap),
        zeroAdditionalChargesRequired: false, estimator: profile, maxCollectionAgeMs: 300000, maxObservationTailMs: 60000, maxReportingLagMs: 0 });
      repository.acceptGuardRisk({ ...scope, revision, version: QUOTA_GUARD_RISK_VERSION, accepted: true, externalUnknownAccepted: true });
      repository.protectConnection(connectionId);
      recordOpenAiGuardIssuance(db, { connectionId, projectId, apiKey: issuance.api_key });
      db.run(`INSERT INTO apiKeys(id,key,isActive,createdAt,accessRestricted,accessAllow,connectionPolicy)
        VALUES (?,?,1,?,1,?,?)`, [localKeyId, localApiKey, timestamp, JSON.stringify(["openai/" + model]),
        JSON.stringify({ mode: "restricted", connectionIds: [connectionId] })]);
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
    if (availability) {
      if (!db.get("SELECT 1 FROM providerConnections WHERE id=?", [routerConnectionId])) throw new Error();
      const { readSmartRouterPreferences, writeSmartRouterPreferences } = await import("../src/lib/routing/smartRouterPreferences.js");
      const current = readSmartRouterPreferences(db);
      if (!writeSmartRouterPreferences(db, { ...current, allowColdStart: args[0] === "cold-start" })) throw new Error();
      db.close();
      console.log("Isolated Smart Router availability policy set to " + args[0] + ".");
      return;
    }
    const settings = db.get("SELECT settings FROM quotaGuardPolicies WHERE organizationId=? AND groupId=?", [organizationId, groupId]);
    const profile = JSON.parse(settings.settings).estimator ??
      JSON.parse(db.get("SELECT value FROM kv WHERE scope='quotaGuardPilot' AND key='profile'")?.value ?? "null");
    if (!profile) throw new Error("Guard estimator unavailable");
    // Plain serve can use the same isolated identity for a separately authorized
    // native Guard run. The Smart Router still requires its own explicit flag.
    const connectionId = smartRouter || db.get("SELECT 1 FROM providerConnections WHERE id=?", [routerConnectionId])
      ? routerConnectionId : "pilot-connection";
    const guard = { db, connectionId, model: profile.model, profile, singleSubmission: true };
    if (smartRouter) {
      const { createSmartRouterExecution } = await import("../src/lib/routing/smartRouterExecution.js");
      controller = createSmartRouterExecution({ ...guard, expectedKeyId: localKeyId });
    } else {
      const { createGuardAdmissionController } = await import("../src/lib/quota/guardAdmissionController.js");
      controller = createGuardAdmissionController(guard);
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
