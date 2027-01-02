import { createHash } from "node:crypto";
import { observeDispatch } from "./dispatchScope.js";
import { AUTOMATIC_BINDING_HEADER, AUTOMATIC_MODEL, SELECTION_PATH } from "./operationalGateway.js";

/** A full agent (tools, long history, streaming client) on the same protected lanes. */
export const AGENT_PATH = "/agent/v1/chat/completions";
/** Opaque conversation id chosen by the client. Automatic selection needs it. */
export const CONVERSATION_HEADER = "x-piporouter-conversation";
/** Request fields that this ingress replaced, so nothing is dropped silently. */
export const ADJUSTED_HEADER = "x-piporouter-adjusted";
const CONVERSATION = /^[\x21-\x7e]{1,200}$/;
const FIELDS = new Set(["model", "messages", "tools", "tool_choice", "parallel_tool_calls", "max_tokens", "max_completion_tokens",
  "stream", "stream_options", "reasoning_effort", "temperature", "top_p", "n"]);
const REASONING = ["reasoning", "reasoning_content", "reasoning_details"];
// Hermes shortens the conversation on 413 instead of giving up.
const TOO_LARGE = new Set(["guard_pilot_body_too_large", "openrouter_context_unavailable", "budget_manager_estimate_unavailable"]);

const MESSAGES = {
  unresolved_submission: "An earlier submission has an unknown result, so this resource is paused. Run ./manage status. For OpenAI, review it with ./manage resolve.",
  automatic_conversation_bound: "Automatic selection starts only in a new conversation. Use /new, or choose a resource by name.",
  automatic_routing_not_approved: "Automatic selection is not approved for this resource, or its approval changed. Run ./manage automatic, then start with /new.",
  no_automatic_resource: "No approved resource can take this message now.",
  agent_conversation_required: "Automatic selection needs the conversation header. Set session_affinity_header in the Hermes provider.",
  agent_content_unsupported: "These resources accept text only. Remove images and other attachments.",
  guard_pilot_body_too_large: "Payload too large: the conversation is above the approved request size.",
  openrouter_context_unavailable: "Payload too large: the conversation is above the approved size or the model's context.",
  daily_submission_limit_reached: "The daily submission limit of this resource is used up. It can be changed in the Dashboard.",
  quota_exhausted: "The local token cap cannot cover this turn. It can be changed in the Dashboard.",
  shared_allowance_exhausted: "The organization's estimated daily allowance cannot cover this turn.",
  shared_usage_unavailable: "There is no recent usage report of the organization. Try again in a few minutes.",
};
const PERIOD = /^(daily|monthly)_limit_reached$|^exceeds_(daily|monthly)_capacity$/;

const reply = (status, error) => Response.json({ error: { ...error, type: "piporouter_refusal" } },
  { status, headers: { "cache-control": "no-store", "x-should-retry": "false" } });
/** Only for a request that did not pass the dispatch barrier. */
function refusal(status, code, extra = {}) {
  const cause = MESSAGES[code] ?? (PERIOD.test(code) ? "The local USD limit of this resource cannot cover this turn." : "PipoRouter refused this turn.");
  return reply(status, { ...extra, code, message: `${cause} Nothing was sent. (${code})` });
}
/**
 * After a possible dispatch. An agent repeats a turn on 408, 413, 429 and 5xx, and also on a 400 whose
 * code or text names a limit or the context. So the status, code and text are fixed, and nothing that
 * the provider wrote is copied.
 */
const notRepeated = upstream => reply(400, { code: "submission_not_repeated",
  message: `This turn may have reached the provider${upstream ? `, which answered HTTP ${upstream}` : " and no usable answer arrived"}. PipoRouter will not repeat it. Run ./manage status. (submission_not_repeated)` });

function textOf(content) {
  if (!Array.isArray(content)) return content;
  return content.every(part => part?.type === "text" && typeof part.text === "string") ? content.map(part => part.text).join("\n") : undefined;
}

/** The lane's own request, or `{ refusal }`. Admission still validates the result in full. */
export function adaptAgentRequest(input, name, maxCompletionTokens) {
  if (!input || typeof input !== "object" || Array.isArray(input) || !Array.isArray(input.messages)) return { refusal: "agent_request_invalid" };
  const unknown = Object.keys(input).find(key => !FIELDS.has(key));
  if (unknown || ![undefined, 1].includes(input.n)) return { refusal: "agent_field_unsupported", field: unknown ?? "n" };
  const openAi = name !== "openrouter", adjusted = [];
  const { max_tokens: legacy, stream: _stream, stream_options: _options, reasoning_effort: effort, temperature, top_p: topP, tools, n: _n, ...body } = input;
  const wanted = body.max_completion_tokens ?? legacy;
  if (wanted !== undefined && (!Number.isSafeInteger(wanted) || wanted < 1)) return { refusal: "agent_request_invalid" };
  if (wanted === undefined || wanted > maxCompletionTokens) adjusted.push("max_completion_tokens");
  body.max_completion_tokens = Math.min(wanted ?? maxCompletionTokens, maxCompletionTokens);
  if (temperature !== undefined) adjusted.push("temperature");
  if (topP !== undefined) adjusted.push("top_p");
  // The OpenAI lanes own the effort, which is part of their approved profile.
  if (effort !== undefined) { if (openAi) adjusted.push("reasoning_effort"); else body.reasoning_effort = effort; }
  if (Array.isArray(tools) && !tools.length) { delete body.tool_choice; delete body.parallel_tool_calls; }
  else if (tools !== undefined) body.tools = tools;
  let droppedReasoning = false;
  const messages = [];
  for (const message of input.messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return { refusal: "agent_request_invalid" };
    const next = { ...message, role: message.role === "developer" ? "system" : message.role };
    if (next.content != null) next.content = textOf(next.content);
    else if (next.role === "assistant" && !next.tool_calls) next.content = "";
    if (next.content === undefined && !next.tool_calls) return { refusal: "agent_content_unsupported" };
    if (openAi) {
      for (const field of REASONING) if (Object.hasOwn(next, field)) { delete next[field]; droppedReasoning = true; }
      if (next.refusal === null) delete next.refusal;
    }
    messages.push(next);
  }
  // Chat Completions has no field for the reasoning of earlier turns.
  if (droppedReasoning) adjusted.push("reasoning_history");
  return { body: { ...body, messages }, adjusted };
}

/** The whole answer as one event stream. It is sent only after the usage was recorded. */
export function asEventStream(json) {
  const { choices, usage, ...rest } = json;
  const base = { ...rest, object: "chat.completion.chunk" };
  const chunk = value => `data: ${JSON.stringify({ ...base, ...value })}\n\n`;
  const [{ message, finish_reason: finish }] = choices;
  const { tool_calls: calls, ...text } = message;
  const delta = { ...text, ...(calls?.length ? { tool_calls: calls.map((call, index) => ({ ...call, index })) } : {}) };
  return chunk({ choices: [{ index: 0, delta, finish_reason: null }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }) +
    chunk({ choices: [], usage }) + "data: [DONE]\n\n";
}

/**
 * `lanes[name].maxCompletionTokens` is the approved output limit. `label` is a second name that a client can
 * show and send. It selects the same lane, which only ever sees its own model id. `conversations` keeps which
 * resource owns each automatic conversation: `get(id)` and `set(id, { resource, model, binding })`.
 */
export function createAgentIngress(operational, lanes, { conversations, isApproved }) {
  const queues = new Map(Object.keys(lanes).map(name => [name, Promise.resolve()]));

  // A lane takes one submission at a time and refuses a second one as unresolved. An agent sends
  // titles, summaries and subagents together, so they wait here.
  async function exclusively(names, signal, work) {
    let release;
    const turn = new Promise(done => { release = done; }), earlier = names.map(name => queues.get(name));
    for (const name of names) queues.set(name, Promise.all([queues.get(name), turn]));
    try {
      await Promise.all(earlier);
      return signal.aborted ? refusal(499, "agent_cancelled") : await work();
    } finally { release(); }
  }

  // No client signal: a client that leaves after the dispatch must not turn a measurable answer into an unknown one.
  const internal = (request, path, body, extra = {}) => {
    const headers = new Headers({ "content-type": "application/json", ...extra });
    // Every credential header is kept, so the gateway applies its own rule to all of them.
    for (const name of ["authorization", "x-api-key", "x-goog-api-key", "x-9r-cli-token", "openai-organization", "openai-project"]) {
      if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    }
    return operational.handle(new Request("http://127.0.0.1" + path, { method: "POST", headers, body: JSON.stringify(body) }));
  };

  async function answer({ response, dispatched }, stream, adjusted, model) {
    const headers = new Headers({ "cache-control": "no-store", [ADJUSTED_HEADER]: adjusted.join(",") });
    for (const name of ["x-piporouter-resource", "x-piporouter-model"]) if (response?.headers.has(name)) headers.set(name, response.headers.get(name));
    const json = await response?.json().catch(() => null);
    const message = Array.isArray(json?.choices) && json.choices.length === 1 ? json.choices[0]?.message : null;
    if (response?.ok && message && typeof message === "object" && !Array.isArray(message) &&
        (message.tool_calls == null || Array.isArray(message.tool_calls))) {
      try {
        const named = { ...json, model };
        if (!stream) return Response.json(named, { headers });
        const events = asEventStream(named);
        headers.set("content-type", "text/event-stream");
        return new Response(events, { headers });
      } catch {
        // Accounting already ran. A conversion failure must not become a retryable 5xx.
        headers.delete("content-type");
      }
    }
    // Without a dispatch, every response was written by the gateway.
    const code = json?.error?.code ?? "gateway_unavailable", status = response?.status;
    // The gateway's own 409 and 502 mean that no usable answer arrived.
    const result = dispatched ? notRepeated(status >= 300 && ![409, 502].includes(status) ? status : null)
      : refusal(TOO_LARGE.has(code) ? 413 : [401, 413, 429].includes(status) ? status : 400, code,
        json?.error?.refusals ? { refusals: json.error.refusals } : {});
    for (const [name, value] of headers) if (value) result.headers.set(name, value);
    return result;
  }

  async function submit(request, input, name, extra) {
    const { body, adjusted, refusal: code, field } = adaptAgentRequest(input, name, lanes[name].maxCompletionTokens);
    if (code) return refusal(400, code, field ? { param: field } : {});
    return answer(await observeDispatch(() => internal(request, "/v1/chat/completions", { ...body, model: lanes[name].model }, extra)), input.stream === true, adjusted, input.model);
  }

  async function automatic(request, input) {
    const id = request.headers.get(CONVERSATION_HEADER);
    if (!id || !CONVERSATION.test(id)) return refusal(400, "agent_conversation_required");
    const key = createHash("sha256").update(id).digest("hex");
    const bound = () => { const owner = conversations.get(key); return owner && lanes[owner.resource]?.model === owner.model ? owner : null; };
    const go = owner => submit(request, input, owner.resource, { [AUTOMATIC_BINDING_HEADER]: owner.binding });
    const known = bound();
    if (known) return exclusively([known.resource], request.signal, () => go(known));
    // Every lane must be idle: one that is only busy would look unavailable and change the owner's order.
    return exclusively([...queues.keys()], request.signal, async () => {
      const earlier = bound();
      if (earlier) return go(earlier);
      const limit = Math.min(...Object.values(lanes).map(lane => lane.maxCompletionTokens));
      const { body, refusal: code, field } = adaptAgentRequest(input, "openai", limit);
      if (code) return refusal(400, code, field ? { param: field } : {});
      const selection = await internal(request, SELECTION_PATH, { ...body, model: AUTOMATIC_MODEL });
      if (!selection.ok) return answer({ response: selection, dispatched: false }, false, [], input.model);
      const { resource, model, binding } = await selection.json();
      const owner = { resource, model, binding };
      // Saved before the dispatch, so a restart cannot move the conversation to another resource.
      conversations.set(key, owner);
      return go(owner);
    });
  }

  return {
    async handle(request) {
      if (!isApproved()) return refusal(403, "agent_access_not_approved");
      const input = await request.json().catch(() => null);
      if (input?.model === AUTOMATIC_MODEL) return automatic(request, input);
      const name = Object.keys(lanes).find(item => input?.model && [lanes[item].model, lanes[item].label].includes(input.model));
      return name ? exclusively([name], request.signal, () => submit(request, input, name)) : refusal(404, "agent_model_unknown");
    },
  };
}
