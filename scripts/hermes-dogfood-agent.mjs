// Approves, shows or turns off access for a full agent (tools, long history) on the provisioned resources.
// Usage: hermes-dogfood-agent.mjs on|off [--approve]. The gateway must be stopped. USD limits, token caps,
// submission limits and ledgers are not changed.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { owning, provisioned, updateSettings } from "./hermes-dogfood-changes.mjs";
import { OPENROUTER_ROUTE, readSettings } from "./hermes-dogfood-status.mjs";

registerHooks({ resolve(specifier, context, next) {
  const alias = specifier.startsWith("@/") ? "../src/" + specifier.slice(2)
    : specifier.startsWith("open-sse/") ? "../" + specifier : null;
  return next(alias ? new URL(alias.endsWith(".js") ? alias : alias + ".js", import.meta.url).href : specifier, context);
} });

export const AGENT_ACCESS_VERSION = "agent-access-v1";
const RESOURCES = ["openrouter", "openai", "openai-credits"];
const section = (settings, name) => name === "openrouter" ? settings : name === "openai" ? settings.openai : settings.openaiCredits;
const withSection = (settings, name, limits) => name === "openrouter" ? { ...settings, ...limits }
  : name === "openai" ? { ...settings, openai: { ...settings.openai, ...limits } } : { ...settings, openaiCredits: { ...settings.openaiCredits, ...limits } };

/**
 * The limits to write, and the owner's earlier ones. Only this command sets the larger body size, so it
 * shows whether a resource already changed. Repeating a command then keeps what is there, including an
 * output limit that the owner lowered meanwhile.
 */
async function limitsFor(settings, name, on) {
  const { AGENT_BODY_BYTES, AGENT_OUTPUT_TOKENS } = await import("../src/lib/quota/openAiGuardEstimate.js");
  const { bodyBytes, maxCompletionTokens } = section(settings, name), current = { bodyBytes, maxCompletionTokens };
  const original = bodyBytes === AGENT_BODY_BYTES ? settings.agentOriginals?.[name] : current;
  if (!original) throw new Error("original_limits_unavailable");
  return { original, limits: !on ? original : original === current ? { bodyBytes: AGENT_BODY_BYTES, maxCompletionTokens: AGENT_OUTPUT_TOKENS } : current };
}
/** `agentOriginals` exists only while some resource has the larger limits. */
function withOriginal(settings, name, original) {
  const { agentOriginals, ...others } = settings, { [name]: _previous, ...rest } = agentOriginals ?? {};
  const next = original ? { ...rest, [name]: original } : rest;
  return Object.keys(next).length ? { ...others, agentOriginals: next } : others;
}
/** The accepted profile with the new limits. Padding, effort and service tier stay as approved. */
const profileWith = (profile, limits, tools) => {
  const { tools: _tools, ...kept } = profile;
  return { ...kept, maxBodyBytes: limits.bodyBytes, maxCompletionTokens: limits.maxCompletionTokens, ...(tools ? { tools: true } : {}) };
};

async function guardWriter(db, limits, on) {
  const { createQuotaEnforcementRepository } = await import("../src/lib/db/repos/quotaEnforcementRepo.js");
  const { guardRiskVersion } = await import("../src/lib/quota/quotaGuard.js");
  const repository = createQuotaEnforcementRepository(db, { mode: "quota_guard" });
  const rows = db.all("SELECT organizationId,groupId,revision,settings,acceptance FROM quotaGuardPolicies");
  const fleet = JSON.parse(db.get("SELECT value FROM kv WHERE scope='quotaGuardPilot' AND key='routerFleet'")?.value ?? "null");
  if (rows.length !== 1 || !rows[0].acceptance || !fleet?.profile) throw new Error("policy_unsupported");
  const [{ organizationId, groupId, revision, settings, acceptance }] = rows, policy = JSON.parse(settings);
  const next = { ...policy, estimator: profileWith(policy.estimator, limits, on) };
  return () => {
    db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardPolicyHistory',?,?) ON CONFLICT DO NOTHING",
      [revision, JSON.stringify({ settings: policy, acceptance: JSON.parse(acceptance), replacedAt: Date.now() })]);
    const accepted = repository.setGuardPolicy({ organizationId, groupId, ...next, expectedRevision: revision });
    repository.acceptGuardRisk({ organizationId, groupId, revision: accepted, version: guardRiskVersion(next), accepted: true, externalUnknownAccepted: true });
    db.run("UPDATE kv SET value=? WHERE scope='quotaGuardPilot' AND key='routerFleet'",
      [JSON.stringify({ ...fleet, profile: profileWith(fleet.profile, limits, on) })]);
  };
}

async function budgetWriter(state, name, db, limits, on) {
  const { createBudgetExecutionBindings } = await import("../src/lib/budget/budgetSimulationBindings.js");
  const { BUDGET_EXECUTION_RISK_VERSION } = await import("../src/lib/budget/budgetExecutionConstants.js");
  const router = name === "openrouter", listener = JSON.parse(db.get("SELECT value FROM kv WHERE scope='budgetExecutionPilot' AND key='listener'").value);
  const bindings = createBudgetExecutionBindings(db, { ...(router ? { provider: "openrouter" } : {}),
    proofKey: readFileSync(join(state, router ? "protected" : name, "proof-key")) });
  const [connectionId] = listener.connectionIds, { model } = listener;
  const current = bindings.resolve(connectionId, model, Date.now());
  if (listener.connectionIds.length !== 1 || current.reason || (router && current.route?.endpoint !== OPENROUTER_ROUTE.endpoint)) throw new Error("route_not_approved");
  const { model: _model, ...profile } = current.profile;
  return () => {
    bindings.enable({ connectionId, scopeId: current.scopeId, model, enabled: true, riskAccepted: true, acceptanceVersion: BUDGET_EXECUTION_RISK_VERSION,
      profile: profileWith(profile, limits, on && !router), ...(router ? { route: current.route } : {}) });
    db.run("UPDATE kv SET value=? WHERE scope='budgetExecutionPilot' AND key='listener'", [JSON.stringify({ ...listener, maxBodyBytes: limits.bodyBytes,
      ...(listener.profile ? { profile: profileWith(listener.profile, limits, on && !router) } : {}) })]);
  };
}

/** Store and settings of one resource commit together. Repeating the command completes an interrupted one. */
export async function setAgentAccess(state, on) {
  const { writeReservation } = await import("../src/lib/db/repos/reservationTransaction.js");
  const names = RESOURCES.filter(name => provisioned(state, name) && section(readSettings(state), name));
  for (const name of names) {
    const { limits, original } = await limitsFor(readSettings(state), name, on);
    await owning(state, name, async db => {
      const write = name === "openai" ? await guardWriter(db, limits, on) : await budgetWriter(state, name, db, limits, on);
      updateSettings(state, settings => withOriginal(withSection(settings, name, limits), name, on && original), () => writeReservation(db, write));
    });
  }
  // Last, so a partial change never opens the agent ingress.
  updateSettings(state, ({ agent: _previous, ...settings }) => on ? { ...settings, agent: { version: AGENT_ACCESS_VERSION, id: randomUUID(), approvedAt: Date.now() } } : settings);
  return names;
}

const TERMS = `Terms for a full agent, such as your main Hermes, on the protected resources:
- The agent sends its instructions, memory, tool definitions, tool results and files it reads to the selected resource.
- Each request may have up to 256 KB and each answer up to 4096 tokens. Every step of a task is one submission.
- Tools become available on the OpenAI resources, with reasoning off in those requests.
- Daily and monthly limits, token caps, submission limits and ledgers do not change. OpenAI can still charge.
- Automatic selection needs a new approval afterwards: ./manage automatic ... --approve`;

if (import.meta.main) {
  const [choice, approve, ...rest] = process.argv.slice(2);
  try {
    if (!["on", "off"].includes(choice) || rest.length || ![undefined, "--approve"].includes(approve)) throw new Error("usage_agent_on_or_off");
    if (choice === "on") console.log(TERMS);
    if (choice === "on" && !approve) console.log("Nothing was changed. Repeat the command with --approve to accept.");
    else console.log(`Agent access is ${choice} for: ${(await setAgentAccess(process.env.DOGFOOD_STATE ?? "/state", choice === "on")).join(", ")}.`);
  } catch (error) {
    console.error("Agent access not completed: " + (/^[a-z_]{1,80}$/.test(error?.message) ? error.message : "check the private stores") + ". It is safe to repeat the command.");
    process.exitCode = 1;
  }
}
