# Hermes Multi-Provider Integration

The isolated, JSON-only Protected Gateway can serve a dedicated Hermes
profile using `piporouter/free-text`. OpenRouter retains its approved
free variant and exact endpoint. Gemini retains independent evidence of
the key, project, service account, model, disabled unlinked billing and
the separately declared Free Tier tariff. Provider usage is data about
a generation, while invoiced charges remain a separate fact. Consult
the current [Gemini terms](https://ai.google.dev/gemini-api/terms) and
[OpenRouter data policy](https://openrouter.ai/docs/guides/privacy/data-collection)
for each route before sending real data. Use synthetic prompts for the
initial trial.

## Context and tool contract

The opt-in Gemini path maps leading system messages to
`systemInstruction`, user and assistant messages to ordered native
`contents`, and one client function per assistant step to
`functionCall` and `functionResponse`. Tool declarations use
`parametersJsonSchema`. The client executes each tool and supplies its
result as a string in the native response object's `output` field.
The gateway forwards no tool execution. Parallel tools, server tools,
multimodal parts, streaming, and unsupported request fields are refused.
The Hermes reasoning effort must be explicitly approved in the Gemini route
(`route.thinkingLevels`) and maps to the corresponding native thinking
level. Unsupported choices are refused. Output aliases `max_tokens` and `max_completion_tokens` must agree
when both appear. The provisioned limit and the model's evidenced
input/output bounds both apply, up to 1,024 output tokens. The estimate
includes the final wire body, system instructions, tool definitions,
history, results, and opaque metadata.

When a Gemini assistant turn includes signed or opaque parts, the JSON
client receives an opaque `reasoning_details` record tagged
`piporouter-gemini-v1`. A gateway MAC binds the native ordered Parts
to the connection, canonical model and authorization revision. On
replay the gateway checks the assistant text and tool call against the
original Parts. The client sees a namespaced call ID and the native
call ID is retained in the Parts and echoed to the provider when
present. Provider thought signatures remain unchanged. A tool call
requires the thought signature in this profile. An invalid envelope,
conflicting transcript or missing required metadata is refused.
The gateway keeps these Parts out of the Attempt Registry and
administrative diagnostics. [GenerateContent API](https://ai.google.dev/api/generate-content)
and [Function calling](https://ai.google.dev/gemini-api/docs/function-calling).

A history consisting of plain system/user/assistant text can be
considered for either approved route. The original text and roles are
retained in each adapter's request representation. Provider-specific
assistant metadata and tool turns require their originating route.
A Gemini tool ID with a missing envelope still binds the attempt to
Gemini, where validation refuses it. Incompatible mixed histories are
refused. Hermes must retain the complete assistant message and start a
new conversation when changing an incompatible route. A response with
a valid tool call is one submission. Returning a tool result to continue
is a second, independently admitted submission.

## Provisioning, limits and identity

The mixed inventory opts in with `conversations: true`; the Gemini
budget binding explicitly accepts `route.conversation: true`.
Tool calling also needs `route.toolCalling: true`, reflecting a
reviewed model capability. Gemini model listing establishes the
generation method and token limits. Tool support is a separate
approval. Both connections have separate accepted tariff revisions,
budget scopes, and a restricted local key. Set the scope's daily
submission limit through the Budget Manager repository, including
zero-price calls. Known project/model quota exhaustion blocks Gemini.
The declared provider reset remains Pacific time. Budget windows and
daily counters remain local policy windows. Unknown provider capacity
requires approved Cold Start. An HTTP 429 records a bounded cooldown
from Retry-After or a local default, preserves possible exposure,
and stops the request. Unresolved Gemini commitments block later
submissions in the conversation scope pending reconciliation. The
original single-submission Gemini store and its limits remain separate.

The current real verifier uses a private short-lived token file.
Restrict a future issuer to impersonating the existing scoped verifier,
with API Keys, Resource Manager, narrowly scoped IAM read and
billing-read permissions as documented in the dedicated pilot. Use
atomic replacement before expiry and keep the gateway as a reader.
For unattended operation, evaluate Workload Identity Federation from
a trusted workload identity and bind impersonation only to the
verifier. Provisioning that identity and testing revocation and token
refresh are prerequisites for live daily use. The loopback profile
uses synthetic evidence and creates no new Cloud or administrative
credentials. [Workload Identity Federation](https://cloud.google.com/iam/docs/workload-identity-federation)

## Loopback acceptance

Run the gated Vitest scenario `serves the isolated Hermes loopback probe`
with `PIPOROUTER_HERMES_FIXTURE` set to a new private, shared directory.
It provisions a disposable SQLite database, two synthetic upstream
routes, and the protected gateway on `gateway.sock`. Select initial
priority with `PIPOROUTER_FIXTURE_PRIORITY=gemini` or `openrouter`.
Run this fixture in a container with `--network none` and mount only
the source and the shared fixture directory. Wait for `gateway.sock`,
then run the pinned Hermes virtual environment's Python on the host:

```sh
"$HERMES_PYTHON" -IB scripts/hermes-multi-provider-probe.py \
  "$HERMES_SOURCE" "$FIXTURE_DIRECTORY"
```

The probe uses a separate profile, a loopback relay, synthetic
credentials, JSON, and the single deterministic `local_sum` tool.
It asks Hermes to remember a synthetic string and then add 17 and 25.
The test verifies the chosen provider, preserved context and signatures,
and three separate settled submissions. It closes the relay and fixture
after completion. Use a fresh directory for the other priority.

The standard mixed gateway remains loopback-only. The [one-off validation harness](MULTI-PROVIDER-LIVE-VALIDATION.md) has explicit operator admission and a dedicated capped ledger. Live Hermes rollout still
requires an approved verifier renewal mechanism, independently verified
route approvals, and a separately authorized trial. Streaming and
parallel tools remain future work.
