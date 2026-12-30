import { automaticResourceRevision } from "./hermes-dogfood-automatic-policy.mjs";
import { startDogfoodEgress } from "./hermes-dogfood-relay.mjs";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const model = "nvidia/nemotron-3.5-lightning:free";
const endpoint = "nvidia/nvfp4";
const port = Number(process.env.DOGFOOD_PORT ?? "24146");
const root = process.env.DOGFOOD_DATA ?? "/state/protected";
const state = process.env.DOGFOOD_STATE ?? "/state";
const manifestName = join(state, "settings.json");
const openAiFiles = { root: join(state, "openai"), inventoryFile: join(state, "conventional-inventory.json"),
  admissionFile: join(state, "openai-admission.json") };
const creditFiles = { root: join(state, "openai-credits"), inventoryFile: openAiFiles.inventoryFile,
  admissionFile: join(state, "openai-credits-admission.json") };
const file = join(root, "db/data.sqlite");
const expectedKeyId = "budget-pilot-local";
const reply = (status, code) => Response.json({ error: { code } }, { status });
/** A lane that only answers with its own refusal. */
const closedLane = (code, lane) => ({ ...lane, handle: () => reply(503, code), inspect: () => reply(503, code) });

/** What can be used now and what automatic selection would do, from the same evidence as each lane's status. */
async function summarizeResources(settings, reasons) {
  const { automaticOrder } = await import("../src/lib/routing/operationalGateway.js");
  const models = { openrouter: "openrouter/" + model, ...(settings.openai ? { openai: settings.openai.model } : {}),
    ...(settings.openaiCredits ? { "openai-credits": settings.openaiCredits.model } : {}) };
  const resources = Object.entries(models).map(([resource, name]) => ({ resource, model: name,
    available: reasons[resource] === null, reason: reasons[resource] }));
  const approved = automaticOrder(settings.automatic, Object.fromEntries(resources.map(item => [item.resource, item])));
  const order = approved?.filter(name => {
    try { return automaticResourceRevision(state, name, settings) === settings.automatic.revisions[name]; }
    catch { return false; }
  });
  const current = order?.length ? order : null;
  return { resources, automatic: { state: current ? "approved" : settings.automatic ? "approval_required" : "off", order: current,
    next: current?.find(name => reasons[name] === null) ?? null } };
}
const laneReason = status => status.admission === "open" ? null : status.admission.replace(/^closed: /, "");

async function main() {
  const { createGuardPilotListener } = await import("../src/lib/quota/guardPilotListener.js");
  const settings = JSON.parse(readFileSync(manifestName, "utf8"));
  const { openai, openaiCredits, automatic: _automatic, ...openRouterSettings } = settings;
  const command = process.argv[2] ?? "serve";
  if (command === "status") {
    const { readOpenAiCreditsStatus, readOpenAiStatus } = await import("./hermes-dogfood-openai.mjs");
    // An unreadable OpenAI store must not hide the OpenRouter diagnostics.
    const openAiStatus = openai ? { openai: await readOpenAiStatus({ ...openAiFiles, settings: openai })
      .catch(() => ({ model: openai.model, admission: "closed: status unavailable" })) } : {};
    if (openaiCredits) openAiStatus.openaiCredits = await readOpenAiCreditsStatus({ ...creditFiles, settings: openaiCredits })
      .catch(() => ({ model: openaiCredits.model, admission: "closed: status unavailable" }));
    const summarize = openrouter => summarizeResources(settings, { openrouter,
      ...(openai ? { openai: laneReason(openAiStatus.openai) } : {}),
      ...(openaiCredits ? { "openai-credits": laneReason(openAiStatus.openaiCredits) } : {}) });
    if (!existsSync(file)) {
      console.log(JSON.stringify({ state:"provisioning_required", ...await summarize("provisioning_required"),
        model, endpoint, ...openRouterSettings, ...openAiStatus }));
      return;
    }
    const { DatabaseSync } = await import("node:sqlite");
    const reader = new DatabaseSync(file, { readOnly:true });
    const all = (sql, ...params) => reader.prepare(sql).all(...params);
    try {
      const policy = all("SELECT configuration FROM budgetPolicies ORDER BY sequence DESC LIMIT 1")[0];
      const collections = all("SELECT json_extract(value,'$.lastAttempt.code') AS result, json_extract(value,'$.lastSuccess') AS lastSuccess, json_extract(value,'$.nextAt') AS nextAt FROM kv WHERE scope='openRouterLifecycleState'");
      const evidence = all(`SELECT json_extract(value,'$.payload.model.provenance.validUntil') AS validUntil
        FROM kv WHERE scope='openRouterResourceEvidence'`);
      const day = new Date().toISOString().slice(0, 10);
      const count = all("SELECT value FROM kv WHERE scope='budgetDailySubmissionLimits' AND key='hermes-dogfood'")[0];
      const submissions = { day, limit: count ? JSON.parse(count.value) : null,
        used: all("SELECT COUNT(*) AS used FROM budgetCommitments WHERE scopeId='hermes-dogfood' AND day=? AND barrierEventId IS NOT NULL", day)[0].used };
      const refresh = all("SELECT json_extract(value,'$.payload.state') AS state FROM kv WHERE scope='openRouterResourceRefreshStatus'");
      const latest = all(`SELECT a.outcome, a.dispatchAt, b.state AS settlement, b.reserved, b.measured,
        json_extract(ack.details,'$.httpStatus') AS upstreamStatus,
        json_extract(receipt.details,'$.providerReceipt.reportedCostUsd') AS reportedUsd,
        json_extract(used.details,'$.inputTokens') AS inputTokens,
        json_extract(used.details,'$.outputTokens') AS outputTokens
        FROM budgetCommitments b JOIN inferenceAttempts a ON a.id=b.attemptId
        LEFT JOIN inferenceAttemptEvents ack ON ack.attemptId=a.id AND ack.kind='acknowledge'
        LEFT JOIN inferenceAttemptEvents receipt ON receipt.rowid=(SELECT rowid FROM inferenceAttemptEvents WHERE attemptId=a.id
          AND json_extract(details,'$.providerReceipt.generationId') IS NOT NULL ORDER BY version DESC LIMIT 1)
        LEFT JOIN inferenceAttemptEvents used ON used.rowid=(SELECT rowid FROM inferenceAttemptEvents WHERE attemptId=a.id AND kind='usage' ORDER BY version DESC LIMIT 1)
        ORDER BY b.createdAt DESC LIMIT 10`);
      const ownerMarker = existsSync(join(root,"db/.quota-guard-owner"));
      const { count: unsettled } = all("SELECT COUNT(*) AS count FROM budgetCommitments WHERE state='dispatch_possible'")[0];
      const current = evidence.length > 0 && evidence.every(row => row.validUntil > Date.now());
      const reason = !ownerMarker ? "not_running" : unsettled ? "unresolved_submission"
        : submissions.limit === null || submissions.used >= submissions.limit ? "daily_submission_limit_reached"
        : refresh[0]?.state === "rate_limited" && !current ? "openrouter_rate_limited" : !current ? "openrouter_evidence_expired" : null;
      console.log(JSON.stringify({ ...await summarize(reason), model, endpoint, ...openRouterSettings, ...openAiStatus, policy: policy ? JSON.parse(policy.configuration) : null,
        ownerMarker,
        openEpochs:all("SELECT COUNT(*) AS count FROM inferenceCoverageEpochs WHERE closedAt IS NULL")[0].count,
        unsettled,
        catalog:collections, executionEvidence:evidence, executionRefresh:refresh, submissions, latest }));
    } finally { reader.close(); }
    return;
  }
  if (command !== "serve" || !Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("configuration");
  const egress = process.env.DOGFOOD_RELAY === "1" ? await startDogfoodEgress(state) : [];
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createProtectedGateway } = await import("../src/lib/routing/protectedGateway.js");
  const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
  const { createOpenRouterEvidenceStore } = await import("../src/lib/openrouter/budgetProvider.js");
  const { createOpenRouterResourceClient } = await import("../src/lib/openrouter/client.js");
  const { createOpenRouterLifecycle, OPENROUTER_LIFECYCLE_JOB } = await import("../src/lib/openrouter/resourceLifecycle.js");
  const { createQuotaScheduler, delayAfterFailure } = await import("../src/lib/quota/scheduler.js");

  let db, gateway, scheduler, ready = "dogfood_provisioning_required";
  let stopping = false;
  if (existsSync(file)) {
    ready = "dogfood_recovery_or_configuration_required";
    try {
      db = await openQuotaPilotWriter(protectedGatewayFile(root), { manageSignals:false });
      const proofKey = readFileSync(join(root,"proof-key"));
      const provision = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'").value);
      if (provision.provider !== "openrouter" || provision.model !== model || provision.connectionIds.length !== 1) throw new Error();
      const [id] = provision.connectionIds;
      const bindings = createBudgetExecutionBindings(db, { provider:"openrouter", proofKey });
      const zero = binding => binding.route?.endpoint === endpoint && binding.tariff?.priceKind === "standard" &&
        Object.values(binding.tariff.rates).every(rate => rate === "0");
      const current = () => bindings.resolve(id, model, Date.now());
      const binding = current();
      const configuredCount = db.get("SELECT value FROM kv WHERE scope='budgetDailySubmissionLimits' AND key='hermes-dogfood'")?.value;
      if (!zero(binding) || binding.scopeId !== "hermes-dogfood" || binding.profile.maxCompletionTokens !== settings.maxCompletionTokens ||
          !Number.isSafeInteger(settings.dailySubmissionLimit) || settings.dailySubmissionLimit < 1 ||
          JSON.parse(configuredCount ?? "null") !== settings.dailySubmissionLimit) throw new Error("unapproved economics or capacity");
      // This inventory has no conventional handler or credential store.
      gateway = await createProtectedGateway({ db, conventionalDb:{all:()=>[]}, mode:"budget_manager", expectedKeyId, budgetProofKey:proofKey,
        budgetUnsettledScope:binding.scopeId });
      const client = createOpenRouterResourceClient();
      const lifecycle = createOpenRouterLifecycle(db, { proofKey, client });
      const currentLifecycle = lifecycle.status(id);
      if (!currentLifecycle?.enabled || currentLifecycle.intervalMinutes !== settings.discoveryMinutes || currentLifecycle.credentialChanged) {
        if (!lifecycle.configure(id, true, settings.discoveryMinutes)) throw new Error("discovery configuration");
      }
      let nextEvidence = 0, failures = 0;
      const store = createOpenRouterEvidenceStore(db, { proofKey });
      scheduler = createQuotaScheduler({ enabled:true, concurrency:1, pollMs:1000,
        repository:{listOrganizations:()=>[]}, adapters:{},
        onError:()=>console.warn("Dogfood discovery job failed."),
        additionalJobs(at) {
          if (!zero(current())) return [];
          const jobs = [];
          if (at >= nextEvidence) jobs.push({ key:"openrouter:dogfood-exact-evidence", run:async signal => {
            try {
              const row = db.get("SELECT data FROM providerConnections WHERE id=?", [id]);
              const apiKey = JSON.parse(row.data).apiKey;
              await store.refresh(id, model, { inspect:async args => {
                signal.throwIfAborted();
                const result = await client.inspect(args);
                signal.throwIfAborted();
                return result;
              } }, apiKey);
              failures = 0;
              nextEvidence = Date.now() + 40_000;
            } catch (error) {
              failures = Math.min(16,failures + 1);
              nextEvidence = Date.now() + delayAfterFailure(error,failures);
              if (!signal.aborted) console.warn("Exact OpenRouter evidence refresh unavailable.");
            }
          } });
          if (lifecycle.due(at) === id) jobs.push({ key:OPENROUTER_LIFECYCLE_JOB,
            run:signal => lifecycle.collect(id, { signal, focusModel:model }) });
          return jobs;
        } });
      ready = null;
      scheduler.start();
    } catch {
      await scheduler?.stop();
      await gateway?.close();
      db?.close();
      scheduler = gateway = db = null;
      console.warn("Dogfood protected ingress is closed. Check the private store or recover it offline.");
    }
  }
  const { createOperationalGateway, misconfiguredLane, SELECTION_PATH, validBodyLimit } = await import("../src/lib/routing/operationalGateway.js");
  const lanes = { openrouter: { model: "openrouter/" + model, maxBodyBytes: settings.bodyBytes,
    handle: (request, isApproved) => gateway ? gateway.handle(request, isApproved) : reply(503,ready),
    inspect: request => gateway ? gateway.inspect(request) : reply(503,ready) } };
  let openAiLane;
  if (openai && !validBodyLimit(openai.bodyBytes)) lanes.openai = misconfiguredLane({ model: openai.model });
  else if (openai) {
    // Without a provisioned store the lane only answers with its own refusal.
    const provisioned = existsSync(join(openAiFiles.root, "db/data.sqlite"));
    const { createOpenAiLane } = await import("./hermes-dogfood-openai.mjs");
    openAiLane = provisioned ? await createOpenAiLane({ ...openAiFiles, settings: openai }) : null;
    lanes.openai = openAiLane ?? closedLane("openai_daily_provisioning_required", { model: openai.model, maxBodyBytes: openai.bodyBytes });
  }
  let creditsLane;
  if (openaiCredits && !validBodyLimit(openaiCredits.bodyBytes)) lanes["openai-credits"] = misconfiguredLane({ model: openaiCredits.model, forwardAs: "openai" });
  else if (openaiCredits) {
    const provisioned = existsSync(join(creditFiles.root, "db/data.sqlite"));
    const { createOpenAiCreditsLane } = await import("./hermes-dogfood-openai.mjs");
    creditsLane = provisioned ? await createOpenAiCreditsLane({ ...creditFiles, personalRoot: openAiFiles.root, settings: openaiCredits }) : null;
    lanes["openai-credits"] = creditsLane ?? closedLane("openai_credits_provisioning_required",
      { model: openaiCredits.model, maxBodyBytes: openaiCredits.bodyBytes, forwardAs: "openai" });
  }
  const operational = createOperationalGateway(lanes, "openrouter", {
    // Read at each automatic request, so turning it off needs no restart.
    readAutomatic: () => { try { return JSON.parse(readFileSync(manifestName, "utf8")).automatic ?? null; } catch { return null; } },
    readRevision: name => automaticResourceRevision(state, name, JSON.parse(readFileSync(manifestName, "utf8"))),
  });
  const listener = createGuardPilotListener({
    handle: request => stopping ? reply(503,"dogfood_stopped") : operational.handle(request),
  }, { paths:["/v1/chat/completions", SELECTION_PATH], maxBodyBytes:Math.max(...Object.values(lanes).map(lane => lane.maxBodyBytes)) });
  if (process.env.DOGFOOD_RELAY === "1") {
    const socket = join(state, "ingress.sock");
    rmSync(socket, { force: true });
    await new Promise((resolve,reject) => listener.once("error",reject).listen(socket,resolve));
  } else {
    await new Promise((resolve,reject) => listener.once("error",reject).listen(port,"127.0.0.1",resolve));
  }
  console.log("PipoRouter dogfood listening on IPv4 loopback.");
  void openAiLane?.start();
  void creditsLane?.start();
  for (const signal of ["SIGTERM","SIGINT"]) process.once(signal, async () => {
    if (stopping) return;
    stopping = true;
    listener.close();
    // Each lane drains its accepted work. A failure in one never skips the other.
    const lane = Promise.allSettled([openAiLane?.close(), creditsLane?.close()])
      .then(results => results.every(result => result.status === "fulfilled"));
    try {
      await scheduler?.stop();
      await gateway?.close();
      if (!await lane) throw new Error("openai lane");
    } catch {
      await lane;
      process.exitCode = 1;
      console.warn("Dogfood shutdown needs offline inspection.");
    } finally {
      db?.close();
      for (const relay of egress) relay.close();
      listener.closeAllConnections();
    }
  });
}

main().catch(() => {
  console.error("Dogfood startup failed.");
  process.exitCode = 1;
});
