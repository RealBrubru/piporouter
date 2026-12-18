import { randomUUID } from "node:crypto";

const KEY = "preferences";
const SCOPE = "smartRouter";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const strategies = ["priority_order", "quota_first", "lowest_estimated_cost"];
const modes = ["quota_only", "quota_guard", "budget_manager", "observation"];
const defaults = { revision: null, strategy: "priority_order", priorityOrder: [], allowedModes: ["quota_only"],
  allowMonetarySpend: false, zeroAdditionalChargesRequired: false, allowColdStart: false };
export const validId = value => typeof value === "string" && UUID.test(value);
export const exactFields = (object, keys) => object && typeof object === "object" && !Array.isArray(object) &&
  keys.length === Object.keys(object).length && keys.every(key => Object.hasOwn(object, key));

function preferences(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  input = { allowColdStart: false, ...input };
  if (!exactFields(input, Object.keys(defaults)) || (input.revision !== null && !validId(input.revision)) ||
      !strategies.includes(input.strategy) || typeof input.allowMonetarySpend !== "boolean" ||
      typeof input.allowColdStart !== "boolean" ||
      typeof input.zeroAdditionalChargesRequired !== "boolean" || !Array.isArray(input.allowedModes) ||
      !input.allowedModes.every(mode => modes.includes(mode)) || new Set(input.allowedModes).size !== input.allowedModes.length ||
      !Array.isArray(input.priorityOrder) || input.priorityOrder.length > 100 ||
      !input.priorityOrder.every(validId) || new Set(input.priorityOrder).size !== input.priorityOrder.length) return null;
  return Object.fromEntries(Object.keys(defaults).map(key => [key, input[key]]));
}

export function readSmartRouterPreferences(db) {
  const row = db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SCOPE, KEY]);
  const current = row ? preferences(JSON.parse(row.value)) : { ...defaults };
  if (!current) throw new Error("Invalid stored Smart Router preferences");
  return current;
}

export function writeSmartRouterPreferences(db, input) {
  const next = preferences(input);
  if (!next) return null;
  // The predicate makes the update conditional even across separate workers.
  next.revision = randomUUID();
  const result = input.revision === null
    ? db.run("INSERT INTO kv(scope,key,value) VALUES (?,?,?) ON CONFLICT(scope,key) DO NOTHING", [SCOPE, KEY, JSON.stringify(next)])
    : db.run("UPDATE kv SET value=? WHERE scope=? AND key=? AND json_extract(value,'$.revision')=?",
      [JSON.stringify(next), SCOPE, KEY, input.revision]);
  return result.changes === 1 ? next : false;
}
