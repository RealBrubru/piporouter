# GitHub Copilot integration review

This review prepares a protected execution experiment. It does not
introduce an inference adapter or authorize calls.

| Path | Identity and models | Streaming, tools and cancellation | Accounting and integration fit |
| --- | --- | --- | --- |
| Copilot SDK | Explicit per-user OAuth, GitHub App user token, or supported fine-grained execution PAT. Disable logged-in-user fallback. Discover account-visible model IDs, capabilities, billing and policy with the SDK. Organization installation auth and BYOK are different economic scopes. | Session events with text deltas, custom tool handlers and in-flight abort. Keep permission handling deny by default and explicitly restrict tool inventory, MCP, workspace and subprocess access. | `assistant.usage` is a per-model-call event, including subagents, and is ephemeral. Session metrics and usage checkpoints cover session totals. Capture both with deduplication. Quota and published prices are estimates or observations. This is the best documented option for an isolated spike, pending a bounded-call contract. |
| Copilot CLI | OAuth or a dedicated supported execution token. Use a clean isolated CLI home, remove ambient credential fallback and pin an exact model supported for the account. | Interactive or headless agent, with tool execution and permission controls. Initial tool allowlist is not a process sandbox. Cancel through the supported session or process interface. | Personal GitHub-authenticated programmatic use can consume subscribed AI Credits and incur additional usage. The CLI agent can call the model more than once per prompt. CLI session totals and console output are weaker evidence for per-attempt settlement. |
| Copilot CLI ACP | Inherits Copilot CLI authentication. Negotiate ACP capabilities and verify model selection in the pinned Copilot CLI before sending. | NDJSON/JSON-RPC session and tool updates over stdio, with permission requests. ACP v1 specifies `session/cancel`. Check support and cancellation behavior on the pinned agent. | ACP is a client-to-agent protocol. Usage or tool updates alone do not prove a provider submission, tariff or charge. Prefer a separate ACP agent integration when Hermes supports the required client behavior. It does not have the existing Protected Gateway Chat Completions contract. |

[SDK authentication](https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/authenticate) ·
[SDK and CLI compatibility](https://docs.github.com/en/copilot/how-tos/copilot-sdk/troubleshooting/compatibility) ·
[SDK usage and billing](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/usage-and-billing) ·
[CLI authentication](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli) ·
[Copilot ACP server](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) ·
[ACP v1](https://agentclientprotocol.com/protocol/v1/overview)

## Admission gaps

A Copilot agent turn may contain multiple provider calls through the
runtime's agent loop. The published SDK session limit is a soft cap.
The runtime checks usage after each model response, so that response can
already exceed the configured amount. Abort and disconnect do not establish
that a provider submission or charge was avoided. The analytics events,
session credit totals and personal billing reports have different scopes.
A confirmed invoice needs payment evidence. [Agent loop](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/agent-loop) ·
[Session limits](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/session-limits)

For Step 235, start in loopback with the SDK and pinned CLI, a dedicated
execution identity, one reviewed model and a toy request. Test whether
the execution interface can enforce one upstream call, associate that
call and usage with the reservation, and reliably handle cancellation,
missing telemetry and ambiguous dispatch. Do not offer this as
Protected Gateway execution until there is proof of a hard pre-send
admission boundary, or an explicitly approved alternative contract with
an enforceable exposure bound. Keep agent-mediated fallback, automatic
tools, subagents and hidden follow-up calls out of that evaluation.
Personal read-only billing credentials use `Plan: Read` and must never
be used for SDK, CLI or ACP execution.

The current Hermes Chat Completions client would need a translation
layer with explicit semantics and separate acceptance. A BYOK Copilot
client using the PipoRouter OpenAI-compatible endpoint is a reverse
integration and charges the configured model provider. It does not
spend the user's personal Copilot allowance.

Use the supported authentication flow for the account owner and keep
subscriber access separate across users. Review Section J, individual
data-use settings and applicable provider terms before sending user
content. A documented SDK integration does not itself authorize
redistribution or shared subscriber access. [GitHub Terms of Service](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#j-ai-features-training-and-your-data) ·
[Additional product terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#github-copilot)

## Step 235 v1 proposal

Pin the official TypeScript SDK and compatible CLI runtime. Begin with
one text-only session, one explicit model and a sterile workspace. Disable
logged-in-user fallback, automatic tools, MCP, subagents, autopilot and
automatic continuation. Use separate execution and billing identities.
Keep the initial harness off the provider network. Do not classify SDK
session creation or a turn prompt as a provider dispatch.

### Admission and attribution

Before a turn can start, evaluate local key policy, entitlement scope,
approved model and tariff revision, maximum context/output, evidence age,
remaining allocation and the explicit overage authorization. Serialize
admission under the verified financial scope and reserve the worst
supported exposure with Budget Manager. A provider-facing barrier must
still count and authorize **each** physical attempt atomically, including
model retries and calls made by session internals. Deny a second eligible
model call in the first pilot. No documented SDK hook has been identified
that is guaranteed to run before every upstream model send. The prompt
transformation hook applies at the submitted-message boundary. Tool hooks
apply to tool execution. Neither proves coverage of the runtime loop.

An approved transport boundary must be unbypassable, know whether a
send is possible and allow verification of request shape and bound
before transmission. A BYOK local endpoint gives a useful wire fixture
but changes the billing scope. It cannot establish that a GitHub
subscription dispatch passes an equivalent gate. Keep the personal
subscription path at `dispatch: not_authorized` unless GitHub documents
such a boundary and a pinned runtime passes the contract tests. A
separate turn-level product would need an independently enforceable
cost bound and explicit acceptance. The SDK session limit is evaluated
after a model response, so it cannot certify that bound.

Subscribe to `assistant.usage` before admitting any prompt. Correlate
its optional `serviceRequestId`, `providerCallId` and `apiCallId` in the
same authority, account and session. Preserve the runtime event ID
and any agent/turn attribution separately. Persist the receipt before
delivering content and deduplicate on verified stable identities.
Do not create identities from timing, model or token counts. Record a
separate local attempt for each observed model submission, including
runtime-driven calls. Events without definitive identity or gap-free
coverage remain indeterminate. An acknowledged cancel or `session.idle`
does not prove that a preceding request went unsent.

Normalize precision-preserving native charge evidence, such as
`copilotUsage` when attributable and dimensionally understood. The
legacy `cost` multiplier is not a credit charge. Use a fenced
`session.usage.getMetrics` / `totalNanoAiu` delta as a session cross-check
and as session-only evidence when per-call completeness is unavailable.
Never add the delta to individually counted events. Compare the
read-only billing reports out of band by billing scope, model and UTC
month. These aggregates do not settle a specific request by themselves,
and a final payment amount requires a receipt.

### Loopback acceptance

Use the official SDK against a synthetic stdio runtime and a loopback
upstream counter. Add an optional separate test using the pinned CLI
with an explicitly local BYOK endpoint and no provider route or real
credentials. Distinguish successful synthetic coverage of the harness
from verified subscription transport coverage. Tests should exercise:

- An eligible admitted send and an ineligible or stale candidate with no send.
- An attempted second upstream call after a tool, replan, retry, subagent
  or background/compaction action. Verify the counter does not increment.
- Duplicate and out-of-order usage, lost telemetry, missing request IDs,
  mismatched sessions and conflicting session checkpoints.
- Budget races across sessions, day/month boundary, credential and tariff
  changes, overshoot beyond a soft cap, and fail-closed behavior.
- Cancellation before dispatch, cancellation after possible dispatch,
  and retaining an indeterminate commitment across process restart.
- One measured call reconciled without counting its event, session delta
  and billing aggregate more than once. Keep zero and unknown distinct.

Go for the offline SDK contract spike. Keep live personal-subscription
Protected Execution closed pending proof of per-send admission and
attributable bounded exposure.

[SDK hooks](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/hooks) ·
[Agent loop](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/agent-loop) ·
[Streaming and per-call events](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/streaming-events#assistantusage) ·
[SDK usage metrics](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/usage-and-billing) ·
[Session limits](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/session-limits)
