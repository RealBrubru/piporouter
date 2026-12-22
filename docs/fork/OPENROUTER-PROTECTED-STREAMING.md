# Protected OpenRouter Streaming v1

The opted-in OpenRouter Budget Manager accepts text Chat Completions with `stream: true`. The JSON path stays available with `stream: false` or by omitting the flag. The protected request checks the same local key, connection, exact model variant, endpoint, tariff, current evidence, body size, context and output cap. The existing Smart Router and Budget Manager reserve the serialized final request and persist the dispatch barrier before the sole upstream POST. The route and price ceilings stay pinned, with provider fallback disabled.

The optional client `stream_options: { "include_usage": true }` is compatible. The gateway relies on OpenRouter's default final usage frame for Chat Completions and omits the deprecated opt-in on the upstream wire. The final usage frame can repeat the finish reason with an empty delta, or use an empty choices array. An HTTP 200 means the transport committed the response headers. The stream can still carry an error before any content or later in generation. [OpenRouter streaming contract](https://openrouter.ai/docs/api_reference/streaming) · [OpenRouter usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting)

## Transport and settlement

- Accept identity-encoded `text/event-stream` on a successful streaming response. Keep the upstream generation header and forward complete SSE events under downstream backpressure. Preserve content and reasoning deltas, provider errors, comments, finish reasons, usage and the completion sentinel. Bound the total response and individual frames; parse monetary fields losslessly for accounting. The transport uses a single direct socket, with no redirect, retry or failover.
- Write a transport acknowledgement and stream state when the provider sends headers. Keep a generation identifier from the header as a tentative correlation key. Compare identifiers from data frames and only settle from an attributable terminal observation with one consistent generation, exact model and provider, expected finish, complete usage and provider-reported cost. Persist the terminal verdict and existing ledger settlement before forwarding the final sentinel.
- Cancel the upstream connection on request abort, response-body cancellation, owner shutdown or the existing total deadline. The owner waits for stream finalizers before releasing the SQLite owner marker. A cancellation before the dispatch barrier can release the reservation as proven-unsent. After the barrier, cancellation, timeout, malformed or truncated SSE, missing usage or uncertain attribution retain the existing financial commitment. Closing a connection is a cancellation request; final billing depends on provider support and work already performed.
- Usage frames made incomplete by interruption remain partial. A repeated terminal frame or a repeated generation ID cannot produce a second settled charge. The same ledger uses the original tariff separately from the provider's reported cost.
- After the attempt ends, operators can run `node scripts/budget-manager-pilot.mjs reconcile PRIVATE_DIRECTORY ATTEMPT_UUID` with the isolated pilot's Node runtime. It retrieves only the stored generation under its still-matching bound credential and compares reported cost and available measured token counts with the local attempt. It keeps the API's model snapshot separate from the alias returned by the response. It makes no ledger changes, including when repeated. An unresolved stream stays unresolved until a separately verified settlement procedure can establish its identity, units, coverage and attribution. A lookup response alone supplies neither admission nor a second charge.

## Pilot evidence

An isolated ARM64 Protected Gateway relayed a synthetic stream to the Hermes terminal. Hermes requested `stream: true` and `stream_options.include_usage: true`, received the answer and completed the turn with one upstream submission and a settled Budget Manager commitment.

One separately authorized live stream passed through the same protected gateway on the verified free NVIDIA route. A bounded SSE client received HTTP 200, reasoning and content frames, `stop`, final usage and `[DONE]`. The Attempt Registry and generation lookup agreed on 20 input tokens and 111 output tokens, including 108 reasoning tokens. The calculated cost and both provider reports were zero. The read-only lookup returned the dated free snapshot. The independent Hermes JSON multi-turn trial received HTTP 429 on its first submission and stopped with an unresolved commitment. Its second and third turns remain unvalidated in live traffic.

## Client scope and follow-up

The isolated Hermes profile can request streaming for this text contract. Disable tools, retries, fallback, background review, compression and automatic titles in the trial. Keep provider secrets in PipoRouter. Client metadata probes can use local fixture metadata; the Hermes process requires only loopback access.

[Protected Tool Calling v1](OPENROUTER-PROTECTED-TOOLS.md) supports JSON
client tools. Streaming tools will need bounded fragment assembly,
explicit client execution policy and separate admission for each
follow-up. Server-side tools remain outside this protected contract.
