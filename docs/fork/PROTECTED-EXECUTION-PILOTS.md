# Protected Execution Pilot Results

| Date (UTC) | Path | Result |
| --- | --- | --- |
| 2026-12-18 and 2026-12-19 | Step 209, native Quota Guard reference and Smart Router Execution | Each stage made one OpenAI direct submission, returned HTTP 200 and settled 12 input plus 4 output tokens. Both requests used GPT-5.4 nano. The dedicated listener and relay were closed. |
| 2026-12-19 | Step 214, Budget Manager Execution | One OpenAI direct submission returned HTTP 200 and settled 12 input plus 4 output tokens. The 80,000 nano-USD reservation settled at 7,400 nano-USD. Daily and monthly remaining amounts were 992,600 and 9,992,600 nano-USD. No provider-reported amount was available. |

Step 214 used Fixed Daily and the separate `estimated-spend-live-v1` acceptance. The pinned `openai-gpt-54-nano-standard-2026-12-19` tariff, persistent dispatch barrier, complete usage, closed attempt and clean SQLite checks were verified. The one-shot runner reported an immediate shutdown warning while Docker completed removal. Follow-up checks found the container, listener, relay, private socket and lock absent. The coverage epoch was closed.

The private Step 214 runner now waits up to ten seconds for effective shutdown, with bounded Docker and socket checks. A persistent resource or failure to inspect it still fails verification. The delayed-removal and failure cases were tested with synthetic resource checks, without repeating either pilot.

## Gemini Verified Resource Execution, December 23, 2026

The operator submitted one synthetic text request through the isolated
Protected Gateway. The credential was an API-restricted authorization key.
Google's control plane verified the owning project, active inference identity,
and disabled, unlinked billing. The model catalog listed Gemini 3.1 Flash-Lite
with `generateContent`. Remaining provider quota was unknown.

| Evidence | Result |
| --- | --- |
| Upstream HTTP and returned model | HTTP 200, `gemini-3.1-flash-lite` |
| Functional response | Operator observed `OK.` and finish reason `stop` |
| Registry | One request, one dispatch, one closed and completed attempt |
| Provider-reported usage | Five input tokens, two output tokens, zero reasoning tokens, complete |
| Local ledger | Zero nano-USD reserved and calculated, state `measured` |
| Provider-reported charge | Unknown |
| Shutdown | Zero open coverage epochs. The temporary container, relay and sockets were gone. The dedicated private database was preserved. |

The observed response and ledger confirm this pilot only. The provider did
not report an invoice amount. The approved tariff was a Free Tier declaration
and the billing evidence applied to the verified project at evaluation time.
