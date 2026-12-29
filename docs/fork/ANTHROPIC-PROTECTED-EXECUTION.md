# Anthropic Protected Execution v1

Step 239 implements the JSON execution contract using the official Claude
Messages wire format with a disposable SQLite store and a loopback upstream.
The original loopback gateway accepts an explicitly restricted PipoRouter key for one
`anthropic/claude-sonnet-5-6` candidate and produces one Messages API
request. The original Sonnet route refuses startup without a literal loopback origin.
Step 238 remains read-only. No operational billing scope is imported
into this experiment.

## Admission, transport and accounting

- Eligibility Policies and Smart Router select only the provisioned
  connection and model. Budget Manager requires explicit monetary consent and
  an approved policy and tariff revision. Cold Start must be explicitly
  enabled and only allows the availability gap. Before transmitting, the
  owner revalidates the local key, connection and credential, authenticated
  organization and workspace evidence, model and rates, UTC budget window,
  consent and available capacity. The Attempt Registry and Budget Manager
  record possible dispatch atomically before the transport runs.
- The final body is one text-only user message with the exact model, global
  inference, standard service tier and low-effort adaptive thinking. The
  configured output cap covers visible output and thinking. Requests with
  history, tools, streaming or client-specified fallbacks are rejected.
  The single-use HTTP transport forwards only the dedicated developer key
  and fixed provider headers. It never follows redirects or retries.
- The initial input reservation uses the published model ceiling of 1 million
  input tokens at the highest supported input rate (1-hour cache writes),
  plus the full selected output cap. This is intentionally conservative.
  For a 32-token cap at the reviewed standard rates, the local reservation
  is USD 4.00032. The reservation is not the expected charge, final invoice
  or proof of prepaid balance. Prompt size is separately limited before
  dispatch.
- On a scoped response, uncached input, cache reads, 5-minute writes,
  1-hour writes and output settle independently in nano-USD at the pinned
  tariff. The total output already includes thinking. Incomplete cache
  lifetime breakdown or unexpected billing metadata prevents measured
  settlement. Preserve larger observed use rather than capping it at the
  estimate. Duplicate transport request or message IDs in the same
  organization cannot settle twice.
- Timeout, cancellation, redirects and provider errors after possible
  sending retain the financial commitment. An unresolved commitment blocks
  further dispatches for the scope. Cancel before the persisted barrier or
  refuse on revalidation and release only with proof that no send occurred.
  The Registry preserves sanitized provider request and message IDs when
  available. A finished local response can still have unknown usage or cost.
- Usage & Cost Analytics remain aggregate evidence by billing scope and
  period. They do not identify a local request by coincident time or
  token totals. Provider pre-credit cost, local measured cost, actual
  provider charge and available credit remain distinct.

[Messages API](https://platform.claude.com/docs/en/api/messages/create) ·
[Service tiers](https://platform.claude.com/docs/en/api/service-tiers) ·
[Thinking configuration](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration) ·
[Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)

## Future live acceptance procedure

The fixed Haiku pilot in [Step 239.1](ANTHROPIC-HAIKU-PILOT.md) implements a
separate manual path. The Sonnet loopback experiment retains the ceiling
reservation described above. The following general gates apply to either model.

1. Create a fresh isolated owner and dedicated Console workspace. Provision
   a developer API key and a restricted PipoRouter API key through private
   files and the existing isolated gateway mechanisms. Keep the Collector's
   admin key separate. Do not reuse a key from a conventional connection.
2. Validate the native read-only verifier against the dedicated account
   before opening the live gate. Verify the actual developer key against official organization and
   model APIs and independently establish the exact workspace from applicable
   provider evidence. Confirm the supported standard service tier, global
   pricing, model input and output limits and approved current tariff. Refuse
   on any missing or conflicting evidence. The test verifier is a fixture
   and is not eligible for live dispatch.
3. Require separate authorization for one possible submission, its model,
   workspace, tariff and budget. Use a freshly provisioned live store with a
   dedicated owner and a persisted one-submission cap. The initial useful
   output cap is 32 tokens. If the approved local budget cannot accommodate
   the conservative input reservation, stop before submission.
4. Send only a synthetic text request asking for OK. Capture the selected
   scope, reservation, barrier, transport receipt, use and settlement.
   Disable ingress after the request. On cancellation, timeout, error or
   unclear billing, preserve the evidence and stop. Review later official
   analytics as aggregate evidence. Do not make additional calls to obtain
   matching data.

## Excluded capabilities

Claude Agent SDK authentication through a subscription and through a
Console key have separate economic scopes. Session-level estimate controls
such as `maxBudgetUsd` can overshoot and cannot replace pre-send admission
for every physical call. Agent SDK execution, tool loops, multimodal input,
and protected SSE are future work. A protected stream will require cumulative
usage tracking, propagation of cancellation, and explicit incomplete
settlement after an error or disconnect. Tool calls and results will require
independent admission for each subsequent submission.

[Agent SDK plan accounting](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) ·
[Agent SDK cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking)
