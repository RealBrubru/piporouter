import { protectedGatewayError } from "./protectedGatewayKey.js";

/** The same bounds as the protected text profile. */
export const validBodyLimit = value => Number.isSafeInteger(value) && value >= 256 && value <= 65_536;

/** An invalid limit closes only its own lane and never removes the limit of the shared ingress. */
export const misconfiguredLane = lane => ({ ...lane, maxBodyBytes: 65_536,
  handle: () => protectedGatewayError(503, "lane_body_limit_invalid"),
  inspect: () => protectedGatewayError(503, "lane_body_limit_invalid") });

export const AUTOMATIC_MODEL = "piporouter/auto";
/** Answers which resource would receive a request. It never sends one. */
export const SELECTION_PATH = "/v1/routing/select";
/** What the owner accepts when a lane may be chosen automatically. A change of terms needs a new version. */
export const AUTOMATIC_POLICY_VERSION = "automatic-routing-v1";

/** The approved order, or null. An approval covers the exact lanes and models it names. */
export function automaticOrder(policy, lanes) {
  const order = policy?.order;
  if (policy?.version !== AUTOMATIC_POLICY_VERSION || !Array.isArray(order) || !order.length || new Set(order).size !== order.length ||
      !Number.isSafeInteger(policy.approvedAt) || !order.every(name => typeof name === "string" && Object.hasOwn(lanes, name) &&
        typeof lanes[name].model === "string" && lanes[name].model.startsWith(name + "/") && policy.models?.[name] === lanes[name].model)) return null;
  return order;
}

/**
 * One ingress for independent protected gateways. The canonical model in the
 * request selects exactly one lane. Each lane keeps its own store, ledger,
 * policy and admission, and a refusal or failure never reaches another lane.
 *
 * `piporouter/auto` asks each lane the owner approved, in the owner's order, whether it
 * would plan this exact request. The first that would receives it. Nothing is reserved
 * or sent while asking, and once a lane was chosen no other one is tried.
 */
export function createOperationalGateway(lanes, fallbackLane, { readAutomatic = () => null } = {}) {
  if (!lanes[fallbackLane]) throw new TypeError("Unknown default lane");
  const chat = (request, body) => new Request("http://127.0.0.1/v1/chat/completions", { method: "POST", headers: request.headers,
    signal: request.signal, body: Buffer.from(JSON.stringify(body)) });
  const named = (response, name, model) => {
    const headers = new Headers(response.headers);
    headers.set("x-piporouter-resource", name);
    headers.set("x-piporouter-model", model);
    return new Response(response.body, { status: response.status, headers });
  };

  /** The chosen lane, or the response that explains why there is none. */
  async function select(request, parsed) {
    const order = automaticOrder(readAutomatic(), lanes);
    if (!order) return { refusal: protectedGatewayError(403, "automatic_routing_not_approved") };
    // The gateway keeps no conversations. Earlier answers belong to the resource that
    // wrote them, so a conversation continues only under that resource's own name.
    if (!Array.isArray(parsed.messages) || parsed.messages.some(message => !["system", "user"].includes(message?.role))) {
      return { refusal: protectedGatewayError(409, "automatic_conversation_bound") };
    }
    const refusals = [];
    for (const name of order) {
      const lane = lanes[name], body = { ...parsed, model: (lane.forwardAs ?? name) + lane.model.slice(name.length) };
      const candidate = chat(request, body);
      const answer = Buffer.byteLength(JSON.stringify(body)) > lane.maxBodyBytes
        ? protectedGatewayError(413, "guard_pilot_body_too_large") : await lane.inspect(candidate);
      if (answer.ok) return { name, lane, body, refusals };
      if (answer.status === 401) return { refusal: answer };
      const reason = (await answer.json().catch(() => null))?.error?.code;
      refusals.push({ resource: name, model: lane.model, reason: typeof reason === "string" ? reason : "unavailable" });
    }
    return { refusal: Response.json({ error: { code: "no_automatic_resource", refusals } }, { status: 503 }) };
  }

  async function automatic(request, parsed) {
    const { refusal, name, lane, body, refusals } = await select(request, parsed);
    if (refusal) return refusal;
    if (new URL(request.url).pathname === SELECTION_PATH) {
      return named(Response.json({ resource: name, model: lane.model, refusals }), name, lane.model);
    }
    return named(await lane.handle(chat(request, body)), name, lane.model);
  }

  return {
    async handle(request) {
      let body = Buffer.from(await request.arrayBuffer());
      let parsed, model;
      try { parsed = JSON.parse(body); model = parsed?.model; } catch { /* The default lane reports the malformed request. */ }
      if (model === AUTOMATIC_MODEL) return automatic(request, parsed);
      if (new URL(request.url).pathname === SELECTION_PATH) return protectedGatewayError(400, "automatic_model_required");
      const provider = typeof model === "string" ? model.split("/", 1)[0] : fallbackLane;
      const name = Object.hasOwn(lanes, provider) ? provider : fallbackLane, lane = lanes[name];
      // A lane may name a second resource of a provider. Its own store sees the canonical model.
      if (lane.forwardAs) body = Buffer.from(JSON.stringify({ ...parsed, model: lane.forwardAs + model.slice(provider.length) }));
      if (body.length > lane.maxBodyBytes) return protectedGatewayError(413, "guard_pilot_body_too_large");
      const response = await lane.handle(new Request(request.url, { method: request.method, headers: request.headers,
        signal: request.signal, ...(body.length ? { body } : {}) }));
      return name === provider && lane.model === model ? named(response, name, model) : response;
    },
  };
}

/**
 * Runs a gateway whose admission can become available later. It reports why it is
 * closed, never throws, and does not influence the process that hosts it.
 */
export function createRetryingLane({ open, closedCode, onChange = () => {}, intervalMs = 30_000 }) {
  let gateway, reason = "starting", timer, working, stopped = false;
  const describe = error => /^[a-z_]{1,80}$/.test(error?.message) ? error.message
    : /unrecovered owner/.test(error?.message) ? "unrecovered_owner_epoch" : "startup_failed";
  const set = next => { reason = next; onChange({ reason, admission: gateway?.admission() ?? null }); };

  async function work() {
    if (stopped) return;
    try {
      if (gateway) await gateway.maintain();
      else gateway = await open();
      set(null);
    } catch (error) { set(describe(error)); }
  }
  const tick = () => working ??= work().finally(() => { working = undefined; });

  return {
    async start() { await tick(); timer = setInterval(tick, intervalMs); timer.unref?.(); },
    tick,
    handle: request => gateway && !stopped ? gateway.handle(request) : protectedGatewayError(503, closedCode),
    inspect: request => gateway && !stopped ? gateway.inspect(request) : protectedGatewayError(503, closedCode),
    async close() {
      stopped = true;
      clearInterval(timer);
      await working;
      const current = gateway;
      try { await current?.close(); }
      finally {
        gateway = undefined;
        set("stopped");
      }
    },
  };
}
