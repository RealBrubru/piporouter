import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { CopilotLabTransport } from "./adapter.mjs";
import { summarizeCopilotUsage } from "./usage.mjs";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import { createAttemptRegistryRepository } from "../../src/lib/db/repos/attemptRegistryRepo.js";
import initial from "../../src/lib/db/migrations/001-initial.js";

const model = "fixture-model";
const tool = {
  name: "local_sum",
  description: "Add two numbers locally",
  parameters: {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
  },
};

async function fixture(t, { useTool = false, stall = false, turnAllowed = true, sendAllowed = true, recordDispatch } = {}) {
  const network = new EventEmitter();
  const submitted = [];
  const admitted = [];
  const observed = [];
  const intercepted = [];
  const toolCalls = [];
  const home = await mkdtemp(join(tmpdir(), "copilot-sdk-lab-"));
  const server = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString());
    assert.equal(admitted.length, submitted.length + 1);
    assert.equal(request.headers.authorization, undefined);
    submitted.push(body);
    response.once("close", () => network.emit("close"));
    network.emit("submit");
    if (stall) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      return;
    }
    const base = { id: `chatcmpl-fixture-${submitted.length}`, object: "chat.completion.chunk", created: 1, model };
    const callsTool = useTool && submitted.length === 1;
    const delta = callsTool ? {
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_fixture", type: "function", function: { name: tool.name, arguments: '{"a":17,"b":25}' } }],
    } : { role: "assistant", content: useTool ? "42" : "OK" };
    const chunks = [
      { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: callsTool ? "tool_calls" : "stop" }] },
      { ...base, choices: [], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  class ObservedTransport extends CopilotLabTransport {
    async sendRequest(request, context) {
      intercepted.push(context.requestId);
      return super.sendRequest(request, context);
    }
  }
  const gate = new ObservedTransport({
    baseUrl, model,
    authorizeTurn: () => turnAllowed,
    beforeSend: item => {
      observed.push(item);
      if (!sendAllowed) return false;
      recordDispatch?.(item);
      admitted.push(item);
      return true;
    },
  });
  const client = new CopilotClient({
    mode: "empty",
    github: { useLoggedInUser: false },
    runtime: RuntimeConnection.forInProcess({ baseDirectory: home }),
    models: { requestHandler: gate },
  });
  t.after(async () => {
    try {
      await client.forceStop();
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const session = await client.createSession({
    model: `fixture/${model}`,
    github: { capi: { enabled: false } },
    inference: {
      providers: [{ name: "fixture", baseUrl, type: "openai", wireApi: "completions", apiKey: "fixture-only" }],
      models: [{ provider: "fixture", id: model, maxPromptTokens: 4096, maxContextWindowTokens: 8192,
        maxOutputTokens: 256, capabilities: { supports: { toolCalls: true } } }],
    },
    tools: useTool ? {
      availableTools: [tool.name],
      definitions: [{ ...tool, handler: ({ a, b }) => { toolCalls.push([a, b]); return a + b; } }],
    } : { availableTools: [] },
    events: { streaming: true },
    permissions: { onRequest: async request => ({
      kind: useTool && request.kind === "custom-tool" && request.toolName === tool.name
        ? "approved" : "denied-interactively-by-user",
    }) },
  });
  const events = [];
  session.on(event => { events.push(event); });
  return { gate, session, events, toolCalls, submitted, admitted, observed, intercepted, network };
}

test("real SDK selects the pinned BYOK wire model, streams, and preserves multiple turns", async t => {
  const f = await fixture(t);
  const current = await f.session.rpc.model.getCurrent();
  assert.equal(current.modelId, `fixture/${model}`);
  assert.equal(f.submitted.length, 0);
  for (const turnId of ["first", "second"]) {
    const result = await f.gate.runTurn(f.session, "Return OK", { turnId, limit: 1 });
    assert.equal(result.data.content, "OK");
  }
  assert.deepEqual(f.admitted.map(item => item.turnId), ["first", "second"]);
  assert.equal(new Set(f.admitted.map(item => item.requestId)).size, 2);
  assert.ok(f.submitted[1].messages.some(message => message.role === "assistant" && message.content === "OK"));
  assert.ok(f.events.some(event => event.type === "assistant.message_delta"));
  const usage = f.events.filter(event => event.type === "assistant.usage").map(event => event.data);
  assert.deepEqual(usage.map(event => [event.inputTokens, event.outputTokens, event.aiCreditsStatus]),
    [[8, 2, "unavailable"], [8, 2, "unavailable"]]);
  await f.session.disconnect();
});

test("a single real SDK tool turn can require two individually admitted requests", async t => {
  const f = await fixture(t, { useTool: true });
  const result = await f.gate.runTurn(f.session, "Add 17 and 25 using the tool", { turnId: "tool", limit: 2 });
  assert.equal(result.data.content, "42");
  assert.deepEqual(f.toolCalls, [[17, 25]]);
  assert.equal(f.admitted.length, 2);
  assert.ok(f.submitted[1].messages.some(message => message.role === "tool" && message.tool_call_id === "call_fixture"));
});

test("tool continuation cannot bypass the physical submission limit", async t => {
  const f = await fixture(t, { useTool: true });
  await assert.rejects(f.gate.runTurn(f.session, "Add with the tool", { turnId: "bounded-tool", limit: 1, timeoutMs: 1500 }));
  assert.deepEqual(f.toolCalls, [[17, 25]]);
  assert.equal(f.submitted.length, 1);
  assert.ok(new Set(f.intercepted).size >= 2);
});

test("turn refusal and inactive session do not reach loopback", async t => {
  const turn = await fixture(t, { turnAllowed: false });
  await assert.rejects(turn.gate.runTurn(turn.session, "Return OK", { turnId: "refused", limit: 1 }), /not_authorized/);
  assert.equal(turn.observed.length, 0);
  await turn.session.sendAndWait("Return OK", 2000).catch(() => {});
  assert.equal(turn.submitted.length, 0);
});

test("per-submission refusal does not reach loopback and rejects external and WebSocket transports", async t => {
  const send = await fixture(t, { sendAllowed: false });
  await send.gate.runTurn(send.session, "Return OK", { turnId: "pre-send-refused", limit: 1, timeoutMs: 1000 }).catch(() => {});
  assert.ok(send.observed.length >= 1);
  assert.equal(send.submitted.length, 0);
  assert.throws(() => new CopilotLabTransport({ baseUrl: "https://api.github.com/v1" }), /not_authorized/);
  await assert.rejects(send.gate.openWebSocket(), /not_authorized/);
});

test("SDK timeout leaves a durable possible send for Attempt Registry recovery", async t => {
  const home = await mkdtemp(join(tmpdir(), "copilot-sdk-registry-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "fixture.sqlite");
  const open = () => createNodeSqliteAdapter(file, { manageSignals: false });
  const db = await open();
  t.after(() => db.close());
  const epochId = randomUUID();
  const instanceId = randomUUID();
  const requestId = randomUUID();
  const route = "copilot_lab";
  const registry = createAttemptRegistryRepository(db);
  db.transaction(() => initial.up(db));
  registry.openEpoch({ id: epochId, instanceId, route, instrumentationVersion: "sdk-lab-v1",
    operation: "chat", transport: "http", barrierCertified: true, openedAt: Date.now() });
  const f = await fixture(t, {
    stall: true,
    recordDispatch(item) {
      const now = Date.now();
      db.transaction(() => {
        registry.prepare({
          request: { id: requestId, route, requestedModel: model, receivedAt: now },
          attempt: { id: item.requestId, epochId, provider: "openai", connectionId: "fixture", purpose: "primary" },
          eventId: randomUUID(), occurredAt: now, knownAt: now,
        });
        registry.markDispatchPossible({ attemptId: item.requestId, eventId: randomUUID(),
          expectedVersion: 1, sentModel: model, binding: { status: "unknown" }, occurredAt: now, knownAt: now });
      });
    },
  });
  await assert.rejects(f.gate.runTurn(f.session, "Return OK", { turnId: "timeout", limit: 1, timeoutMs: 600 }));
  assert.equal(f.submitted.length, 1);
  assert.equal(f.admitted.length, 1);
  assert.equal(f.events.some(event => event.type === "assistant.usage"), false);
  await assert.rejects(f.gate.runTurn(f.session, "Return OK", { turnId: "replacement", limit: 1 }), /not_authorized/);
  await f.session.disconnect();
  const attemptId = f.admitted[0].requestId;
  assert.equal(registry.readAsKnownAt(attemptId, registry.captureReadCutoff()).attempt.state, "dispatch_possible");

  const reopened = await open();
  try {
    const evidenceId = randomUUID();
    const recovery = createAttemptRegistryRepository(reopened, {
      verifyInactiveInstance: proof => proof.instanceId === instanceId && proof.evidenceId === evidenceId,
    });
    const now = Date.now();
    await recovery.recoverOpen({ instanceId, evidenceId, evidenceKind: "confirmed_exit", occurredAt: now, knownAt: now });
    const recovered = recovery.readAsKnownAt(attemptId, recovery.captureReadCutoff());
    assert.equal(recovered.attempt.state, "uncertain");
    assert.equal(recovered.usage.quality, "unknown");
  } finally {
    reopened.close();
  }
});

test("explicit SDK cancellation closes the admitted stream without a second submission", async t => {
  const f = await fixture(t, { stall: true });
  const sent = once(f.network, "submit");
  const stopped = once(f.network, "close");
  const turn = f.gate.runTurn(f.session, "Return OK", { turnId: "cancel", limit: 1, timeoutMs: 2500 }).catch(() => {});
  await sent;
  await f.session.abort();
  await stopped;
  await turn;
  assert.equal(f.submitted.length, 1);
  assert.equal(f.admitted.length, 1);
  assert.equal(f.events.some(event => event.type === "assistant.usage"), false);
});

test("usage cross-check preserves exact credits, deduplicates, and detects gaps or conflicts", () => {
  const receipts = [
    { requestId: "request-1", turnId: "turn", apiCallId: "receipt-1" },
    { requestId: "request-2", turnId: "turn", apiCallId: "receipt-2", estimatedNanoAiu: "1" },
  ];
  const event = (usageId, totalNanoAiu) => ({
    type: "assistant.usage",
    data: { apiCallId: usageId, accounting: { sourceSessionId: "s", usageId }, isByok: false,
      copilotUsage: { totalNanoAiu }, aiCreditsStatus: "complete", cost: 1 },
  });
  const first = event("receipt-1", "9007199254740993");
  const second = event("receipt-2", 2);
  const summarize = (events, checkpointDelta) => summarizeCopilotUsage({ sessionId: "s", receipts, events, checkpointDelta });
  const summary = summarize([second, first, second], "9007199254740995");
  assert.equal(summary.totalNanoAiu, "9007199254740995");
  assert.equal(summary.submissions[1].exceededEstimate, true);
  assert.equal(summarize([first, second], "0").state, "conflicting");
  assert.equal(summarize([first], "9007199254740995").state, "unknown");
  assert.equal(summarize([first, second, event("receipt-2", 3)]).state, "unknown");
  assert.equal(summarize([first, event("receipt-2", Number.MAX_SAFE_INTEGER + 1)]).state, "unknown");
  assert.equal(summarize([event("receipt-1", 0), event("receipt-2", 0)]).totalNanoAiu, "0");
});
