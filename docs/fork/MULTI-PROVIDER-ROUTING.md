# Unified Multi-Provider Routing v1

The isolated Protected Gateway can plan a single protected text request
across one OpenRouter connection and one Gemini Developer API connection.
The initial path uses verified zero-priced OpenRouter variants and a
Gemini project with an approved Free Tier declaration and live verification
of its authorization key, model and unlinked disabled billing. The two
economic conditions are distinct. Neither grants a guarantee about future
provider charges or quota availability. The existing OpenAI, OpenRouter,
Gemini and mixed OpenAI Guard/Budget paths retain their own execution
contracts.

## Inventory and client contract

The loopback harness provisions `budgetExecutionPilot/listener` with
`provider: "multiple"`, a logical model such as `piporouter/free-text`,
and two `routes` entries. Each entry contains `provider`, `model` and
`connectionId`. Use the existing provider evidence, approved tariff,
credential binding, local key restrictions and Budget Manager policies.
The logical name is configured per inventory. The local protected key
must explicitly allow both the logical name and each canonical model it
can reach, and restrict the applicable connections. Explicit requests
for a canonical model can use only that exact provider/model.

The mode is `multi_provider` at the `createProtectedGateway` factory.
Both upstream transports must be explicit IPv4 loopback origins.
The runtime has no environment setting that activates live mixed
dispatch. Use a dedicated disposable SQLite store and synthetic
credentials, as shown in the gateway regression tests. An existing live
Gemini pilot database cannot be reused as this loopback store.

The client contract is Chat Completions JSON with one nonempty user text
message and an explicit positive `max_completion_tokens`. Streaming,
tools, images, system messages and chat history are refused. Each provider
retains its own context and output bounds. Gemini retains its one-submission
allowance across the lifetime of the mixed store. The persisted request
retains the original logical or canonical model identifier, with the
selected provider, connection and sent model kept in the attempt and ledger.

## Admission and diagnostics

The Smart Router evaluates each provider's native candidate and uses
Priority Order across providers. Other strategies are refused in mixed
mode until their cross-provider cost and capacity comparisons can be
defined. Both tariffs must be independently approved. A candidate must
also pass the existing policy, availability, local submission capacity,
context, credential, and current economic evidence checks. Only the
authorized provider applies its own estimation and settlement rules.
The mode refuses a shared budget scope or a scope with commitments from
another provider. It does not create a separate ledger, change calendar
windows, combine quotas, or introduce a paid fallback.

All attempts for one client request share its request ID. The chosen
adapter revalidates selection, policy and economic evidence at the
existing atomic reservation and persistent dispatch barrier. A logical
request can advance to the other eligible provider only after the
previous attempt has a durable, certified `not_sent` finish event and
there is no reservation, or the prior reservation is released without
a barrier. The guard is rechecked before the next dispatch. A timeout,
HTTP response, possible send, missing evidence or unresolved commitment
prevents fallback after an attempt. An ineligible candidate can be
excluded before the first attempt without implying provider availability.

The existing authenticated Smart Router page can display the latest
mixed plan from the isolated protected store. Diagnostics show the
providers, exact models, reasons and candidate selected for admission.
They omit credential and project identifiers, prompt content, and
ledgers. A selection is an advisory historical fact, not a dispatch
authorization or a successful upstream response.

## Gemini for daily Hermes use

The first real Gemini call exercised one text turn. The opt-in [Hermes conversation profile](HERMES-MULTI-PROVIDER.md) extends the loopback contract while the original inventory keeps its one-message profile. Permanent use needs
an explicitly approved submission policy, expiry and refresh for
administrative evidence, provider quota and rate-limit handling, and
review of context limits as history grows. Measure system messages,
assistant history and reasoning without silently deleting content.
Tool calling requires preserving tool-call identity and arguments across
turns with separate admission for each upstream call. Streaming requires
verified usage semantics, cancellation handling and reconciliation when
final usage is missing. Each extension needs separate loopback and live
validation. The existing Gemini pilot keeps its lifetime single-send cap.
