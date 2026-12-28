# GitHub Copilot integration review

This review records an offline SDK adapter and its protection boundary.
Production Copilot execution remains `dispatch: not_authorized`.

| Path | Identity and models | Streaming, tools and cancellation | Accounting and integration fit |
| --- | --- | --- | --- |
| Copilot SDK | Explicit per-user OAuth, GitHub App user token, or supported fine-grained execution PAT. Disable logged-in-user fallback. Discover account-visible model IDs, capabilities, billing and policy with the SDK. Organization installation auth and BYOK are different economic scopes. | Session events with text deltas, custom tool handlers and in-flight abort. Keep permission handling deny by default and explicitly restrict tool inventory, MCP, workspace and subprocess access. | `assistant.usage` is a per-model-call event, including subagents, and is ephemeral. Session metrics and usage checkpoints cover session totals. Capture both with deduplication. Quota and published prices are estimates or observations. This is the option exercised in the loopback investigation below. |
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

## Step 235 offline experiment

The lab pins `@microsoft/copilot-sdk@2.0.16` with its matching packaged
in-process runtime. It starts an empty client with logged-in-user fallback
disabled, CAPI disabled, an explicit local BYOK model, and a sterile runtime
directory. The default fixture enables zero tools. The tool fixture grants
permission for a single synthetic sum handler. All traffic stays inside a
disposable container started with `--network none`; the request handler
allows exactly the configured HTTP loopback Chat Completions endpoint,
rejects redirects and WebSockets, and does not forward authentication headers.
There is no gateway route or runtime flag for Copilot execution.

GitHub's SDK offers model discovery through `listModels` and model selection
through session options. The lab verifies the selected synthetic model via
`session.rpc.model.getCurrent` and the actual request body. Discovery of the
subscriber's entitled models requires a separate approved execution identity
and was not exercised here. A future execution adapter must use a supported
explicit user token or OAuth identity with logged-in-user fallback disabled.
The personal Collector's `Plan: Read` credential is for read-only billing.
It is outside the execution credential path and is never loaded by the lab.

### Three boundaries

1. **Turn admission.** The lab binds a caller-owned turn to one SDK session.
   A refused turn never invokes the SDK. Future gateway integration must
   evaluate the local key, Eligibility Policies, exact approved candidate
   and financial scope before submitting a turn.
2. **Submission admission.** The experimental `CopilotRequestHandler` is
   documented at the runtime model layer for BYOK and the Copilot service
   (CAPI), for HTTP and WebSocket. Its HTTP callback supplies a physical
   request ID and can expose a session ID and a logical invocation ID. The
   latter is shared by physical retries. The lab checks the final wire model
   and output cap and obtains a synchronous admission decision before each
   loopback send. There is no default forwarding. A tool turn produced two
   separate sends when allowed. With a limit of one, the SDK attempted a
   continuation and the loopback server received exactly one request.
   An attempt recorded before transmission remains possible on timeout.
3. **Post-execution reconciliation.** The callback's request ID and a
   provider's receipt ID are separate identities. An attributable receipt
   needs a verified association with the local attempt, session, selected
   model, and credential scope. Usage events and idle notifications are
   post-send signals. BYOK reported tokens but AI Credits were unavailable.
   A disposable SQLite test reuses Attempt Registry to record possible
   dispatch before transmission and recover unknown use as indeterminate.
   Journal recovery and hard process exits are also exercised by the
   existing Attempt Registry regression suite.

The eventual financial boundary must use existing eligibility, routing,
reservation and Attempt Registry mechanisms. Before forwarding, revalidate
the approved model, tariff, evidence and authorization, and enforce a
persisted per-submission exposure bound under an exclusive financial scope.
Budget Manager currently reserves nano-USD. No authority in this experiment
converts AI Credits to USD or reserves native Copilot credits against that
ledger. Addition of a second ledger is outside this change.

### Usage and evidence

The offline normalizer exercises fixtures for `assistant.usage` with
`copilotUsage.totalNanoAiu`. Accept only exact nonnegative quantities with
complete usage status. One billion nano-AI units represents one AI Credit.
Keep input, output and cache counts, per-submission estimate and observed
amount, and scope-specific identities separate. Cache reads are included in
the SDK input count. Compare the estimate and observed amount without
capping or rounding observed use. The legacy `cost` multiplier and reported
USD remain separate from credit usage.

Deduplicate per attributed receipt, retain conflicts and unknowns, and leave
identity gaps unresolved. The lab exercises reordered receipts, exact zero,
unsafe integers and observed consumption exceeding the estimate. A complete,
fenced session checkpoint is an independent cross-check and is never added
to the individually attributed events. Collector reports remain historical
aggregate evidence. They cannot settle an individual submission or establish
the composition of a final invoice. The effective plan, included allotment
and available balance remain unknown from the Step 234 evidence.

### Verification and decision

Verified with the official runtime in Linux ARM64 loopback: session startup
and teardown, explicit selection, text streaming, multi-turn history,
automatic tool continuation, refusal before sending, physical send limits,
cancel and timeout. The test dependency is scoped to `tests/copilot-sdk`
and is outside the application's dependency tree. To repeat, run
`npm --prefix tests/copilot-sdk ci --include=dev --ignore-scripts` to obtain
verified packages, then run `node --test tests/copilot-sdk/adapter.test.mjs`
with Node.js 22.23.5 in a disposable Linux environment without external
network access. No operational credentials are needed.

**No-go for protected execution through a Copilot subscription.** The native
path was not exercised. The loopback result establishes a BYOK hook boundary
for the traffic tested. Native coverage of retries, reconnects, hidden or
auxiliary model calls and separately metered runtime tools remains unproven.
Binding every such send to an admitted turn, an enforceable credit bound
and a durable attributable receipt also remains open. SDK session credit
limits are checked after the model responds. An abort after possible
dispatch does not release exposure. A future observed-execution mode would
require separate authorization and would carry a different financial
contract. No live pilot is ready for approval.

[Official SDK request handler](https://github.com/microsoft/copilot-sdk/blob/main/nodejs/src/copilotRequestHandler.ts) ·
[Official SDK changelog](https://github.com/microsoft/copilot-sdk/blob/main/CHANGELOG.md) ·
[SDK usage events](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/streaming-events#assistantusage) ·
[SDK usage metrics](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/usage-and-billing) ·
[SDK session limits](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/session-limits)
