const MAX_EVENT = 256 * 1024;
const MAX_RESPONSE = 2 * 1024 * 1024;
const EVENT_END = /(?:\r\n|\r(?!\n)|(?<!\r)\n){2}/;
const validGenerationId = value => typeof value === "string" && /^gen-[A-Za-z0-9_-]{1,150}$/.test(value);
const encoder = new TextEncoder();

const abortOutcome = reason => reason?.name === "TimeoutError" ? "timeout" : "cancelled";

function observeStream(response, parse) {
  let id = response.headers.get("x-generation-id");
  if (!validGenerationId(id)) id = null;
  let model, provider, usage, finishReason;
  let ambiguous = false;
  let terminalUsage = false;

  function observe(data) {
    const frame = parse(data);
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) throw new Error("Invalid OpenRouter event");
    if (frame.error || (Array.isArray(frame.choices) && frame.choices.some(choice => choice?.finish_reason === "error"))) {
      return "provider_error";
    }
    if (frame.id != null) {
      if (!validGenerationId(frame.id) || (id !== null && frame.id !== id)) ambiguous = true;
      else id = frame.id;
    }
    if (frame.model != null) {
      if (model != null && model !== frame.model) ambiguous = true;
      model = frame.model;
    }
    if (frame.provider != null) {
      if (provider != null && provider !== frame.provider) ambiguous = true;
      provider = frame.provider;
    }
    const choices = frame.choices;
    if (!Array.isArray(choices) || choices.length > 1 || choices.some(choice => !choice || choice.index !== 0)) {
      throw new Error("Invalid OpenRouter stream choice");
    }
    const delta = choices[0]?.delta;
    if (delta && (["tool_calls", "function_call", "audio", "images"].some(field => delta[field] != null) ||
        (delta.content != null && typeof delta.content !== "string"))) {
      throw new Error("OpenRouter stream exceeded the protected text contract");
    }
    const reason = choices?.[0]?.finish_reason;
    if (reason != null) {
      if (finishReason != null && finishReason !== reason) ambiguous = true;
      finishReason = reason;
    }
    if (frame.usage != null) {
      if (usage != null && JSON.stringify(usage) !== JSON.stringify(frame.usage)) ambiguous = true;
      usage = frame.usage;
      terminalUsage = Boolean(finishReason);
    } else {
      terminalUsage = false;
    }
    return null;
  }

  return { observe, summary: () => ({
    id: ambiguous ? null : id, model, provider, usage, choices: [{ finish_reason: finishReason }],
    ...(ambiguous || !terminalUsage ? { error: true } : {}),
  }) };
}

/** Forward complete SSE frames under downstream backpressure. Keep only accounting evidence. */
export function relayOpenRouterSse(response, { signal, parse, finish, track }) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const observer = observeStream(response, parse);
  const { promise: completion, resolve, reject } = Promise.withResolvers();
  let stopped = false;
  let controller;
  let buffer = "";
  let bytes = 0;

  function stop(outcome) {
    if (stopped) return completion;
    stopped = true;
    signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
    Promise.resolve().then(() => finish(observer.summary(), outcome)).then(resolve, reject);
    return completion;
  }

  function onAbort() {
    const outcome = abortOutcome(signal.reason);
    void stop(outcome).catch(() => {});
    controller.error(signal.reason);
  }

  const stream = new ReadableStream({
    start(target) {
      controller = target;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    },
    async pull(target) {
      try {
        let boundary = EVENT_END.exec(buffer);
        while (!boundary || (buffer.endsWith("\r") && boundary.index + boundary[0].length === buffer.length)) {
          if (buffer.length > MAX_EVENT) throw new Error("OpenRouter event exceeds limit");
          const chunk = await reader.read();
          if (stopped) return;
          if (chunk.done) {
            // Classify a terminal boundary ending with a bare CR only at EOF.
            if (boundary) break;
            throw new Error("OpenRouter stream ended without a terminal event");
          }
          bytes += chunk.value.byteLength;
          if (bytes > MAX_RESPONSE) throw new Error("OpenRouter stream exceeds limit");
          buffer += decoder.decode(chunk.value, { stream: true });
          boundary = EVENT_END.exec(buffer);
        }
        const end = boundary.index + boundary[0].length;
        if (end > MAX_EVENT) throw new Error("OpenRouter event exceeds limit");
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end);
        const data = raw.split(/\r\n|\r|\n/).filter(line => line.startsWith("data:") || line === "data")
          .map(line => line.slice(5).replace(/^ /, "")).join("\n");
        const outcome = data === "[DONE]" ? "completed" : data ? observer.observe(data) : null;
        if (outcome) {
          // Persist the final accounting verdict before telling the client the stream ended.
          await stop(outcome);
          target.enqueue(encoder.encode(raw));
          target.close();
        } else {
          target.enqueue(encoder.encode(raw));
        }
      } catch (error) {
        if (stopped) {
          try { target.error(error); } catch { /* Downstream already closed. */ }
          return;
        }
        try {
          await stop(signal.aborted ? abortOutcome(signal.reason) :
            error?.name === "TimeoutError" ? "timeout" : "transport_error");
        } finally {
          target.error(error);
        }
      }
    },
    cancel() { return stop(signal.aborted ? abortOutcome(signal.reason) : "cancelled"); },
  }, { highWaterMark: 0 });
  track(completion);
  return new Response(stream, { status: response.status, headers: response.headers });
}
