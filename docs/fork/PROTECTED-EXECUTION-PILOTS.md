# Protected Execution Pilot Results

| Date (UTC) | Path | Result |
| --- | --- | --- |
| 2026-12-18 and 2026-12-19 | Step 209, native Quota Guard reference and Smart Router Execution | Each stage made one OpenAI direct submission, returned HTTP 200 and settled 12 input plus 4 output tokens. Both requests used GPT-5.4 nano. The dedicated listener and relay were closed. |
| 2026-12-19 | Step 214, Budget Manager Execution | One OpenAI direct submission returned HTTP 200 and settled 12 input plus 4 output tokens. The 80,000 nano-USD reservation settled at 7,400 nano-USD. Daily and monthly remaining amounts were 992,600 and 9,992,600 nano-USD. No provider-reported amount was available. |

Step 214 used Fixed Daily and the separate `estimated-spend-live-v1` acceptance. The pinned `openai-gpt-54-nano-standard-2026-12-19` tariff, persistent dispatch barrier, complete usage, closed attempt and clean SQLite checks were verified. The one-shot runner reported an immediate shutdown warning while Docker completed removal. Follow-up checks found the container, listener, relay, private socket and lock absent. The coverage epoch was closed.

The private Step 214 runner now waits up to ten seconds for effective shutdown, with bounded Docker and socket checks. A persistent resource or failure to inspect it still fails verification. The delayed-removal and failure cases were tested with synthetic resource checks, without repeating either pilot.
