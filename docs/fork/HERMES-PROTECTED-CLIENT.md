# Hermes with the Protected Gateway

This trial uses a separate Hermes profile and PipoRouter instance on Linux loopback. The supported request is one non-streaming text turn through Chat Completions. The pilot uses the OpenRouter Budget Manager with an explicit approval for an exact model, endpoint and tariff. Keep the OpenRouter credential in PipoRouter and put only the dedicated local PipoRouter key in Hermes.

## Configure the isolated client

1. Use a private test home and create a clean profile with `hermes profile create piporouter-test --no-credentials --no-skills --no-alias`. Keep existing homes, service units and profile credentials outside the trial.
2. Provision the isolated PipoRouter instance using the [Protected Gateway setup](PROTECTED-GATEWAY.md) and the [OpenRouter route requirements](OPENROUTER-RESOURCE-MANAGEMENT.md). Restrict the local key to the exact model and authorized connection. Use the loopback Chat Completions base URL and a one-request ingress latch during live validation.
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
context:
  compression: false
auxiliary:
  title_generation:
    enabled: false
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

Use the loopback shim for model metadata only if required by the client version. The shim serves the exact model and context window locally. Never configure messaging platforms, jobs or external tools in the test profile. Validate the effective tool schema and non-streaming request at ingress. After the turn, close the CLI, stop both gateways and confirm that the ownership epoch and local listeners closed. Preserve any indeterminate commitment if the provider may have accepted the request.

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

## Priorities for daily use

1. Make context negotiation explicit. Verify model-specific windows, message size limits, accounting across turns and the behavior of auxiliary calls, including title generation and compression.
2. Add protected streaming only with end-of-stream usage, cancellation and indeterminate settlement coverage.
3. Add tool calling with an explicit scope and measured follow-up turns. Each provider submission needs its own authorization, estimation and reservation.

A catalog zero tariff and a zero charge from one generation describe their respective evidence windows and scope. Revalidate the exact route and authorization before every protected dispatch.
