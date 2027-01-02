import { automaticResourceRevision } from "./hermes-dogfood-automatic-policy.mjs";
import { AGENT_ACCESS_VERSION } from "./hermes-dogfood-agent.mjs";
import { startDogfoodEgress } from "./hermes-dogfood-relay.mjs";
import { creditFiles, OPENROUTER_ROUTE, openAiFiles, readSettings } from "./hermes-dogfood-status.mjs";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerHooks } from "node:module";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

const { model, endpoint } = OPENROUTER_ROUTE;
const port = Number(process.env.DOGFOOD_PORT ?? "24146");
const root = process.env.DOGFOOD_DATA ?? "/state/protected";
const state = process.env.DOGFOOD_STATE ?? "/state";
const openAiStore = openAiFiles(state), creditStore = creditFiles(state);
const file = join(root, "db/data.sqlite");
// The same deadline as the OpenAI lanes, below the 105 s container stop.
const SUBMISSION_TIMEOUT_MS = 90_000;
const expectedKeyId = "budget-pilot-local";
const reply = (status, code) => Response.json({ error: { code } }, { status });
/** A lane that only answers with its own refusal. */
const closedLane = (code, lane) => ({ ...lane, handle: () => reply(503, code), inspect: () => reply(503, code) });

const refusal = code => { throw new Error(code); };

/** Which resource owns each automatic conversation of an agent. Only hashes of conversation ids are kept. */
function agentConversations() {
  const file = join(state, "agent-conversations.json"), LIMIT = 1000;
  let owners = new Map();
  try { owners = new Map(JSON.parse(readFileSync(file, "utf8"))); } catch { /* Without it, earlier conversations are refused, never moved. */ }
  return {
    get: id => owners.get(id),
    set(id, owner) {
      const next = new Map(owners);
      next.delete(id);
      next.set(id, owner);
      const saved = [...next].slice(-LIMIT);
      writeFileSync(file + ".new", JSON.stringify(saved), { mode: 0o600 });
      renameSync(file + ".new", file);
      owners = new Map(saved);
    },
  };
}

/** The OpenRouter lane, with its evidence refresh. It opens again after a transient failure or an approved change. */
async function createOpenRouterLane() {
  const { createRetryingLane } = await import("../src/lib/routing/operationalGateway.js");
  const { protectedGatewayFile } = await import("../src/lib/routing/protectedGatewayStore.js");
  const { openQuotaPilotWriter } = await import("../src/lib/quota/openAiQuotaPilot.js");
  const { createProtectedGateway } = await import("../src/lib/routing/protectedGateway.js");
  const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
  const { createOpenRouterEvidenceStore } = await import("../src/lib/openrouter/budgetProvider.js");
  const { createOpenRouterResourceClient } = await import("../src/lib/openrouter/client.js");
  const { createOpenRouterLifecycle, OPENROUTER_LIFECYCLE_JOB } = await import("../src/lib/openrouter/resourceLifecycle.js");
  const { createQuotaScheduler, delayAfterFailure } = await import("../src/lib/quota/scheduler.js");
  let lastReason;
  return createRetryingLane({
    closedCode: "dogfood_recovery_or_configuration_required",
    onChange({ reason }) {
      if (reason !== lastReason && reason && !["starting", "changing", "stopped"].includes(reason)) {
        console.warn("Dogfood protected ingress is closed. Check the private store or recover it offline.");
      }
      lastReason = reason;
    },
    async open() {
      const settings = readSettings(state);
      const db = await openQuotaPilotWriter(protectedGatewayFile(root), { manageSignals:false });
      let gateway, scheduler;
      const close = async options => {
        try { await scheduler?.stop(); await gateway?.close(options); } finally { db.close(); }
      };
      try {
        const proofKey = readFileSync(join(root,"proof-key"));
        const provision = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'").value);
        if (provision.provider !== "openrouter" || provision.model !== model || provision.connectionIds.length !== 1) refusal("route_not_approved");
        const [id] = provision.connectionIds;
        const bindings = createBudgetExecutionBindings(db, { provider:"openrouter", proofKey });
        const zero = binding => binding.route?.endpoint === endpoint && binding.tariff?.priceKind === "standard" &&
          Object.values(binding.tariff.rates).every(rate => rate === "0");
        const current = () => bindings.resolve(id, model, Date.now());
        const binding = current();
        const configuredCount = db.get("SELECT value FROM kv WHERE scope='budgetDailySubmissionLimits' AND key='hermes-dogfood'")?.value;
        if (!zero(binding) || binding.scopeId !== "hermes-dogfood" || binding.profile.maxCompletionTokens !== settings.maxCompletionTokens ||
            !Number.isSafeInteger(settings.dailySubmissionLimit) || settings.dailySubmissionLimit < 1 ||
            JSON.parse(configuredCount ?? "null") !== settings.dailySubmissionLimit) refusal("settings_do_not_match_provisioning");
        // This inventory has no conventional handler or credential store.
        gateway = await createProtectedGateway({ db, conventionalDb:{all:()=>[]}, mode:"budget_manager", expectedKeyId, budgetProofKey:proofKey,
          budgetUnsettledScope:binding.scopeId,
          // An agent request takes longer, and the agent itself answers wrong or simultaneous tool calls.
          ...(settings.agent ? { timeoutMs: SUBMISSION_TIMEOUT_MS, agent: true } : {}) });
        const client = createOpenRouterResourceClient();
        const lifecycle = createOpenRouterLifecycle(db, { proofKey, client });
        const currentLifecycle = lifecycle.status(id);
        if (!currentLifecycle?.enabled || currentLifecycle.intervalMinutes !== settings.discoveryMinutes || currentLifecycle.credentialChanged) {
          if (!lifecycle.configure(id, true, settings.discoveryMinutes)) refusal("discovery_configuration");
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
        scheduler.start();
        return { ...gateway, close };
      } catch (error) {
        await close();
        throw error;
      }
    },
  });
}

async function main() {
  const { createGuardPilotListener } = await import("../src/lib/quota/guardPilotListener.js");
  const command = process.argv[2] ?? "serve";
  if (command === "status") {
    const { readOperationalStatus } = await import("./hermes-dogfood-status.mjs");
    console.log(JSON.stringify(await readOperationalStatus(state, root)));
    return;
  }
  if (command !== "serve" || !Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("configuration");
  const settings = readSettings(state);
  const { openai, openaiCredits } = settings;
  const egress = process.env.DOGFOOD_RELAY === "1" ? await startDogfoodEgress(state) : [];
  const openRouterLane = existsSync(file) ? await createOpenRouterLane() : null;
  await openRouterLane?.start();
  let stopping = false;
  const { createOperationalGateway, misconfiguredLane, SELECTION_PATH, validBodyLimit } = await import("../src/lib/routing/operationalGateway.js");
  const lanes = { openrouter: openRouterLane ? { ...openRouterLane, model: "openrouter/" + model, maxBodyBytes: settings.bodyBytes }
    : closedLane("dogfood_provisioning_required", { model: "openrouter/" + model, maxBodyBytes: settings.bodyBytes }) };
  let openAiLane;
  if (openai && !validBodyLimit(openai.bodyBytes)) lanes.openai = misconfiguredLane({ model: openai.model });
  else if (openai) {
    // Without a provisioned store the lane only answers with its own refusal.
    const provisioned = existsSync(join(openAiStore.root, "db/data.sqlite"));
    const { createOpenAiLane } = await import("./hermes-dogfood-openai.mjs");
    openAiLane = provisioned ? await createOpenAiLane({ ...openAiStore, settings: openai, readSettings: () => readSettings(state).openai }) : null;
    lanes.openai = openAiLane ?? closedLane("openai_daily_provisioning_required", { model: openai.model, maxBodyBytes: openai.bodyBytes });
  }
  let creditsLane;
  if (openaiCredits && !validBodyLimit(openaiCredits.bodyBytes)) lanes["openai-credits"] = misconfiguredLane({ model: openaiCredits.model, forwardAs: "openai" });
  else if (openaiCredits) {
    const provisioned = existsSync(join(creditStore.root, "db/data.sqlite"));
    const { createOpenAiCreditsLane } = await import("./hermes-dogfood-openai.mjs");
    creditsLane = provisioned ? await createOpenAiCreditsLane({ ...creditStore, personalRoot: openAiStore.root, settings: openaiCredits }) : null;
    lanes["openai-credits"] = creditsLane ?? closedLane("openai_credits_provisioning_required",
      { model: openaiCredits.model, maxBodyBytes: openaiCredits.bodyBytes, forwardAs: "openai" });
  }
  const operational = createOperationalGateway(lanes, "openrouter", {
    // Read at each automatic request, so turning it off needs no restart.
    readAutomatic: () => { try { return readSettings(state).automatic ?? null; } catch { return null; } },
    readRevision: name => automaticResourceRevision(state, name, readSettings(state)),
  });
  const { AGENT_PATH, createAgentIngress } = await import("../src/lib/routing/agentIngress.js");
  const labels = JSON.parse(readFileSync(new URL("../src/lib/routing/modelLabels.json", import.meta.url), "utf8"));
  const output = { openrouter: settings, openai, "openai-credits": openaiCredits };
  const agent = createAgentIngress(operational, Object.fromEntries(Object.entries(lanes).map(([name, lane]) =>
    [name, { model: lane.model, label: labels[lane.model], maxCompletionTokens: output[name].maxCompletionTokens }])),
  { conversations: agentConversations(), isApproved: () => { try { return readSettings(state).agent?.version === AGENT_ACCESS_VERSION; } catch { return false; } } });
  const listener = createGuardPilotListener({
    handle: request => stopping ? reply(503,"dogfood_stopped") : new URL(request.url).pathname === AGENT_PATH ? agent.handle(request) : operational.handle(request),
  }, { paths:["/v1/chat/completions", SELECTION_PATH, AGENT_PATH], maxBodyBytes:Math.max(...Object.values(lanes).map(lane => lane.maxBodyBytes)) });
  if (process.env.DOGFOOD_RELAY === "1") {
    const socket = join(state, "ingress.sock");
    rmSync(socket, { force: true });
    await new Promise((resolve,reject) => listener.once("error",reject).listen(socket,resolve));
  } else {
    await new Promise((resolve,reject) => listener.once("error",reject).listen(port,"127.0.0.1",resolve));
  }
  // Closed set of operations for the Dashboard. A failure here never stops the gateway.
  const { startControl } = await import("./hermes-dogfood-control.mjs");
  const control = await startControl({ state, lanes: { openrouter: openRouterLane, openai: openAiLane, "openai-credits": creditsLane } })
    .catch(() => { console.warn("Dashboard operations are unavailable."); return null; });
  console.log("PipoRouter dogfood listening on IPv4 loopback.");
  void openAiLane?.start();
  void creditsLane?.start();
  for (const signal of ["SIGTERM","SIGINT"]) process.once(signal, async () => {
    if (stopping) return;
    stopping = true;
    listener.close();
    control?.close();
    // Each lane drains its accepted work. A failure in one never skips the others.
    const results = await Promise.allSettled([openRouterLane?.close(), openAiLane?.close(), creditsLane?.close()]);
    if (results.some(result => result.status === "rejected")) {
      process.exitCode = 1;
      console.warn("Dogfood shutdown needs offline inspection.");
    }
    for (const relay of egress) relay.close();
    control?.closeAllConnections();
    listener.closeAllConnections();
  });
}

main().catch(() => {
  console.error("Dogfood startup failed.");
  process.exitCode = 1;
});
