import { createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PROTECTED_TOOL_FIELDS, readProtectedToolHistory, readProtectedTools } from "../openrouter/protectedTools.js";

const FORMAT = "piporouter-gemini-v1";
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, fields) => object(value) && Object.keys(value).every(key => fields.includes(key));
const CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const signature = value => typeof value === "string" && /^[A-Za-z0-9+/_=-]{1,24000}$/.test(value);
const ends = { STOP: "stop", MAX_TOKENS: "length", SAFETY: "content_filter" };

export function historyAffinity(messages) {
  const provider = message => {
    if (message?.reasoning_details?.some?.(detail => detail?.format === FORMAT) ||
        message?.tool_calls?.some?.(call => typeof call?.id === "string" && call.id.startsWith("pr-gemini-"))) return "gemini";
    if (message?.role === "tool" || Object.hasOwn(message ?? {}, "tool_calls") ||
        ["reasoning", "reasoning_content", "reasoning_details", "extra_content"].some(field => Object.hasOwn(message ?? {}, field))) return "openrouter";
    return null;
  };
  // Tool messages are paired with an assistant turn. A Gemini envelope owns
  // the whole transcript, including its plain tool-result messages.
  const turns = messages.filter(item => item?.role !== "tool").map(provider).filter(Boolean);
  if (new Set(turns).size > 1) return "incompatible";
  return turns[0] ?? (messages.some(item => item?.role === "tool") ? "incompatible" : null);
}

function sameArguments(serialized, args) {
  if (typeof serialized !== "string") return false;
  try { return isDeepStrictEqual(JSON.parse(serialized), args); } catch { return false; }
}

function nativeParts(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 64) return null;
  let call, text = "";
  for (const part of parts) {
    if (part?.thoughtSignature !== undefined && !signature(part.thoughtSignature)) return null;
    if (only(part, ["text", "thought", "thoughtSignature"]) && typeof part.text === "string" &&
        (part.thought === undefined || typeof part.thought === "boolean")) {
      if (!part.thought) text += part.text;
    } else if (only(part, ["functionCall", "thoughtSignature"]) && !call && signature(part.thoughtSignature) &&
        only(part.functionCall, ["name", "args", "id"]) && /^[A-Za-z0-9_-]{1,64}$/.test(part.functionCall.name ?? "") &&
        (part.functionCall.args === undefined || object(part.functionCall.args)) &&
        (part.functionCall.id === undefined || (typeof part.functionCall.id === "string" && CALL_ID.test(part.functionCall.id)))) {
      call = part.functionCall;
    } else return null;
  }
  return { text, call };
}

export function createGeminiConversation({ proofKey, connectionId, canonical }) {
  const mac = (payload, revision) => createHmac("sha256", proofKey)
    .update(JSON.stringify([FORMAT, connectionId, canonical, revision, payload])).digest();
  function encode(parts, revision, attemptId) {
    const payload = Buffer.from(JSON.stringify([attemptId, parts])).toString("base64url");
    if (payload.length > 42000 || !revision) return null;
    return payload + "." + mac(payload, revision).toString("hex");
  }
  function decode(details, revision) {
    if (!Array.isArray(details) || details.length !== 1 || !only(details[0], ["type", "format", "data"]) ||
        details[0].type !== "reasoning.encrypted" || details[0].format !== FORMAT ||
        typeof details[0].data !== "string" || !/^[A-Za-z0-9_-]{1,42000}\.[a-f0-9]{64}$/.test(details[0].data) || !revision) return null;
    const [payload, signature] = details[0].data.split(".");
    if (!timingSafeEqual(Buffer.from(signature, "hex"), mac(payload, revision))) return null;
    try {
      const [attemptId, parts] = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      if (!/^[a-f0-9-]{36}$/.test(attemptId ?? "")) return null;
      return nativeParts(parts) ? parts : null;
    } catch { return null; }
  }
  const idFor = envelope => "pr-gemini-" + envelope.slice(-32);

  function prepare(input, route, revision) {
    if (!only(input, ["model", "messages", "max_tokens", "max_completion_tokens", "n", "stream", "reasoning_effort", ...PROTECTED_TOOL_FIELDS]) ||
        input.model !== canonical || (input.n !== undefined && input.n !== 1) || (input.stream !== undefined && input.stream !== false) ||
        !Array.isArray(input.messages) || !input.messages.length || input.messages.length > 128 ||
        (input.max_tokens !== undefined && input.max_completion_tokens !== undefined && input.max_tokens !== input.max_completion_tokens)) return null;
    const output = input.max_completion_tokens ?? input.max_tokens;
    const effort = input.reasoning_effort;
    if (!Number.isSafeInteger(output) || output < 1 || output > 1024 ||
        (effort !== undefined && !route.thinkingLevels?.includes(effort))) return null;
    const tools = readProtectedTools(input, false);
    if (!tools || (tools.names.size > 0 && route.toolCalling !== true) || tools.fields.parallel_tool_calls === true ||
        tools.fields.tools?.some(tool => tool.function.strict === true)) return null;
    const system = [], contents = [], normalized = [];
    let pending = null;
    for (const message of input.messages) {
      if (!object(message)) return null;
      const { role, content, tool_calls: calls, reasoning_details: details } = message;
      if (role === "system") {
        if (contents.length || !only(message, ["role", "content"]) || typeof content !== "string") return null;
        system.push({ text: content });
        continue;
      }
      if (role === "tool") {
        if (!pending || content?.length > 32768 || message.tool_call_id !== pending.id || typeof content !== "string") return null;
        contents.push({ role: "user", parts: [{ functionResponse: { name: pending.name, response: { output: content },
          ...(pending.nativeId && { id: pending.nativeId }) } }] });
        pending = null;
      } else if (pending) return null;
      else if (role === "user" && only(message, ["role", "content"]) && typeof content === "string" && content.length > 0) {
        contents.push({ role: "user", parts: [{ text: content }] });
      } else if (role === "assistant" && only(message, ["role", "content", "reasoning_details", "tool_calls"])) {
        if (details !== undefined) {
          const parts = decode(details, revision);
          const native = nativeParts(parts);
          if (!native || (content ?? "") !== native.text) return null;
          if (native.call) {
            const id = idFor(details[0].data);
            if (!Array.isArray(calls) || calls.length !== 1 || calls[0].id !== id ||
                calls[0].function?.name !== native.call.name ||
                !sameArguments(calls[0].function?.arguments, native.call.args ?? {})) return null;
            pending = { id, name: native.call.name, nativeId: native.call.id };
          } else if (calls !== undefined) return null;
          contents.push({ role: "model", parts });
        } else {
          if (calls !== undefined || typeof content !== "string") return null;
          contents.push({ role: "model", parts: [{ text: content }] });
        }
      } else return null;
      normalized.push(message);
    }
    if (pending || contents[0]?.role !== "user" || contents.at(-1)?.role !== "user" ||
        !readProtectedToolHistory(normalized, tools)) return null;
    const wire = { contents, generationConfig: { maxOutputTokens: output, candidateCount: 1 } };
    if (effort !== undefined) wire.generationConfig.thinkingConfig = { thinkingLevel: effort.toUpperCase() };
    if (system.length) wire.systemInstruction = { parts: system };
    if (tools.names.size) {
      wire.tools = [{ functionDeclarations: tools.fields.tools.map(({ function: fn }) => ({ name: fn.name,
        ...(fn.description !== undefined && { description: fn.description }),
        ...(fn.parameters !== undefined && { parametersJsonSchema: fn.parameters }) })) }];
      const choice = tools.fields.tool_choice;
      wire.toolConfig = { functionCallingConfig: choice === "none" ? { mode: "NONE" }
        : choice === "required" ? { mode: "ANY" }
        : object(choice) ? { mode: "ANY", allowedFunctionNames: [choice.function.name] } : { mode: "AUTO" } };
    }
    return wire;
  }

  function choices(raw, revision, attemptId) {
    const candidate = Array.isArray(raw?.candidates) && raw.candidates.length === 1 ? raw.candidates[0] : null;
    const parts = candidate?.content?.parts;
    const native = nativeParts(parts);
    if (!native || candidate.content.role !== "model" || !Object.hasOwn(ends, candidate.finishReason) ||
        (native.call && candidate.finishReason !== "STOP")) return [];
    const message = { role: "assistant", content: native.text || (native.call ? null : "") };
    if (native.call || parts.some(part => part.thought || part.thoughtSignature)) {
      const data = encode(parts, revision, attemptId);
      if (!data) return [];
      message.reasoning_details = [{ type: "reasoning.encrypted", format: FORMAT, data }];
      if (native.call) message.tool_calls = [{ id: idFor(data), type: "function",
        function: { name: native.call.name, arguments: JSON.stringify(native.call.args ?? {}) } }];
    }
    return [{ index: 0, message, finish_reason: native.call ? "tool_calls" : ends[candidate.finishReason] }];
  }
  return { prepare, choices };
}
