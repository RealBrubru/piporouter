# Hermes dogfooding

Use a dedicated Linux service, a private persistent SQLite directory and a
separate Hermes home. The gateway listens on IPv4 loopback, exposes only the
protected Chat Completions listener and has no conventional dispatch inventory.
The isolated profile carries only its own local PipoRouter key. Telegram,
trading, scheduled tasks, other provider credentials and external tools are
outside this setup. The only tool enabled by the local launcher is deterministic
integer addition.

## Daily use on an enrolled instance

From the dedicated deployment directory, run `./manage status` to check
the approved model, connection endpoint, local limits and evidence
freshness. Run `./chat` to open the persistent `piporouter` profile.
`/quit` keeps the current conversation, including completed tool turns,
and the next `./chat` resumes it. `/new` clears the saved conversation.
Use `./chat --new` to discard it before opening the prompt. The launcher
holds an exclusive local lock and saves the conversation in a private
host file. Use non-sensitive inputs for this external route.

Try drafting a short meeting agenda from fictional notes and ask Hermes
to revise one item using the prior context. Quit, reopen the chat and
ask it to turn the same agenda into a checklist. For a tool use case,
provide two fictional expenses and ask Hermes to total them with
`local_sum` and explain the resulting budget. The tool runs locally.
Each model call, including calls after a tool result, uses one submission
slot and is admitted and accounted independently. Open Budgets afterward
to inspect submission count, availability, tokens and the reported charge.

The enrolled route is `nvidia/nemotron-3.5-lightning:free` via
`nvidia/nvfp4`, with one dedicated OpenRouter credential. There is a
single approved route in this deployment. Discovery may update the
evidence, but changing a model, endpoint, or credential requires
separate approval and provisioning. There is no automatic switch to
a paid or newly discovered route.

For limit changes, stop the gateway first. Use
`./manage capacity 1024 20 --approve` for output tokens and submissions
per UTC day, or `./manage budgets 0.001 0.01 --approve` for daily and
monthly USD. The commands reuse existing policy and ledger controls.
Start the gateway after checking both commands succeeded. For ordinary
use the enrolled limits are already set.

If the terminal reports stale evidence, a rate limit, a price change,
or exhausted capacity, inspect `./manage status` and Budgets before
sending another turn. For an oversized conversation, start a new chat
with `/new` and supply a short summary yourself. The launcher does not
automatically compact history or retry a truncated tool turn.

## Versioned launchers

The host launchers live in `scripts/hermes-dogfood/` and are installed
in the private deployment root. The gateway and maintenance entry points
are the `scripts/hermes-dogfood*.mjs` files in the matching application
source snapshot. Keep the deployed application source and its Docker
image pinned together. The host launchers read the private
`runtime/runner-image` and `runtime/hermes-python` files for the local
image ID and isolated Hermes interpreter. Keep these files, the profile,
conversation history, SQLite, settings, passwords, and keys outside Git.
Use `./chat --check` to verify the client without sending a request.

## Enrollment and operation

Use a dedicated OpenRouter credential authorized for permanent use. The owner
enters it at the private terminal prompt. The provisioning process checks the
credential-scoped catalog and exact approved endpoint before creating the store.
The gateway remains closed until then. Admission requires
current evidence of an exact zero tariff, the bound credential and the original
endpoint. No discovered model or change becomes authorized automatically.
Catalog discovery runs on the existing Collector scheduler. The exact
execution observation is refreshed separately on the same scheduler because
its validity is 60 seconds. Both activities use GET-only OpenRouter APIs.

The private deployment contains the `manage` and `chat` commands. From its root:

```sh
./manage stop
./manage provision
./manage start
./manage status
./chat
```

`./manage status` reads the local policy, latest discovery results, evidence
expiry, recent attempt outcomes, token counts, reserved and calculated
nano-USD, and reported USD separately. It excludes keys and request content.
The profile accepts ordinary terminal prompts and the supported JSON tool
exchange. Use `/new` to reset the current conversation and `/quit` to exit.
The gateway forwards supported structured reasoning in ordinary text and
tool history. Real multi-turn text and JSON tool calling passed in dogfooding.
Tool calling over SSE remains pending. A local conversation does not authorize
auxiliary usage, streaming tool calls or other providers.

Stop or restart the dedicated instance with `./manage stop` or
`./manage restart`. Stop it before changing limits. For example,
`./manage limits 1000000 10000000 --approve` saves the daily and monthly limits
in nano-USD and binds explicit acceptance to the existing approved route.
Prior attempts and commitments stay in the same ledger. The initial estimates
use USD 0.001 daily and USD 0.01 monthly. They control the local ledger. They
cannot guarantee the provider's final charge. The approved OpenRouter profile can allow up to 1,024 output tokens. The
initial dogfood limit is 20 submissions per UTC day, including zero-price
requests and indeterminate dispatches. Reaching a dispatch barrier consumes a
slot. A refusal before dispatch does not. No automatic text continuations are
enabled by default. Each enabled continuation has independent admission. An
incomplete tool call is never automatically resubmitted.

## Administrative view

Run a separate Dashboard process without provider egress or protected execution.
Set `PIPOROUTER_PROTECTED_READ_DIR` to the dedicated OpenRouter protected store
mounted read-only. Give this process its own Dashboard state, local administrative
password and JWT secret. The protected store must remain separately owned by
the executing gateway. Route authorization and observations use the existing
credential-scoped evidence. The administrative process requires access to the
private store for verification and exposes only the sanitized projection.

Bind the Dashboard relay to IPv4 loopback. Open an SSH tunnel such as
`ssh -NT -L 24148:127.0.0.1:24148 USER@HOST` and visit
`http://127.0.0.1:24148/dashboard/budgets`. Sign in with the dedicated
Dashboard password. This mode allows the login, Budgets and read API, and
rejects inference and settings writes. Its status covers the single protected
OpenRouter model and does not import the dogfood data into Usage & Analytics or
Cost & Savings. Those views have different scope and coverage.

The Budgets view distinguishes a possible dispatch, a provider response,
measurement and settlement. A provider charge is shown only when attributed.
It shows the current price evidence separately from any charge, and keeps the
local submission count separate from provider capacity. Planning refusal
history starts when capture is enabled and retains the 50 latest entries per
model. Authentication and relay failures are outside this history.

Keep live writes on the validated maintenance path. Output and count changes
require the service to be stopped and a profile capacity update. Budget changes
require a new policy revision and explicit acceptance. Changes to approved
routes and tariffs require separate authorization, regardless of discoveries.
To suspend execution, stop the dedicated gateway service. The Dashboard cannot
approve or refresh a route, change a ledger, or resume execution.

## Recovery

The user service starts automatically. A clean restart closes its prior coverage
epoch and retains the database. An abrupt exit leaves the owner marker and
causes requests to fail closed. Stop the dedicated service, confirm that its
container is stopped and run `./manage recover` from the private deployment
root. Recovery backs up the database and WAL and preserves the stale marker
before calling the existing offline recovery utility. Possible submissions
remain indeterminate and retain their financial commitments. A second
recovery does not release them or replay requests. Restart manually after
reviewing the recovery result. Keep the operational gateway and existing Hermes
profiles outside these procedures.
