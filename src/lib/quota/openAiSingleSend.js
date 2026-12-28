import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { PROVIDERS } from "open-sse/config/providers.js";

const OPENAI_ENDPOINT = new URL(PROVIDERS.openai.baseUrl);
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export class ProtectedTransportError extends Error {
  constructor(category, phase, elapsedMs, upstreamStatus) {
    super(category);
    this.name = category === "transport_deadline" ? "TimeoutError"
      : category === "transport_cancelled" ? "AbortError" : "ProtectedTransportError";
    this.category = category;
    this.phase = phase;
    this.elapsedMs = elapsedMs;
    this.upstreamStatus = upstreamStatus;
  }
}

/**
 * Build a single-use dispatcher before the persistent barrier. A loopback origin
 * is solely for isolated transport tests; it cannot point to a hostname or proxy.
 */
export function prepareOpenAiSingleSend({ timeoutMs = 30_000, loopbackOrigin } = {}) {
  return prepareProtectedSingleSend(OPENAI_ENDPOINT.href, { timeoutMs, loopbackOrigin });
}

export function prepareProtectedSingleSend(endpoint, { timeoutMs = 30_000, loopbackOrigin, stream = false, authHeader = "Authorization", fixedHeaders = {} } = {}) {
  const official = new URL(endpoint);
  if (official.protocol !== "https:") throw new TypeError("Protected submission requires HTTPS");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new TypeError("Invalid OpenAI single-send timeout");
  }
  const loopback = loopbackOrigin === undefined ? null : new URL(loopbackOrigin);
  if (loopback && (loopback.protocol !== "http:" || loopback.hostname !== "127.0.0.1" || !loopback.port ||
      loopback.username || loopback.password || loopback.pathname !== "/" || loopback.search || loopback.hash)) {
    throw new TypeError("Invalid OpenAI loopback origin");
  }
  const destination = loopback ? new URL(official.pathname, loopback) : official;
  const request = loopback ? httpRequest : httpsRequest;
  let used = false;

  return function send({ url, method, headers, body, redirect, signal }) {
    if (used) throw new Error("OpenAI dispatcher already used");
    used = true;
    if (url !== official.href || method !== "POST" || redirect !== "error" ||
        typeof body !== "string" || Object.keys(headers).length !== 2 || !Object.hasOwn(headers, authHeader) || !Object.hasOwn(headers, "Content-Type")) {
      throw new TypeError("Invalid OpenAI single-send submission");
    }
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const started = performance.now();
    let phase = "connect";
    let upstreamStatus = null;
    const failure = (category = "transport_failure") => new ProtectedTransportError(
      combined.aborted ? (combined.reason?.name === "TimeoutError" ? "transport_deadline" : "transport_cancelled") : category,
      phase, Math.round(performance.now() - started), upstreamStatus,
    );
    return new Promise((resolve, reject) => {
      // No agent pool, fetch wrapper, proxy, redirect or application retry.
      const req = request(destination, {
        agent: false, method, signal: combined, ...(loopback ? {} : { rejectUnauthorized: true }),
        headers: { ...headers, ...fixedHeaders, "Content-Length": Buffer.byteLength(body, "utf8"),
          ...(stream ? { Accept: "text/event-stream", "Accept-Encoding": "identity" } : {}) },
      }, res => {
        phase = "response_body";
        upstreamStatus = res.statusCode;
        if (stream && res.statusCode === 200) {
          const type = res.headers["content-type"] ?? "";
          const encoding = res.headers["content-encoding"] ?? "identity";
          if (!/^text\/event-stream(?:\s*;|$)/i.test(type) || !/^identity$/i.test(encoding)) {
            reject(failure("response_envelope"));
            res.destroy();
            return;
          }
          const body = Readable.toWeb(res, { strategy: { highWaterMark: 1, size: () => 1 } });
          const generationId = res.headers["x-generation-id"];
          resolve(new Response(body, { status: 200, headers: {
            "content-type": type, "x-accel-buffering": "no", ...(typeof generationId === "string" ? { "x-generation-id": generationId } : {}),
          } }));
          return;
        }
        let bytes = 0;
        const chunks = [];
        res.on("error", () => reject(failure()));
        res.on("data", chunk => {
          bytes += chunk.length;
          if (bytes > MAX_RESPONSE_BYTES) {
            reject(failure("response_envelope"));
            res.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        res.on("end", () => {
          try {
            const status = res.statusCode;
            const payload = [204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
            resolve(new Response(payload, { status, headers: res.headers }));
          } catch {
            reject(failure("response_envelope"));
          }
        });
      });
      req.once("socket", socket => {
        socket.once("connect", () => { phase = loopback ? "response_headers" : "tls_handshake"; });
        if (!loopback) socket.once("secureConnect", () => { phase = "response_headers"; });
      });
      req.on("error", () => reject(failure()));
      req.end(body);
    });
  };
}
