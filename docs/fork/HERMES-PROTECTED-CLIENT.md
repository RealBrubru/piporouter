# Hermes with the Protected Gateway

This trial uses a separate Hermes profile and PipoRouter instance on Linux loopback. Each supported request is a non-streaming text turn through Chat Completions. Clients can send text history across separately admitted turns. The pilot uses the OpenRouter Budget Manager with an explicit approval for an exact model, endpoint and tariff. Keep the OpenRouter credential in PipoRouter and put only the dedicated local PipoRouter key in Hermes.

## Configure the isolated client

1. Use a private test home and create a clean profile with `hermes profile create piporouter-test --no-credentials --no-skills --no-alias`. Keep existing homes, service units and profile credentials outside the trial.
2. Provision the isolated PipoRouter instance using the [Protected Gateway setup](PROTECTED-GATEWAY.md) and the [OpenRouter route requirements](OPENROUTER-RESOURCE-MANAGEMENT.md). Restrict the local key to the exact model and authorized connection. Use the loopback Chat Completions base URL and a bounded ingress latch during live validation.
3. Set `HERMES_MODEL_API_KEY` in the test profile's private `.env` (mode 0600). Replace the example model and context values below with the verified route's canonical ID and actual context length. Hermes enforces a minimum context length of 64,000 tokens. The context window and per-request output cap are independent.
4. Start the profile's local session gateway and wait for readiness. Launch the classic terminal from the same test home. Keep the trial network limited to loopback, with provider access managed by PipoRouter only.

Example profile configuration:

```yaml
model:
  provider: custom:piporouter
  default: openrouter/fixture/short:free
  base_url: http://127.0.0.1:24142/v1
  api_mode: chat_completions
  api_key: ${HERMES_MODEL_API_KEY}
  streaming: false
  context_length: 262144
providers:
  piporouter:
    api: http://127.0.0.1:24142/v1
    key_env: HERMES_MODEL_API_KEY
    api_mode: chat_completions
    extra_body:
      max_tokens: 256
      reasoning_effort: low
agent:
  api_max_retries: 1
  auto_recovery_cycles: 0
  max_turns: 1
  reasoning_effort: low
platform_toolsets:
  local: []
  cli: []
toolsets: []
fallback_providers: []
compression:
  enabled: false
auxiliary:
  title_generation:
    enabled: false
  background_review:
    enabled: false
memory:
  memory_enabled: false
display:
  streaming: false
gateway:
  standalone: true
```

From the isolated Hermes root, run the session gateway in one terminal and the CLI in another:

```sh
hermes -p piporouter-test gateway run --sessions-only
hermes -p piporouter-test chat --cli
```

Use the loopback shim for model metadata only if required by the client version. The shim serves the exact model and context window locally. Never configure messaging platforms, jobs or external tools in the test profile. Validate the effective tool schema and non-streaming request at ingress. After the trial, close the CLI, stop both gateways and confirm that the ownership epoch and local listeners closed. Preserve any indeterminate commitment if the provider may have accepted the request.

## Validation

On 2026-12-21 the ARM64 pilot completed one interactive text turn in
loopback and one real OpenRouter text turn. The live route was
`nvidia/nemotron-3.5-lightning:free` on `nvidia/nvfp4`, with a fresh
zero tariff and support for low reasoning effort. Hermes received
`OK` over HTTP 200. The Attempt Registry recorded one submission
with complete usage of 820 input tokens and 118 output tokens,
including 115 reasoning tokens. The reservation settled at
0 nano-USD. The response and the read-only generation lookup
reported USD 0 for the same generation. The generation lookup
identified a dated snapshot of the free model. The isolated
session, relays and ownership epoch closed.

The Hermes release used in the trial requires a standalone local
session gateway for this detached profile. The verified context pin
avoids the client's 16,384-token default. The Ollama-specific context
option emits an additional provider parameter and is outside this
contract. Automatic titles are disabled because they can dispatch
a separate auxiliary request.

## Multi-turn context and accounting

The protected OpenRouter adapter accepts string content in user, system
and assistant messages. An assistant history must follow a user message
and leave the current user message last. A text assistant message may
carry one plain-text OpenRouter reasoning alias, `reasoning` or
`reasoning_content`, on an endpoint that advertises reasoning. The
gateway forwards the alias and its value unchanged and includes them
in the input estimate. If Hermes supplies both aliases with identical
text, the gateway sends that text once as `reasoning`. Conflicting alias
values and structured reasoning blocks are rejected.
Tool messages, tool call metadata,
structured responses, non-text content and streaming are outside this
contract. The OpenAI direct request contract is unchanged.

Hermes sends its system text and conversation history on each turn. The
gateway preserves their order and content. It estimates the final
serialized upstream body with the authorized byte-padding profile,
then checks the configured body and output limits, endpoint input and
output limits, and the smaller of the catalog and endpoint context
windows when both are known. An absent endpoint input limit remains
unknown. If every candidate exceeds its bounds, the gateway rejects the
request with `openrouter_context_unavailable` before reservation or
dispatch. An oversized request is rejected as a whole. The preflight
estimate and measured provider usage remain
separate. Measured reasoning tokens are included in reported completion
tokens and are accounted only once.

A turn receives a fresh authorization check, a separate reservation and
a new Attempt Registry record when admitted. The previous turn's
receipt provides no admission for the next one. The isolated trial
revalidates the exact route, credential and zero tariff immediately
before each permitted turn. The gateway still checks the tariff, route,
capacity and authorization at reservation and at its persistent dispatch
barrier. The live trial relay permits up to three ordered turns. It blocks
auxiliary requests and Hermes itself has no external egress.

### Validation boundary

The 2026-12-21 multi-turn pilot confirmed three text turns in loopback.
In the live run, the first turn returned `OK`, completed measurement
and settled at 0 nano-USD. Its response and generation lookup both
reported USD 0. The test relay rejected the second request locally
when the returned assistant history acquired reasoning metadata.
Only the first turn reached OpenRouter. The client sent no retries.
The plain-text alias compatibility change was then tested using
synthetic reasoning responses, including the pair of equivalent
aliases emitted by the terminal client. Real multi-turn reasoning replay
remains to be validated in a separate trial.

[OpenRouter reasoning history](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#chat-completions)

### Auxiliary request contracts

- Automatic title generation sends a separate Chat Completions request.
  In the interactive trial it used a system and user message,
  `reasoning_effort: none` and a structured `response_format`.
  The pilot rejected this request locally and disables the feature with
  `auxiliary.title_generation.enabled: false`.
- Hermes's context compression can run before or after ordinary turns or
  through explicit compression commands. The summarizer may resolve an
  auxiliary provider and construct a separate request with different
  prompts and output settings. The trial disables automatic compression
  using `compression.enabled: false` and does not issue compression
  commands. A context refusal ends the trial without another submission.
- Background review and memory are disabled for this profile. Model
  discovery can issue GET requests, which the relay serves with local
  metadata for the approved model. The relay checks the entire expected
  text-turn sequence. Other HTTP operations or payloads stay local and
  cannot reach OpenRouter. A production integration needs an explicit
  operation scope and individual admission and accounting for every
  auxiliary provider submission.

## Priorities for daily use

1. Implement protected SSE using the same dispatch barrier and ledger.
   Validate response status and encoding before forwarding events. Keep
   event framing and buffering bounded, and observe mid-stream errors
   even after HTTP 200. Settle only from attributable terminal usage.
2. Propagate client cancellation and disconnects to the active upstream
   operation. Release only when the request is proven unsent. Preserve
   the commitment after possible dispatch if terminal usage is absent,
   partial or inconsistent. Test cancellation before the barrier, after
   send, mid-stream and after final usage. Treat provider cancellation
   support as endpoint-specific.
   [OpenRouter streaming](https://openrouter.ai/docs/api_reference/streaming)
3. Enable tool calling behind explicit client and tool policy. Require
   independent planning, reservation, dispatch barrier, and settlement
   for every model round trip, including after a tool response. Keep
   tasks bounded by both a submission limit and the financial ledger.
4. Extend context management with verified per-model windows and
   separately authorized summaries. Validate long transcripts, cache
   classifications and comparisons across model changes before enabling
   automatic compression.

A catalog zero tariff and a zero charge from one generation describe their respective evidence windows and scope. Revalidate the exact route and authorization before every protected dispatch.
