import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const PATH = "/v1/chat/completions";

/** The isolated pilot has no Dashboard, relay, admin, legacy or fallback endpoints. */
export function createGuardPilotListener(controller, { maxBodyBytes, paths = [PATH] }) {
  return createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (req, res) => {
    const fail = (status, code) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      // An agent shortens its conversation when it reads this message.
      const message = status === 413 && req.url !== PATH ? { message: "Payload too large: the request is above the approved size. Nothing was sent." } : {};
      res.end(JSON.stringify({ error: { code, ...message } }));
    };
    if (req.method !== "POST" || !paths.includes(req.url)) return fail(404, "guard_pilot_route_unavailable");
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return fail(415, "guard_pilot_requires_json");
    }
    if (Number(req.headers["content-length"]) > maxBodyBytes) return fail(413, "guard_pilot_body_too_large");
    const cancel = new AbortController();
    res.once("close", () => { if (!res.writableFinished) cancel.abort(); });
    const chunks = [];
    let bytes = 0;
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > maxBodyBytes) {
          fail(413, "guard_pilot_body_too_large");
          return;
        }
        chunks.push(chunk);
      }
      const response = await controller.handle(new Request("http://127.0.0.1" + req.url, {
        method: "POST", headers: req.headers, body: Buffer.concat(chunks), signal: cancel.signal,
      }));
      if (cancel.signal.aborted) {
        await response.body?.cancel();
        return;
      }
      const type = response.headers.get("content-type") ?? "";
      // Only the operational gateway names these.
      const selected = Object.fromEntries(["x-piporouter-resource", "x-piporouter-model", "x-piporouter-adjusted", "x-should-retry"]
        .flatMap(name => response.headers.has(name) ? [[name, response.headers.get(name)]] : []));
      if (response.body && /^text\/event-stream(?:\s*;|$)/i.test(type)) {
        const headers = { "content-type": type, "cache-control": "no-store", "x-accel-buffering": "no", ...selected };
        const generationId = response.headers.get("x-generation-id");
        if (generationId) headers["x-generation-id"] = generationId;
        res.writeHead(response.status, headers);
        res.flushHeaders();
        await pipeline(Readable.fromWeb(response.body), res, { signal: cancel.signal });
        return;
      }
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store", ...selected });
      res.end(body);
    } catch {
      if (!res.headersSent && !res.destroyed) fail(503, "guard_pilot_unavailable");
      else if (!res.destroyed) res.destroy();
    }
  });
}
