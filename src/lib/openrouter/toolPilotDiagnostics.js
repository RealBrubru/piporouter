import { closeSync, openSync, unlinkSync, writeSync } from "node:fs";

const PATH = "/dev/shm/piporouter-tool-pilot.jsonl";
const LIFETIME_MS = 15 * 60_000;
const MAX_RECORDS = 8;
const type = value => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
const types = (object, keys) => Object.fromEntries(keys.map(key => [key, type(object?.[key])]));
const extras = (object, keys) => object && type(object) === "object"
  ? Object.keys(object).filter(key => !keys.includes(key)).length : 0;
const cappedLength = value => Array.isArray(value) ? Math.min(value.length, 100) : null;
const CHOICE = ["index", "error", "message", "finish_reason", "native_finish_reason"];
const MESSAGE = ["role", "content", "tool_calls", "function_call", "reasoning", "reasoning_content", "reasoning_details", "refusal", "annotations"];
const CALL = ["id", "type", "function", "index", "extra_content"];
const FUNCTION = ["name", "arguments"];
const FINISH = ["stop", "tool_calls", "length", "content_filter", "error"];

function argumentShape(value) {
  if (typeof value !== "string") return type(value);
  try { return "json_" + type(JSON.parse(value)); } catch { return "invalid_json"; }
}

export function describeToolPilotEnvelope(json, wire, status) {
  const choice = json?.choices?.[0], message = choice?.message;
  const calls = message?.tool_calls;
  const names = wire.tools.map(tool => tool.function.name);
  const requested = wire.tool_choice?.function?.name;
  const ids = new Set(wire.messages.flatMap(item => (item.tool_calls ?? []).map(call => call.id)));
  return {
    status,
    envelope: type(json),
    choiceCount: cappedLength(json?.choices),
    choice: types(choice, CHOICE),
    otherChoiceFields: extras(choice, CHOICE),
    choiceIndexIsZero: choice?.index === 0,
    finish: FINISH.includes(choice?.finish_reason) ? choice.finish_reason : "other",
    message: types(message, MESSAGE),
    otherMessageFields: extras(message, MESSAGE),
    assistantRole: message?.role === "assistant",
    reasoningDetailCount: cappedLength(message?.reasoning_details),
    callCount: cappedLength(calls),
    calls: Array.isArray(calls) ? calls.slice(0, 4).map((call, position) => {
      const duplicateId = ids.has(call?.id);
      ids.add(call?.id);
      return {
        fields: types(call, CALL),
        otherFields: extras(call, CALL),
        functionType: call?.type === "function",
        indexMatchesPosition: call?.index === position,
        printableId: typeof call?.id === "string" && /^[\x21-\x7e]{1,160}$/.test(call.id),
        duplicateId,
        function: types(call?.function, FUNCTION),
        otherFunctionFields: extras(call?.function, FUNCTION),
        argumentsShape: argumentShape(call?.function?.arguments),
        declaredName: names.includes(call?.function?.name),
        matchesChoice: requested === undefined || requested === call?.function?.name,
      };
    }) : [],
  };
}

// Used only by an explicitly opted-in isolated pilot with its own tmpfs.
export function openToolPilotDiagnostics() {
  const fd = openSync(PATH, "wx", 0o600);
  let closed = false;
  let count = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    try { unlinkSync(PATH); } finally { closeSync(fd); }
  };
  const timer = setTimeout(() => {
    try { close(); } catch { /* The isolated tmpfs also disappears on teardown. */ }
  }, LIFETIME_MS);
  timer.unref();
  return {
    record(json, wire, status) {
      if (closed || count >= MAX_RECORDS) return;
      count++;
      writeSync(fd, JSON.stringify(describeToolPilotEnvelope(json, wire, status)) + "\n");
    },
    close,
  };
}
