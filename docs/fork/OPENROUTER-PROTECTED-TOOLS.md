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
after a successful tool call. Server-side tools, plugins, assistant
structured reasoning blocks, multimodal results and tools over SSE
remain outside v1.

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
