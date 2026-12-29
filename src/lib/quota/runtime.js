import { getAdapter } from "../db/driver.js";
import { createQuotaRepository } from "../db/repos/quotaRepo.js";
import { createOpenAIQuotaAdapter } from "./openai.js";
import { createQuotaScheduler } from "./scheduler.js";
import { createQuotaSecretResolver } from "./secrets.js";
import { budgetSimulationVerificationKey } from "../auth/dashboardSession.js";
import { createOpenRouterLifecycle, OPENROUTER_LIFECYCLE_JOB } from "../openrouter/resourceLifecycle.js";

import { createCopilotLifecycle, COPILOT_BILLING_JOB } from "../copilot/resourceLifecycle.js";
import { ANTHROPIC_ANALYTICS_JOB, createAnthropicLifecycle } from "../anthropic/resourceLifecycle.js";
import { createGeminiLifecycle, GEMINI_LIFECYCLE_JOB } from "../gemini/resourceLifecycle.js";
import { createMunitoLifecycle, MUNITO_LIFECYCLE_JOB } from "../munito/resourceLifecycle.js";

const state = globalThis[Symbol.for("9router.quotaScheduler")] ??= { starting: null, stop: null, scheduler: null, lifecycle: null };

const runtimePhase = env => !["phase-production-build", "phase-export", "phase-static"].includes(env.NEXT_PHASE);

export function quotaSchedulerEnabled(env = process.env) {
  return env.QUOTA_COLLECTOR_ENABLED === "true" && runtimePhase(env);
}

export const openRouterDiscoveryEnabled = (env = process.env) => env.OPENROUTER_DISCOVERY_ENABLED === "true" && runtimePhase(env);

export const geminiDiscoveryEnabled = (env = process.env) => env.GEMINI_DISCOVERY_ENABLED === "true" && runtimePhase(env);

export const copilotBillingEnabled = (env = process.env) => env.COPILOT_BILLING_ENABLED === "true" && runtimePhase(env);

export const anthropicAnalyticsEnabled = (env = process.env) =>
  env.ANTHROPIC_ANALYTICS_ENABLED === "true" && runtimePhase(env);

export const munitoDiscoveryEnabled = (env = process.env) => env.MUNITO_DISCOVERY_ENABLED === "true" && runtimePhase(env);

export function startQuotaCollector() {
  if (!quotaSchedulerEnabled() && !openRouterDiscoveryEnabled() && !geminiDiscoveryEnabled() && !copilotBillingEnabled() && !anthropicAnalyticsEnabled() && !munitoDiscoveryEnabled()) return;
  if (state.starting) return state.starting;
  state.starting = (async () => {
    const concurrency = Number(process.env.QUOTA_COLLECTOR_CONCURRENCY ?? 2);
    const timeoutMs = Number(process.env.QUOTA_COLLECTOR_TIMEOUT_MS ?? 10_000);
    const resolveCredential = createQuotaSecretResolver({
      directory: process.env.QUOTA_COLLECTOR_SECRETS_DIR,
      allowedRefs: (process.env.QUOTA_COLLECTOR_SECRET_REFS || "").split(",").map(ref => ref.trim()).filter(Boolean),
    });
    const db = await getAdapter();
    const lifecycle = {
      [OPENROUTER_LIFECYCLE_JOB]: { enabled: openRouterDiscoveryEnabled, open: createOpenRouterLifecycle },
      [COPILOT_BILLING_JOB]: { enabled: copilotBillingEnabled, open: createCopilotLifecycle },
      [ANTHROPIC_ANALYTICS_JOB]: { enabled: anthropicAnalyticsEnabled, open: createAnthropicLifecycle },
      [GEMINI_LIFECYCLE_JOB]: { enabled: geminiDiscoveryEnabled, open: createGeminiLifecycle },
      [MUNITO_LIFECYCLE_JOB]: { enabled: munitoDiscoveryEnabled, open: createMunitoLifecycle },
    };
    const getLifecycle = key => lifecycle[key].open(db, { proofKey: budgetSimulationVerificationKey() });
    const scheduler = createQuotaScheduler({
      repository: createQuotaRepository(db),
      adapters: quotaSchedulerEnabled() ? { openai: createOpenAIQuotaAdapter({ resolveCredential, timeoutMs }) } : {},
      additionalJobs: at => Object.keys(lifecycle).flatMap(key => {
        if (!lifecycle[key].enabled()) return [];
        const service = getLifecycle(key);
        const id = service.due(at);
        return id ? [{ key, run: signal => service.collect(id, { signal }) }] : [];
      }),
      enabled: true, concurrency,
      onError: () => console.warn("[Quota Collector] Scheduler operation failed"),
    });

    const onSignal = () => { void stop(); };
    async function stop() {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      await scheduler.stop();
      state.starting = state.stop = state.scheduler = state.lifecycle = null;
    }
    // Abort fetch and sleeps synchronously before existing SQLite signal hooks.
    process.prependOnceListener("SIGINT", onSignal);
    process.prependOnceListener("SIGTERM", onSignal);
    state.stop = stop;
    state.scheduler = scheduler;
    state.lifecycle = getLifecycle;
    scheduler.start();
  })().catch(() => {
    state.starting = null;
    console.warn("[Quota Collector] Initialization failed");
  });
  return state.starting;
}

async function refreshLifecycle(key, enabled, id, focusModel) {
  if (!enabled()) return { state: "disabled" };
  await startQuotaCollector();
  const run = state.scheduler?.runAdditional({ key,
    run: signal => state.lifecycle(key).collect(id, { manual: true, signal, focusModel }) });
  return run ?? { state: state.scheduler ? "busy" : "unavailable" };
}

export const refreshOpenRouterLifecycle = (id, model) =>
  refreshLifecycle(OPENROUTER_LIFECYCLE_JOB, openRouterDiscoveryEnabled, id, model);
export const refreshGeminiLifecycle = id => refreshLifecycle(GEMINI_LIFECYCLE_JOB, geminiDiscoveryEnabled, id);

export const refreshCopilotBilling = id => refreshLifecycle(COPILOT_BILLING_JOB, copilotBillingEnabled, id);

export const refreshAnthropicAnalytics = id => refreshLifecycle(ANTHROPIC_ANALYTICS_JOB, anthropicAnalyticsEnabled, id);

export const refreshMunitoLifecycle = id => refreshLifecycle(MUNITO_LIFECYCLE_JOB, munitoDiscoveryEnabled, id);

export async function stopQuotaCollector() {
  await state.starting;
  await state.stop?.();
}

export function quotaCollectorStartedAt(organizationId, source, resolution) {
  return state.scheduler?.startedAt(organizationId, source, resolution) ?? null;
}
