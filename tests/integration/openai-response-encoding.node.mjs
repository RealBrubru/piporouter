import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { Agent, fetch } from "undici";
import { fetchIdentityResponse, OpenAiResponsePolicyError } from "../../open-sse/utils/openAiResponseEncoding.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import openAiProvider from "../../open-sse/providers/registry/openai.js";

test("the direct OpenAI endpoint refuses alternate transports before sending", async () => {
  const url = openAiProvider.transport.baseUrl;
  const directFetch = () => assert.fail("Unexpected custom transport");
  for (const [options, proxyOptions] of [
    [{ directFetch }, null],
    [{}, { vercelRelayUrl: "https://127.0.0.1" }],
    [{}, { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1" }],
    [{}, { proxyPoolId: "test" }],
  ]) {
    await assert.rejects(proxyAwareFetch(url, options, proxyOptions), OpenAiResponsePolicyError);
  }
  await assert.rejects(proxyAwareFetch(url.replace("https:", "http:")), OpenAiResponsePolicyError);
});

test("the response gate handles encoding, TLS, limits, redirects and cancellation", { timeout: 10_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openai-encoding-"));
  const keyFile = join(dir, "key");
  const certFile = join(dir, "cert");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", keyFile, "-out", certFile], { stdio: "ignore" });
  const cert = readFileSync(certFile);
  const encodings = new Map([
    ["/zstd", "ZsTd"], ["/stacked", "identity, zstd"], ["/duplicate", ["identity", "zstd"]],
    ["/duplicate-identity", ["identity", "identity"]], ["/unknown", "other"], ["/gzip", "gzip"],
  ]);
  const compressed = zstdCompressSync(Buffer.from('{"fixture":true}'));
  let redirected = 0;
  let negotiated;
  const server = createServer({ key: readFileSync(keyFile), cert }, (req, res) => {
    negotiated = req.headers["accept-encoding"];
    if (encodings.has(req.url)) {
      res.setHeader("content-encoding", encodings.get(req.url));
      return res.end(compressed);
    }
    switch (req.url) {
      case "/redirect":
        res.writeHead(302, { location: "/redirect-target" });
        return res.end();
      case "/redirect-target":
        redirected++;
        return res.end();
      case "/declared":
        return res.end("x".repeat(33));
      case "/chunked":
      case "/cancel":
      case "/events":
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        if (req.url === "/cancel") return;
        return res.end(req.url === "/chunked" ? "x".repeat(32) : "data: two\n\n");
      default:
        res.writeHead(429, { "content-encoding": " IDENTITY ", "content-type": "application/json" });
        return res.end('{"fixture":true}');
    }
  });
  const secure = new Agent({ connect: { ca: cert } });
  const untrusted = new Agent();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "https://127.0.0.1:" + server.address().port;
  const get = (path, options = {}) => fetchIdentityResponse(fetch, origin + path,
    { dispatcher: secure, headers: { "accept-encoding": "zstd" }, ...options }, 32);
  const policyError = error => error.cause instanceof OpenAiResponsePolicyError;

  try {
    for (const path of encodings.keys()) await assert.rejects(get(path), policyError, path);
    const json = await get("/json");
    assert.equal(negotiated, "identity");
    assert.equal(json.status, 429);
    assert.deepEqual(await json.json(), { fixture: true });
    assert.equal(await (await get("/events")).text(), "data: one\n\ndata: two\n\n");
    await assert.rejects(get("/declared"), policyError);
    await assert.rejects(async () => (await get("/chunked")).text(), OpenAiResponsePolicyError);
    await assert.rejects(get("/redirect"), policyError);
    assert.equal(redirected, 0);
    await assert.rejects(get("/json", { dispatcher: untrusted }), error => error.cause?.code === "DEPTH_ZERO_SELF_SIGNED_CERT");

    const controller = new AbortController();
    const response = await get("/cancel", { signal: controller.signal });
    const reader = response.body.getReader();
    assert.equal((await reader.read()).done, false);
    controller.abort();
    await assert.rejects(reader.read(), { name: "AbortError" });
  } finally {
    await Promise.all([secure.destroy(), untrusted.destroy()]);
    server.close();
    rmSync(dir, { recursive: true });
  }
});
