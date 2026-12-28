import { CopilotRequestHandler } from "@microsoft/copilot-sdk";

const unavailable = () => new Error("copilot_lab_dispatch_not_authorized");

// An intentionally loopback-only adapter. No native subscription sender is installed.
export class CopilotLabTransport extends CopilotRequestHandler {
  #turn;
  #stoppedSessions = new WeakSet();
  #endpoint;
  #model;
  #authorizeTurn;
  #beforeSend;

  constructor({ baseUrl, model, authorizeTurn, beforeSend }) {
    super();
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
        url.pathname !== "/v1" || url.username || url.password || url.search || url.hash) {
      throw unavailable();
    }
    this.#endpoint = new URL("v1/chat/completions", url).href;
    this.#model = model;
    this.#authorizeTurn = authorizeTurn;
    this.#beforeSend = beforeSend;
  }

  async runTurn(session, prompt, { turnId, limit, timeoutMs = 5000 }) {
    if (this.#turn || this.#stoppedSessions.has(session) || !session.sessionId || !turnId || !Number.isSafeInteger(limit) ||
        limit < 1 || this.#authorizeTurn({ sessionId: session.sessionId, turnId }) !== true) {
      throw unavailable();
    }
    const turn = { sessionId: session.sessionId, turnId, limit, requests: new Set() };
    this.#turn = turn;
    try {
      return await session.sendAndWait(prompt, timeoutMs);
    } catch (error) {
      // Disable late sends before requesting abort. An accepted send stays possible.
      turn.closed = true;
      this.#stoppedSessions.add(session);
      await session.abort().catch(() => {});
      throw error;
    } finally {
      this.#turn = undefined;
    }
  }

  async openWebSocket() {
    throw unavailable();
  }

  async sendRequest(request, ctx) {
    const turn = this.#turn;
    if (!turn || turn.closed || ctx.sessionId !== turn.sessionId || ctx.transport !== "http" ||
        !ctx.requestId || ctx.signal.aborted || request.method !== "POST" ||
        request.url !== this.#endpoint) {
      throw unavailable();
    }
    const body = await request.text();
    const payload = JSON.parse(body);
    if (this.#turn !== turn || turn.closed || ctx.signal.aborted || payload?.model !== this.#model ||
        !Number.isSafeInteger(payload.max_tokens) || payload.max_tokens < 1 ||
        payload.max_tokens > 256 || turn.requests.size >= turn.limit || turn.requests.has(ctx.requestId)) {
      throw unavailable();
    }
    // The synchronous authority must confirm admission before any socket is opened.
    // A reservation/dispatch commitment, if recorded, is never released here.
    const admitted = this.#beforeSend({
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      requestId: ctx.requestId,
      invocationId: ctx.agentInvocationId,
      interactionType: ctx.interactionType,
      model: payload.model,
      maxOutputTokens: payload.max_tokens,
    });
    if (admitted !== true) throw unavailable();
    turn.requests.add(ctx.requestId);
    return fetch(this.#endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: ctx.signal,
      redirect: "error",
    });
  }
}
