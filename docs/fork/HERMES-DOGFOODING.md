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

## Install a new instance

Requirements: Linux with a user systemd manager, Docker usable without
`sudo`, `git`, `jq`, `flock`, `python3`, `sha256sum` and
[uv](https://docs.astral.sh/uv/). The host needs network access to GitHub,
the Python and npm package indexes and the Debian repositories. This
sequence is checked on AMD64 and ARM64.

The homologated client is Hermes Agent tag `v1.0.6`, commit
`bfc3c81caa2837c53baa6930c3c9a458b1c0acc0`. `chat.py` replaces private
Hermes functions, so the installer verifies the files it depends on
against `scripts/hermes-dogfood/hermes-checkpoint.sha256`. Reuse an
existing checkout and environment of that version when you have one.
Otherwise create a separate one, leaving other Hermes installations as
they are:

```sh
git clone --depth 1 --branch v1.0.6 https://github.com/NousResearch/hermes-agent.git "$HOME/hermes-v1.0.6"
(cd "$HOME/hermes-v1.0.6" && uv sync --frozen --no-dev --python 3.14)
```

From this repository's checkout, choose a directory that does not exist:

```sh
scripts/hermes-dogfood/install \
  --root "$HOME/piporouter-dogfood" \
  --hermes-source "$HOME/hermes-v1.0.6" \
  --hermes-python "$HOME/hermes-v1.0.6/.venv/bin/python"
systemctl --user daemon-reload
systemctl --user enable piporouter-hermes-dogfood.service
loginctl enable-linger "$USER"
```

The installer creates the following. It refuses to reuse a directory or a
systemd unit, contacts no model provider and starts nothing.

| Path in the deployment root | Content |
| --- | --- |
| `source/` | Snapshot of the committed `HEAD`. `runtime/source-checkpoint` records it |
| `runtime/runner-image` | ID of the image built from the `dependencies` stage of `Dockerfile.preview`, which supplies Node and `node_modules`. `--image` reuses one |
| `runtime/settings.json` | Limits, from `scripts/hermes-dogfood/templates/settings.json` |
| `runtime/client.key` | Local PipoRouter key, generated on this host and never printed |
| `runtime/hermes-python`, `hermes-source` | The verified Hermes environment and checkout |
| `home/profiles/piporouter/` | Isolated Hermes profile and its copy of the local key |
| `manage`, `chat`, `chat.py`, `provision.py` | Host launchers |

The unit is written to `~/.config/systemd/user/`. A second instance on the
same host needs its own `--root`, `--name` and `--port`.

Review `runtime/settings.json` before provisioning. `dailyNanoUsd` and
`monthlyNanoUsd` are the USD limits in billionths, and
`dailySubmissionLimit` (1 to 100000, initially 20) is mandatory.
`bodyBytes`, `maxCompletionTokens` (up to 1024), `discoveryMinutes` and
`maxTextContinuations` (0 to 3) keep their template values for ordinary use.

Keep the deployment directory private and outside Git. Use `./chat --check`
to verify the client without sending a request.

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

Provisioning stores the daily submission limit from `settings.json` with the
route. The service keeps protected execution closed unless the setting and the
stored limit exist and match. From the deployment root:

```sh
./manage stop        # safe before the first start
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

## OpenAI in the same gateway

The instance can also serve one OpenAI model, under
[OpenAI daily use](OPENAI-DAILY-USE.md) rules, on the same port and with the same
local key. **Conversations are verified with simulated
providers only.**

| | OpenRouter | OpenAI |
| --- | --- | --- |
| Command | `./chat` | `./chat --openai` |
| Control | Exact zero price, USD budget, 20 submissions a day | Estimated local token cap |
| Store | `runtime/protected` | `runtime/openai` |
| Tools | `local_sum` | None |

With these commands the provider is your choice. A refusal or failure never moves a request to
the other provider, and conversations are kept apart. A closed OpenAI lane does not
affect OpenRouter.

**Before using OpenAI:** the cap is an estimate, not the official balance, and OpenAI
can still charge. The complimentary token program shares your conversations with
OpenAI. One submission with an unknown outcome closes the OpenAI lane until you
[review it](#a-submission-with-an-unknown-result).

### Update an existing instance

From a clean checkout of the approved commit:

```sh
(cd "$ROOT" && ./manage stop)
scripts/hermes-dogfood/update --root "$ROOT"
systemctl --user daemon-reload
(cd "$ROOT" && ./manage start && ./manage dashboard on)   # the last one only if you use the Dashboard
```

`update` copies the instance to `backups/update.*`, then replaces code, launchers and
the unit. The serving container uses Docker `--network none` and a loopback
relay that forwards only to `openrouter.ai:443` and `api.openai.com:443`. The
gateway still verifies upstream TLS. The relay does not require new ACLs.
Without the next step, the instance serves only OpenRouter.

If the updater fails after replacing code, it restores the previous launchers,
unit, source and settings while stopped. For a rollback after successful startup,
preserve the live runtime directories. Never replace either SQLite database with
the update backup once a submission may have passed its barrier. If you cannot
prove the older version will honor the current dispatch and ledger records, keep
the affected lane closed.

### Add OpenAI

You need an Admin key of your organization. An owner creates it in the OpenAI
[Admin keys page](https://platform.openai.com/settings/organization/admin-keys). In the
terminal of the instance directory:

```sh
./manage setup openai
```

First it finds the other PipoRouter installations of this computer and shows how many keys
each one has. Usually you only press Enter. The gateway reads their keys so that it never shares
one, so at least one installation is required, even a new one without keys.

| Found | What happens |
| --- | --- |
| Containers, including 9Router ones, and native services that this user can read | Shown as checked, also with no keys. Enter uses them all, or you type the numbers in use |
| This user's own `~/.9router` | Always included, without a question |
| A stopped container | Shown, and left out with Enter. Start it first to include it |
| One that cannot be read | Shown. Enter is refused: give this user read access, or leave it out by choosing the others |
| A container or service whose database is unknown | Shown as not checked, and left out |
| None, or a database somewhere else | Type its path, or `CONTAINER:/path` |

Containers that share one data volume count once. Protected gateways, relays and common services such
as Nginx or PostgreSQL are not PipoRouter installations and are not shown. Docker is asked only for
names, folders and `DATA_DIR`, never for other environment variables. Other users' home folders are not searched.

Then the command asks for the Admin key, without showing it, and uses it only during the setup.
OpenAI then names the organization, its projects and its keys. You do not need an ID, a
screenshot or a file. What happens next depends on the key:

| On this host | What the command does |
| --- | --- |
| A key created by an earlier setup, or its original creation response in `~/piporouter-*issuance.*/service-account.json` | Finds it and uses it again. A creation response is used again only if every installation found was checked |
| None, or an installation was not checked | You choose an existing project. The command creates one service account there, only after your approval |

A key that you can only paste is not accepted. OpenAI lists keys masked, so nothing proves which
record it belongs to.

One approval shows the daily cap, the margin and the remaining risk of a charge. Nothing is
created or stored before `YES`. The gateway keeps running during the questions. It pauses
only to save the resource, and it starts again even if that step fails. Then run the same
command again: a key that was already created is found.

- **OpenAI did not confirm the creation:** the request stays recorded in `runtime/`. The command
  requests no other key until that one is resolved. It tells you to wait up to 15 minutes, or to
  delete a service account whose key never arrived.
- **The saved key was already used by an earlier installation:** declare that installation's
  database in `previousStores`, as below. Its submissions must be measured, and its usage of the day
  counts. Without that record the key is refused.
- **The command names a file to move away:** it found something at the place of the private key file
  and did not change it.

If the Admin key cannot read the organization, the command asks for the organization ID and
OpenAI must accept the key for it. A key that is also in a conventional store is refused.

**When does it open?** In about a minute, if the Quota Collector of one of those installations
reported the organization's usage today. The collector is off in a new installation. Without a
report, the resource opens at the next UTC day, and the setup says so.

Two lists are kept in `openai`, inside `runtime/settings.json`. They, and the limits, are fixed
once provisioned.

- `conventionalStores`, saved by the setup: the installations you confirmed, as a path or, for one owned by a
  container, as `{"container": "NAME", "path": "/app/data/db/data.sqlite"}`. The second form is
  read inside that container every 20 seconds and needs no permission change. A container that
  stops closes the OpenAI lane.
- `previousStores`, only by hand: the database of every earlier protected store of this organization, also
  when a new key is created. Provisioning refuses if one is in use, has an unresolved
  submission or lacks a measured ledger entry for a recorded dispatch. Keep every earlier
  owner of this key stopped during provisioning and use.

**Advanced:** `./manage provision-openai`, with the service stopped, still accepts a
key from its creation response or from an earlier pilot's provisioning document.

### Admission and recovery

With `sameDayAdmission`, the lane opens during the current UTC day when the Quota
Collector of a declared store reported that organization's usage in the last 30
minutes and the report identifies the project and API key for nonzero rows.
The local cap counts reported usage from other credentials, measured usage for
the dedicated key and open reservations. The measured total includes deduplicated
same-day usage from the closed earlier stores. An unexplained provider total for
the dedicated key greater than its measured total blocks dispatch. Reopening the same day preserves recorded usage and refreshes the report.
An expired or unattributable report closes same-day admission. Provider
collection time is not a completeness watermark and late external usage may
still be missing. See
[the contract](PROTECTED-GATEWAY.md#admission-inside-the-current-utc-day).

After an abrupt exit run `./manage recover` and `./manage recover openai` with the
service stopped. OpenAI then opens at the next UTC day.

### How usage by other keys counts

Two rules exist. An instance keeps the one it has until you approve the other.

| | `combined` (every existing instance) | `separate` |
| --- | --- | --- |
| Local cap | This gateway, plus other keys when admission opened during the day | This gateway only |
| Organization's nominal allowance | Not checked | This gateway once, plus other keys, always |
| After a restart | The result can change | Same result |
| No usage report for today in 30 minutes | Open if the window was sealed before midnight | Closed |

Both limits keep the configured safety margin. With the service stopped:

```sh
./manage openai-usage separate            # shows the terms and your limits
./manage openai-usage separate --approve
```

**`separate` can allow more spending:** the gateway may send while other keys have
already used more than the local cap. The allowance is the value you declared, not a
balance confirmed by OpenAI, and reports arrive late. OpenAI can still charge. The limits,
the ledger and the earlier policy are kept, and `combined --approve` goes back.

After midnight UTC the lane waits a minute or two for the first report of the new day.

### Let the gateway choose

```sh
./manage automatic openrouter,openai            # shows what each resource implies
./manage automatic openrouter,openai --approve  # your order; no restart
./chat --auto
```

For the first message of a conversation, the gateway asks each approved resource, in your
order, whether it would accept that exact message. It takes the first that would. The
client shows the resource and model, and why the earlier ones were skipped.

- The conversation stays with that resource, also after `/quit`. `/new` chooses again.
- Once a resource was chosen, nothing is resent to another one, whatever the outcome.
- Only the resources you list take part. Listing one approves sending conversations to
  it. `openai-credits` spends API credits and must be provisioned first.
- Changes to the model, credential, financial scope or policy require fresh
  approval. `./manage automatic off` also stops further turns in an already
  selected automatic conversation. After a new approval, use `/new` to open a
  new automatic conversation. Manual launchers retain their own controls.
- Automatic conversations are text only, in their own file. `./chat`, `./chat --openai`
  and `./chat --openai-credits` work as before.

### Use it from your main Hermes

Your existing Hermes can use the same gateway, key and ledgers. It gets one more provider,
`piporouter`. Its default model, other providers, profiles and sessions stay as they are.

```sh
./manage stop
./manage agent on                # shows the terms
./manage agent on --approve
./manage automatic openrouter,openai --approve   # optional; the earlier approval ended
./manage start
./manage hermes on               # ~/.hermes only; a profile needs its own path
```

Then start a new Hermes session and choose a PipoRouter model with `/model`:
`piporouter/auto`, or one resource by name. `./manage hermes off` removes the provider.

The two OpenAI resources use the same model, so Hermes lists them by name:

| In Hermes | Resource | Earlier name, still accepted |
| --- | --- | --- |
| GPT-5.6 Luna — Daily Quota | Personal organization, daily allowance | `openai/gpt-5.6-luna` |
| GPT-5.6 Luna — API Credits | Second organization, API credits | `openai-credits/gpt-5.6-luna` |

Conversations and settings with the earlier names keep working. If you connected Hermes
before these names existed, update the gateway, then run `./manage hermes refresh` once for
each profile that has PipoRouter, such as `./manage hermes refresh ~/.hermes/profiles/trader`. It
changes only the PipoRouter entry. Start a new Hermes session to see the names. The picker of the Hermes Desktop app was not tested and may not
accept a name with spaces. Use the terminal there, or the earlier name.

`./manage stop`, `./manage agent off` and `./manage start` return each resource to the size
limits it had before the first activation, also after repeated activations.

The configuration block has a command that reads `runtime/client.key`, not the key.
Hermes connects to `/agent/v1`, which differs from the text endpoint:

| Capability | What happens |
| --- | --- |
| Tools | Available on the three resources. The agent runs them; the gateway checks only the format |
| Reasoning | OpenRouter follows the effort chosen in Hermes. On OpenAI it is off when the request has tools, because OpenAI documents Chat Completions tools for this model family only that way, and `low` otherwise |
| Streaming | Accepted, but the answer arrives all at once, after its usage was recorded |
| Size | Up to 256 KB for each request and 4096 output tokens. Hermes is told a context of 64,000 tokens, so it shortens the conversation before that |
| Images | Refused before sending. Use another provider for them |
| Stop in Hermes | An answer already requested is finished and measured, then discarded |
| Simultaneous requests | Titles, summaries and subagents wait for their turn in each resource |

Fields that the gateway replaces are listed in the `x-piporouter-adjusted` response
header. An unknown field is refused, never ignored. A refusal says whether something may
have been sent. After a possible dispatch, Hermes always receives the same HTTP 400,
`submission_not_repeated`, which it does not repeat. The message names the status that the
provider answered, if any. A 413 or 429 means that nothing was sent.
Hermes adds its own line, "Your request was not processed. Send it again". Check
`./manage status` first. If you configure a fallback provider in Hermes, it receives the
turn after such an error, outside PipoRouter.

- Each step of a task is one submission. The OpenRouter daily submission limit and the
  local OpenAI token cap were sized for short conversations. Review them in Budgets.
- An uncertain result, such as a timeout or a provider error, still pauses that OpenAI
  resource until you [review it](#a-submission-with-an-unknown-result). The others continue.
- An automatic conversation stays with its resource, also after a restart. Only a hash of
  the conversation id is stored, in `runtime/agent-conversations.json`.
- If you choose a resource by name in the middle of a conversation, Hermes sends it the
  history written so far, as with any provider.

### What is available now

`./manage status` starts with `resources`: each one with `available` and the `reason`
when it is not. `openai.capacity` shows the room under each limit. A lane without room for
the shortest message with a full-size answer is `closed`, not `open`. `automatic.next` is
the resource the next conversation would try first. A long message can still be refused.

## API credits of a second OpenAI organization

A third route, `./chat --openai-credits`, spends the API credits of another OpenAI
organization that you own. It uses the same port, local key and client, with its own
store (`runtime/openai-credits`), ledger, approval and conversation. You choose it
explicitly, or list it for [automatic selection](#let-the-gateway-choose).

| Fact | Where it comes from |
| --- | --- |
| Credit balance, kind, expiry and renewal | Your declaration, copied from Billing, Credit grants. `unknown` under a local budget |
| How much this gateway may spend, and until when | Your approval |
| Current provider balance and actual charge | Always reported as `unknown` |
| Project key, project and service account | The private creation response, or the only key that OpenAI lists in the organization with the same masked value. Either must match the active key metadata of that project |
| Organization ID | Sent in the `OpenAI-Organization` request header, which OpenAI enforces: it answers `mismatched_organization` for a key of any other organization. Checked with the issued key and with the Admin key. The response header of the same name is not used, because it carries a short name instead of the ID |
| Separate from the personal organization | OpenAI must refuse the dedicated key for the personal organization ID, and accept the personal key for it. Projects and keys must be distinct |
| Cost of each turn | Calculated from measured tokens at the approved prices |

**This route can cost money.** Its limits are local estimates and do not see other use
of the organization. When a grant ends, OpenAI can use purchased credits or Auto
Recharge. Review the existing billing and recharge settings. Disabling recharge
does not create an instantaneous or guaranteed spending cutoff.
[Credits linked to a ChatGPT subscription](https://developers.openai.com/api/docs/guides/chatgpt-api-credits)
expire at the end of the subscription's billing cycle, not of the calendar month.

### Provision

You need an Admin key of the second organization, and the personal resource already set up.
Choose your own limits and end date. The Dashboard builds this command for you:

```bash
./manage setup openai-credits DAILY_USD MONTHLY_USD YYYY-MM-DD
```

It works as in [Add OpenAI](#add-openai), and finds or creates the key in the same way. It
refuses an Admin key of the personal organization.

This **local budget** is a permission for this gateway, not a fact about the credit. It
needs no grant reference, date or balance, and those stay `unknown`.

- It ends when the given UTC day starts, at most 31 days ahead, and does not renew. If
  you know when the credit ends, choose that date or an earlier one.
- The monthly amount is also the total for the whole budget.
- The limits are stored in `openaiCredits` of `runtime/settings.json` and are fixed once
  provisioned, like the prices and the model.

The command shows both IDs and asks for your approval. If the key exists, every check has
passed by then. A key created after the approval is checked before anything is stored. A
refusal names the check that failed. The lane explicitly requests the standard service tier
and counts every input token at the cache write price.

`openaiCredits.admission` must be `open`; otherwise it names the reason. The first
`./chat --openai-credits` turn is a real, possibly charged request.

**Why an Admin key, and sometimes a new key?** A project key cannot name its own project,
state or expiry. Only an Admin key reads them, and its ID comes together with its value
only in the original creation response. Without that response a dedicated key is needed.
No documented endpoint reports a credit grant or its balance, so both stay `unknown`.

**Advanced, with the service stopped:** `./manage provision-openai-credits DAILY_USD MONTHLY_USD
YYYY-MM-DD` uses an issuance file. Without values, it asks for the reference, kind, balance,
dates and renewal shown in Billing, and uses the limits already in `runtime/settings.json`.
`scripts/openai-daily/credits_key.py check` and `issue` create that file in a separate step.
Do not repeat `issue` if its result is uncertain.

### A new approval

With the service stopped, `./manage renew-openai-credits YYYY-MM-DD` approves the stored
limits again until a new date. Review the current prices each time.

- **Before the end:** the budget keeps its start, so everything already used still counts
  against the same total. A later date is not more money.
- **After the end:** a new budget starts. Usage of the same calendar month still counts
  against the monthly limit.

Without a date, the command asks for the grant shown in Billing. The same grant keeps its
original dates and its usage. A different one needs a known previous expiry and a
non-overlapping window. A grant that starts inside an active local budget is refused,
because usage would stop counting.

### When it closes

One submission with an unknown outcome closes this lane, and only this lane. That
includes any HTTP error, such as `credit_balance_exhausted`.
[Review it](#a-submission-with-an-unknown-result) to open the lane again. The lane also refuses new
turns in the last two minutes of the UTC day. After an abrupt exit, run
`./manage recover openai-credits` with the service stopped.

## Daily resource summary

```bash
./manage summary              # the last closed UTC day
./manage summary 2026-12-29   # another day
./manage summary today        # the current day, marked as preliminary
```

The command works while the gateway runs. It opens the ledgers read-only, sends
nothing to a provider and changes no admission, limit or submission. It reads the
last scheduled Collector results from the stores declared in
`openai.conventionalStores`: usage is collected every minute and charges every hour
by default. To refresh, run it again.

| Section | Source | Meaning |
| --- | --- | --- |
| Gateway ledgers | Protected stores of the three lanes | Measured tokens, estimates, reservations still pending, calculated cost and any charge in the provider response, each on its own line |
| Reported by the provider | OpenAI Usage and Costs | Tokens by resource, group, model and tier. Charges by project and model, because Costs has no tier |
| Allowances and credits | Configuration and owner declarations | Nominal allowance, local cap and declared grant. Never a provider balance |
| Reconciliation | Ledger against Usage for the lane's own key | Requests, input and output tokens, for each organization |
| Attention | Both | Pending submissions, gaps, missing or old evidence and differences |

- `unknown` means that no evidence exists. Zero appears only when a source reported it.
- `explicit zero` is a charge line that OpenAI returned with the amount 0. It is not a
  guarantee against a later adjustment: OpenAI sends no completeness marker.
- A charge belongs to a project and a model, not to one request.
- Usage measured on an unresolved submission is shown, and the submission stays unresolved.
- Aggregated data never settles, releases or corrects a submission.
- By default the Collector revisits usage for one more day and charges for seven.
  Later summaries of a day repeat its last observation and show when it was collected.

After provisioning, each run saves a report without credentials or provider identifiers in
`runtime/protected/daily-summary/`. The Dashboard below shows it in Budgets, under
**Daily resource summary**. When connected to the gateway, it can also update a day.

## Dashboard

**Optional and experimental.** The gateway works without it, and everything here can also be done
with `./manage`. Turning it on sets up, approves and spends nothing.

```sh
cd "$ROOT"
./manage dashboard on       # install, adopt or update
./manage dashboard status   # address, connection to the gateway, and whether it needs an update
./manage dashboard off      # stop it; its login and data are kept
```

The command prints the address, the tunnel to open from your computer and where to read the
password. It works the same on AMD64 and ARM64, with a Docker or a Native Linux PipoRouter.
The gateway keeps running.

### What the command does

- **It uses the PipoRouter program you already have**, from the Docker image or from
  `/opt/piporouter-native`, when that program matches the gateway. It reads nothing of that
  installation's data, login or keys and does not change it. Otherwise it builds the program from the
  gateway's own source, once per version, in a few minutes. Preview 7 and earlier installations
  take this second path, unless they have the gateway's exact commit.
- **It adopts a Dashboard set up by hand** in `INSTANCE/admin`, with the unit `NAME-admin`. The
  password, login and data stay, and no second Dashboard is created.
- **You can repeat it.** With nothing to update, it changes nothing. Run it after each gateway
  update.
- **It goes back by itself.** The previous version is copied to `backups/dashboard.*` while
  stopped. If the new one does not answer, or you interrupt the
  command, the previous one is restored and started.
- `--port PORT` changes the local port. The default is the gateway's port plus two, 24148.
  `--build` builds from the gateway's source even when another program matches.

A native installation also runs in a container here, because the gateway already needs Docker. That
keeps the same isolation in both cases.

### Why it is a separate process

The everyday Dashboard of PipoRouter talks to providers, holds their keys and has many more
functions. This one can change financial limits, so it runs apart: no network, no Docker, no
access to the host, a read-only program, its own login, and only two folders of the gateway, both
mounted read-only. Its only way out is the gateway's private control socket, and its only way in is a relay
on IPv4 loopback. Without that socket it only reads the OpenRouter details and saved summaries.

### What you can do in Budgets

- **See each resource:** available or blocked, why, and what to do next. OpenAI shows the
  local cap and the shared allowance apart, each after its margin, with the age of the
  usage report. Unknown values appear as unknown.
- **Change limits:** the OpenAI cap and how usage by other keys counts; the OpenRouter
  budgets, daily submissions and output tokens. The route, price, model and nominal
  allowance cannot be changed here.
- **Automatic selection:** choose the resources and their order, approve, or turn it off.
- **Review unknown result:** keeps the reservation of a submission whose result is unknown,
  so that OpenAI resource can open again. See [Recovery](#a-submission-with-an-unknown-result).
- **Try again:** closes and opens one resource, with the same checks as a restart.
- **Update a daily summary.** It never settles a submission.
- **Set up a resource:** what you need, the limits to choose and one command to copy. Keys
  are typed only in the server terminal, never in the Dashboard.

Each change shows the values before and after and the terms. It needs your confirmation
and a configured Dashboard password. Confirmations expire after five minutes and are
consumed on use. A retry of a closed resource also checks that its state has not changed.
The affected resource stops accepting new requests and drains accepted work, including
streams, before applying the change. The ledger, pending
submissions and earlier policies are kept. Changing the limits of a resource ends its
automatic approval, so approve the order again. The same changes remain available in
`./manage`.

Recovery after an abrupt exit and provisioning still need the server. The Dashboard shows the command when there is one.

Dashboard and CLI settings changes share an exclusive pending file. The financial
changes commit together in SQLite before publishing the settings file. If a crash
leaves the two inconsistent, the affected lane refuses to start. For
`settings_busy` after an interrupted update, stop the dedicated service and confirm
that no `manage` command is running before removing only the abandoned
`runtime/settings.json.automatic` file. Then review the SQLite and settings values
and approve the intended change again. Keep the SQLite database and its ledgers.

**Security:** whoever controls the Dashboard process can ask the gateway for these
operations without the password, because the password is checked by the Dashboard. They
stay inside the approved route, price and nominal allowance, cannot read a credential,
and cannot send an inference. Keep the Dashboard on loopback.

### Access

The Dashboard answers only on IPv4 loopback. Open an SSH tunnel such as
`ssh -NT -L 24148:127.0.0.1:24148 USER@HOST` and visit
`http://127.0.0.1:24148/dashboard/budgets`. Sign in with its own password, the
`INITIAL_PASSWORD` line of `INSTANCE/admin/runtime.env`. Inference and every other settings write are rejected. The
OpenRouter details do not enter Usage & Analytics or Cost & Savings, which have a
different scope and coverage.

The Budgets view distinguishes a possible dispatch, a provider response,
measurement and settlement. A provider charge is shown only when attributed.
It shows the current price evidence separately from any charge, and keeps the
local submission count separate from provider capacity. Planning refusal
history starts when capture is enabled and retains the 50 latest entries per
model. Authentication and relay failures are outside this history.

A change to the approved route or tariff requires a separate authorization on the
server, regardless of discoveries. To suspend execution, stop the gateway service.

## Recovery

The user service starts automatically. A clean restart closes its prior coverage
epoch and retains the database. After an abrupt exit, systemd may show the
service as `active` while it refuses every turn with
`dogfood_recovery_or_configuration_required`. Nothing is sent upstream in that
state. `ownerMarker` in `./manage status` is also `true` during normal
operation, so confirm the condition with these commands (use your instance name
and port if you changed them):

```sh
curl -s -X POST -H 'content-type: application/json' http://127.0.0.1:24146/v1/chat/completions -d '{}'
journalctl --user -u piporouter-hermes-dogfood.service -n 20 --no-pager
```

A healthy gateway answers `protected_bearer_required`. A closed one answers
`dogfood_recovery_or_configuration_required` and logs
`Dogfood protected ingress is closed`. An unprovisioned one answers
`dogfood_provisioning_required`.

The same code covers a configuration mismatch. If you edited
`runtime/settings.json`, compare `maxCompletionTokens` and
`dailySubmissionLimit` with the values last approved, and apply changes with
`./manage capacity`. After an abrupt exit, recover offline:

```sh
./manage stop
./manage recover
./manage start
./manage status
```

Recovery backs up the database and WAL and preserves the stale marker before
calling the existing offline recovery utility. Possible submissions remain
indeterminate and retain their financial commitments. A second recovery does
not release them or replay requests. Review them next, as below. Keep the operational gateway and existing
Hermes profiles outside these procedures.

### A submission with an unknown result

After a timeout, a provider error or an answer without complete usage, that OpenAI resource
shows `unresolved_submission`. Nobody knows whether OpenAI counted or charged the message. The
other resources continue. In the Dashboard, open Budgets and choose **Review unknown result**.
Or use the terminal, with the gateway running:

```sh
./manage resolve openai             # or openai-credits. Shows the effect and changes nothing
./manage resolve openai --approve
```

You approve keeping the full reservation as estimated exposure. The resource then pauses for a
moment and opens again only if its limits still have room.

- The reservation counts in its own UTC day and in the next one, because OpenAI may have finished
  after the local timeout. For credits, the month and the approval count it too. It is never shown as measured usage or as a charge.
- For credits, the preview says when the price tier of the answer is unknown. The reservation then
  assumes the standard tier.
- Nothing is released, no limit changes and no message is sent again.
- The next submission with an unknown result pauses the resource again.
- `unresolvedAllTime` in the status counts what waits for you, and `retainedAllTime` what you
  approved to keep.

The command refuses when the reservation is not a safe limit: another model answered, the counts
exceed the estimate, OpenAI used another price tier, or the recorded times do not fit the day. The resource then stays blocked. After an abrupt exit, run `./manage recover` for the
resource first. The personal resource still opens only at the next UTC day in that case.

This does not apply to OpenRouter, which reports each charge.

**Backups:** do not restore `runtime/protected` from a copy taken before any
later submission. The restored ledger would forget that spend and those daily
slots, and could admit requests beyond your limits. Keep `backups/` for
inspection.
