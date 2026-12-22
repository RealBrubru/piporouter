# Protected OpenRouter Tool Calling v1

The opted-in OpenRouter Budget Manager supports client-side function
tools on JSON Chat Completions. Submit one or more function definitions
in `tools` and optionally select `auto`, `none`, `required` or one declared
function with `tool_choice`. Keep the definitions in the follow-up
request, including when `tool_choice: "none"` requests the final answer.
The PipoRouter transports the model's request and the client's result.
The client owns validation of arguments against the application schema,
execution, permissions and any effects.

Admission requires fresh authenticated catalog and endpoint evidence
advertising the requested parameters, plus the existing connection,
exact model, rate and financial authorization. Multiple calls in one
completion require `parallel_tool_calls: true` and explicit support on
both the model and the endpoint. A historical parallel round also
requires support on the selected route. The gateway checks unique call
IDs, declared function names, JSON object arguments and exact matching
result IDs. Results for parallel calls may arrive in any order; all
must appear before another text message.

Function definitions, argument strings, tool results and IDs retain
their content on the wire. The gateway parses the argument JSON to
check its shape and forwards the original string, including whitespace.
Response validation rejects unknown functions, unexpected parallelism,
legacy function calls, conflicting call IDs and malformed argument
strings. The validation is scoped to the request transcript. It does
not certify that an earlier tool ran.

Each protected POST gets its own selection, authenticated evidence,
quote on the complete serialized body, reservation, durable dispatch
barrier and terminal accounting. A valid `tool_calls` finish with
attributable complete usage settles that submission before the client
continues. A malformed or untrusted response keeps the ledger
commitment outstanding after possible dispatch. The follow-up
travels through the same checks, even when it comes immediately
after a successful tool call. Server-side tools, plugins, multimodal
results and tools over SSE remain outside v1. A JSON tool round can
carry OpenRouter's documented assistant `reasoning_details` back on the
matching tool-call message. The gateway preserves block order and fields,
checks endpoint reasoning support and includes those bytes in context and
reservation estimates. The tool result and its ID are still mandatory.

[OpenRouter client tool calling](https://openrouter.ai/docs/guides/features/tool-calling) ·
[OpenRouter Chat Completions contract](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion)

## Streaming tool calls

A later increment needs to assemble and validate choice-indexed tool
call ID, name and argument fragments, with bounded buffers and terminal
`tool_calls` completion. The client must wait for the complete validated
envelope before running a tool. Cancellation, malformed fragments and
missing usage must preserve indeterminate exposure after possible
send. Follow-up model calls need their own independent admission and
settlement. The same generation must never be settled twice.

Keep the separate real Hermes multi-turn text trial on the backlog
until all turns have completed through an approved live route.

## Validation status

The isolated Hermes `piporouter-test` profile completed a synthetic
sum through the actual gateway over loopback. Hermes executed the
sole local tool once, received `7` after two independent settlements
and ran with tool discovery and auxiliary requests disabled. Hermes
may serialize the argument object differently when rebuilding history.
The gateway preserves the argument string it receives in each direction.

In the live free-route trial, OpenRouter returned HTTP 200 and the
generation metadata reported `tool_calls` and USD 0. The gateway could
not validate the completion for forwarding and returned HTTP 502.
The original tool envelope was unavailable from the read-only metadata
APIs. The pilot kept the commitment indeterminate and stopped after
one submission. The complete live tool round trip is still pending.


## Isolated pilot diagnostics

For a dedicated Budget Manager pilot with a separate store, loopback listener
and private container tmpfs, set `PIPOROUTER_ISOLATED_TOOL_PILOT_DIAGNOSTICS=1`
for that process only. Before response validation the gateway records up to
eight structural summaries in `/dev/shm/piporouter-tool-pilot.jsonl` (mode
`0600`). It records field types, capped counts and comparisons with the
declared functions and transcript. It stores no content, headers,
credentials, argument values, identifiers, reasoning payloads or arbitrary
field names. The file expires in 15 minutes, is removed on gateway shutdown
and disappears when the disposable container is removed. Inspect or extract
a sanitized conclusion before stopping the pilot. Do not archive the
temporary capture. This opt-in is disabled in ordinary installations.

The accounting comparison for the earlier real attempt matched the generation
ID and native input and output counts. The administrative endpoint reported
USD 0 but named a different snapshot from the requested route. The local
receipt remains unattributed. The existing read-only comparison therefore
does not promote that attempt to measured spend or a completed tool round.

[OpenRouter reasoning details contract](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#reasoning-details-api-shape)

## Compatibility follow-up

The next isolated Hermes trial reproduced the gateway rejection on the
same free NVIDIA route. The structural capture showed one valid
function call with null content and a numeric `index` inside the tool
call. The original validator's allowed fields excluded that index.
The JSON gateway now accepts the optional index only when it equals
the call's zero-based array position. It forwards the ID, arguments
and optional index unchanged. A conflicting index remains invalid.

The trial stopped after the first upstream submission. The generation
lookup reported USD 0 and the gateway kept the commitment
indeterminate. The index fix was verified with synthetic responses
and an isolated Hermes tool round trip. The complete live tool round
trip still needs validation. The Hermes test process opted into the
OpenRouter reasoning carriers for its loopback custom URL. That
isolated setting did not change the installed Hermes profiles.
