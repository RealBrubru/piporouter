import { randomUUID } from "node:crypto";
import { budgetSimulationVerificationKey, getDashboardAuthSession } from "../auth/dashboardSession.js";
import { getAdapter } from "../db/driver.js";
import { createSmartRouterSnapshotAdapter } from "./smartRouterSnapshot.js";
import { planSmartRoute } from "./smartRouter.js";

const KEY = "preferences";
const SCOPE = "smartRouter";
const LIMIT = 100;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MODEL = /^openai\/(?!sk-|gh[pousr]_|github_pat_)[a-z0-9][a-z0-9_.:-]{0,100}$/;
const SECRET = /sk[-_][\w-]+|gh[pousr]_[\w-]+|github_pat_|bearer\s/i;
const strategies = ["priority_order", "quota_first", "lowest_estimated_cost"];
const modes = ["quota_only", "quota_guard", "budget_manager", "observation"];
const defaults = { revision: null, strategy: "priority_order", priorityOrder: [], allowedModes: ["quota_only"],
  allowMonetarySpend: false, zeroAdditionalChargesRequired: false };
const reply = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
const validId = value => typeof value === "string" && UUID.test(value);
const exactFields = (object, keys) => object && typeof object === "object" && !Array.isArray(object) &&
  keys.length === Object.keys(object).length && keys.every(key => Object.hasOwn(object, key));

function preferences(input) {
  if (!exactFields(input, Object.keys(defaults)) || (input.revision !== null && !validId(input.revision)) ||
      !strategies.includes(input.strategy) || typeof input.allowMonetarySpend !== "boolean" ||
      typeof input.zeroAdditionalChargesRequired !== "boolean" || !Array.isArray(input.allowedModes) ||
      !input.allowedModes.every(mode => modes.includes(mode)) || new Set(input.allowedModes).size !== input.allowedModes.length ||
      !Array.isArray(input.priorityOrder) || input.priorityOrder.length > LIMIT ||
      !input.priorityOrder.every(validId) || new Set(input.priorityOrder).size !== input.priorityOrder.length) return null;
  return Object.fromEntries(Object.keys(defaults).map(key => [key, input[key]]));
}

function storedPreferences(db) {
  const row = db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SCOPE, KEY]);
  const current = row ? preferences(JSON.parse(row.value)) : defaults;
  if (!current) throw new Error("Invalid stored Smart Router preferences");
  return current;
}

function options(db) {
  const safeRows = rows => rows.filter(row => validId(row.id)).map(({ id, name }) =>
    ({ id, name: typeof name === "string" && !SECRET.test(name) ? name.trim().slice(0, 80) || null : null }));
  // Labels are administrator-defined. Suppress known credential material
  // before returning labels from either table.
  const label = `CASE WHEN EXISTS (SELECT 1 FROM apiKeys k WHERE k.key<>'' AND instr(item.name,k.key)>0)
    OR EXISTS (SELECT 1 FROM providerConnections c WHERE
      instr(item.name,nullif(json_extract(c.data,'$.apiKey'),''))>0 OR
      instr(item.name,nullif(json_extract(c.data,'$.accessToken'),''))>0)
    THEN NULL ELSE item.name END AS name`;
  const keys = db.all(`SELECT id,${label} FROM apiKeys item WHERE isActive=1 ORDER BY name,id LIMIT ?`, [LIMIT + 1]);
  const connections = db.all(`SELECT id,${label} FROM providerConnections item
    WHERE provider='openai' AND authType='apikey' ORDER BY name,id LIMIT ?`, [LIMIT + 1]);
  return { keys: safeRows(keys.slice(0, LIMIT)), connections: safeRows(connections.slice(0, LIMIT)),
    truncated: keys.length > LIMIT || connections.length > LIMIT };
}

async function jsonBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > 8192) {
      await reader.cancel();
      return null;
    }
    chunks.push(chunk.value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return null; }
}

function sameOrigin(request) {
  const host = request.headers.get("host") ?? new URL(request.url).host;
  const origin = request.headers.get("origin");
  return request.headers.get("x-smart-router-admin") === "1" && request.headers.get("sec-fetch-site") !== "cross-site" &&
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json" &&
    (origin === "https://" + host || origin === "http://" + host);
}

function save(db, input) {
  const next = preferences(input);
  if (!next) return reply({ code: "invalid_router_preferences" }, 400);
  // The predicate makes the update conditional even across separate workers.
  next.revision = randomUUID();
  const result = input.revision === null
    ? db.run("INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO NOTHING", [SCOPE, KEY, JSON.stringify(next)])
    : db.run("UPDATE kv SET value=? WHERE scope=? AND key=? AND json_extract(value,'$.revision')=?",
      [JSON.stringify(next), SCOPE, KEY, input.revision]);
  return result.changes === 1 ? reply({ preferences: next }) : reply({ code: "router_preferences_changed" }, 409);
}

async function simulate(db, input, now, proofKey) {
  if (!exactFields(input, ["action", "keyId", "model", "text", "maxCompletionTokens"]) ||
      !validId(input.keyId) || typeof input.model !== "string" || !MODEL.test(input.model) ||
      typeof input.text !== "string" || !input.text.trim() || Buffer.byteLength(input.text) > 2048 ||
      !Number.isInteger(input.maxCompletionTokens) || input.maxCompletionTokens < 1 || input.maxCompletionTokens > 256) {
    return reply({ code: "invalid_router_simulation" }, 400);
  }
  const key = db.get("SELECT key FROM apiKeys WHERE id=? AND isActive=1", [input.keyId])?.key;
  if (!key) return reply({ code: "local_key_policy_unavailable", dispatch: "not_authorized" }, 404);
  const local = new Request("http://localhost/v1/chat/completions", { method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ model: input.model, messages: [{ role: "user", content: input.text }],
      max_completion_tokens: input.maxCompletionTokens }) });
  const result = await createSmartRouterSnapshotAdapter(db, { now, budgetProofKey: proofKey, includeEconomics: true })
    .read(local, storedPreferences(db), input.keyId);
  if (!result.snapshot) return reply({ code: result.reason, dispatch: "not_authorized" }, 422);
  // Only send the allowlisted plan and diagnostic codes, never its inputs.
  const plan = planSmartRoute(result.snapshot);
  for (const item of plan.considered) {
    const economics = result.economics?.get(item.connectionId);
    if (economics) item.evidence.resourceEconomics = economics;
  }
  return reply({ plan, reason: result.reason, diagnostics: result.diagnostics });
}

export function createSmartRouterAdminApi({ resolveSession = getDashboardAuthSession, read = getAdapter,
  verificationKey = budgetSimulationVerificationKey, now = Date.now } = {}) {
  return async request => {
    try {
      const session = await resolveSession(request.cookies?.get("auth_token")?.value);
      if (session?.authenticated !== true) return reply({ code: "authentication_required" }, 401);
      if (session.oidc || session.saml) return reply({ code: "local_admin_required" }, 403);
      if (request.method === "GET") {
        const db = await read();
        return (db.readTransaction ?? db.transaction).call(db, () => reply({ ...options(db), preferences: storedPreferences(db) }));
      }
      if (request.method !== "POST" || !sameOrigin(request)) return reply({ code: "invalid_router_origin" }, 403);
      const input = await jsonBody(request);
      if (input?.action === "save_preferences") {
        const { action, ...settings } = input;
        return save(await read(), settings);
      }
      if (input?.action === "simulate") return await simulate(await read(), input, now, verificationKey());
      return reply({ code: "invalid_router_input" }, 400);
    } catch {
      return reply({ code: "router_information_unavailable" }, 503);
    }
  };
}
