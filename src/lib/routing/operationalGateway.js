import { protectedGatewayError } from "./protectedGatewayKey.js";

/** The same bounds as the protected text profile. */
export const validBodyLimit = value => Number.isSafeInteger(value) && value >= 256 && value <= 65_536;

/** An invalid limit closes only its own lane and never removes the limit of the shared ingress. */
export const misconfiguredLane = lane => ({ ...lane, maxBodyBytes: 65_536,
  handle: () => protectedGatewayError(503, "lane_body_limit_invalid") });

/**
 * One ingress for independent protected gateways. The canonical model in the
 * request selects exactly one lane. Each lane keeps its own store, ledger,
 * policy and admission, and a refusal or failure never reaches another lane.
 */
export function createOperationalGateway(lanes, fallbackLane) {
  if (!lanes[fallbackLane]) throw new TypeError("Unknown default lane");
  return {
    async handle(request) {
      let body = Buffer.from(await request.arrayBuffer());
      let parsed, model;
      try { parsed = JSON.parse(body); model = parsed?.model; } catch { /* The default lane reports the malformed request. */ }
      const provider = typeof model === "string" ? model.split("/", 1)[0] : fallbackLane;
      const lane = Object.hasOwn(lanes, provider) ? lanes[provider] : lanes[fallbackLane];
      // A lane may name a second resource of a provider. Its own store sees the canonical model.
      if (lane.forwardAs) body = Buffer.from(JSON.stringify({ ...parsed, model: lane.forwardAs + model.slice(provider.length) }));
      if (body.length > lane.maxBodyBytes) return protectedGatewayError(413, "guard_pilot_body_too_large");
      return lane.handle(new Request(request.url, { method: request.method, headers: request.headers,
        signal: request.signal, ...(body.length ? { body } : {}) }));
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
