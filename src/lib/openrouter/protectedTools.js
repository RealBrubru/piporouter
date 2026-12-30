const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const CALL_ID = /^[\x21-\x7e]{1,160}$/;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, fields) => isObject(value) && Object.keys(value).every(key => fields.includes(key));
const validName = value => typeof value === "string" && NAME.test(value);
const validCallId = value => typeof value === "string" && CALL_ID.test(value);

function validDefinition(tool) {
  const fn = tool?.function;
  return only(tool, ["type", "function"]) && tool.type === "function" &&
    only(fn, ["name", "description", "parameters", "strict"]) && validName(fn.name) &&
    (!Object.hasOwn(fn, "description") || typeof fn.description === "string") &&
    (!Object.hasOwn(fn, "parameters") || isObject(fn.parameters)) &&
    (!Object.hasOwn(fn, "strict") || typeof fn.strict === "boolean");
}

// `agent` is for a client that runs its own tool loop. It answers a wrong tool name, broken arguments or a
// truncated call itself, so those mistakes of the model pass. The envelope is still checked.
function validCall(call, names, position, agent = false) {
  const fn = call?.function;
  if (!only(call, ["id", "type", "function", "index"]) || call.type !== "function" || !validCallId(call.id) ||
      (call.index !== undefined && call.index !== position) ||
      !only(fn, ["name", "arguments"]) || !(agent ? validName(fn.name) : names.has(fn.name)) || typeof fn.arguments !== "string") return false;
  if (agent) return true;
  // Validate the envelope only. Forward the original argument string unchanged.
  try { return isObject(JSON.parse(fn.arguments)); } catch { return false; }
}

const REASONING_PAYLOAD = new Map([
  ["reasoning.summary", "summary"], ["reasoning.encrypted", "data"], ["reasoning.text", "text"],
]);

export function validOpenRouterReasoningDetails(value) {
  return Array.isArray(value) && value.every(detail => {
    const payload = REASONING_PAYLOAD.get(detail?.type);
    return payload !== undefined && only(detail, ["type", "id", "index", "format", payload,
      ...(payload === "text" ? ["signature"] : [])]) &&
      (typeof detail[payload] === "string" || (payload === "text" && detail.text == null)) &&
      (detail.id == null || typeof detail.id === "string") &&
      (detail.index === undefined || (Number.isSafeInteger(detail.index) && detail.index >= 0)) &&
      (detail.format == null || typeof detail.format === "string") &&
      (detail.signature == null || typeof detail.signature === "string");
  });
}

export const PROTECTED_TOOL_FIELDS = ["tools", "tool_choice", "parallel_tool_calls"];

export function readProtectedTools(body, stream) {
  const fields = Object.fromEntries(PROTECTED_TOOL_FIELDS.filter(key => Object.hasOwn(body, key))
    .map(key => [key, body[key]]));
  const { tools, tool_choice: choice, parallel_tool_calls: parallel } = fields;
  if (!Object.keys(fields).length) return { fields, names: new Set(), parameters: [] };
  if (stream || !Array.isArray(tools) || !tools.length || !tools.every(validDefinition)) return null;
  const names = new Set(tools.map(tool => tool.function.name));
  if (names.size !== tools.length || (parallel !== undefined && typeof parallel !== "boolean")) return null;
  if (choice !== undefined && !["none", "auto", "required"].includes(choice) &&
      !(only(choice, ["type", "function"]) && choice.type === "function" &&
        only(choice.function, ["name"]) && names.has(choice.function.name))) return null;
  return { fields, names, parameters: Object.keys(fields) };
}

/** Validate a transcript locally. It is not proof that a past tool ran. */
export function readProtectedToolHistory(messages, tools, { agent = false } = {}) {
  const seen = new Set(), pending = new Set();
  let parallelHistory = false;
  for (const message of messages) {
    if (!isObject(message)) return null;
    if (message.role === "tool") {
      if (!only(message, ["role", "content", "tool_call_id"]) || typeof message.content !== "string" ||
          !pending.delete(message.tool_call_id)) return null;
      continue;
    }
    if (pending.size) return null;
    if (!Object.hasOwn(message, "tool_calls")) continue;
    const calls = message.tool_calls;
    if (message.role !== "assistant" || !Array.isArray(calls) || !calls.length) return null;
    if (calls.length > 1) parallelHistory = true;
    for (const [position, call] of calls.entries()) {
      if (!validCall(call, tools.names, position, agent) || (agent ? pending : seen).has(call.id)) return null;
      seen.add(call.id);
      pending.add(call.id);
    }
  }
  return pending.size ? null : { seen, parallelHistory };
}

/** An agent accepts several calls from an endpoint that cannot be told how many to make. */
export function supportsProtectedTools(observation, tools, history, { agent = false } = {}) {
  const parameters = history.parallelHistory && !agent ? [...tools.parameters, "parallel_tool_calls"] : tools.parameters;
  return parameters.every(parameter => observation.modelParameters?.includes(parameter) &&
    observation.endpoint.parameters.includes(parameter));
}

export function validProtectedToolCompletion(json, wire, { agent = false } = {}) {
  const choices = json?.choices;
  if (Array.isArray(choices) && choices.slice(1).some(choice => choice?.message?.tool_calls != null ||
      choice?.message?.function_call != null || choice?.finish_reason === "tool_calls")) return false;
  const choice = choices?.[0];
  if (wire.tools && (!Array.isArray(choices) || choices.length !== 1 || !isObject(choice) ||
      (choice.index !== undefined && choice.index !== 0) || choice.error != null ||
      choice.message?.role !== "assistant")) return false;
  const calls = choice?.message?.tool_calls;
  const requested = wire.tool_choice;
  if (agent) return calls == null || (Array.isArray(calls) && calls.every((call, position) => validCall(call, null, position, true)));
  const required = requested === "required" || isObject(requested);
  if (choice?.finish_reason !== "tool_calls") {
    return (calls === undefined || calls === null || (Array.isArray(calls) && calls.length === 0)) &&
      choice?.message?.function_call == null && !(required && choice?.finish_reason === "stop");
  }

  const tools = readProtectedTools(wire, wire.stream);
  if (!tools || !tools.names.size || requested === "none" || choice.message.function_call != null || choice.message.refusal != null ||
      (choice.message.content != null && typeof choice.message.content !== "string") ||
      !Array.isArray(calls) || !calls.length || (calls.length > 1 && wire.parallel_tool_calls !== true )) return false;
  const history = readProtectedToolHistory(wire.messages, tools);
  if (!history) return false;
  for (const [position, call] of calls.entries()) {
    if (!validCall(call, tools.names, position) || history.seen.has(call.id) ||
        (isObject(requested) && call.function.name !== requested.function.name)) return false;
    history.seen.add(call.id);
  }
  return true;
}
