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
