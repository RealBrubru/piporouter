# OpenAI daily use v1

A persistent, text-only Hermes route to one OpenAI model through the Protected
Gateway and Quota Guard. Verified with a simulated OpenAI in loopback.
**No real key or inference has been used with it yet.**

## What the control is, and is not

Quota Guard reserves a local **estimate** against a local cap. It is not the
official balance of the complimentary tokens and it does not guarantee zero
charges:

- OpenAI bills a whole request that would exceed the daily allowance.
- Consumption by other keys or projects of the same organization is invisible.
- An account that is not eligible, or a project not sharing data, is billed.
- The program requires **sharing API inputs and outputs with OpenAI**, so your
  daily conversations are shared. Do not send sensitive content.

Allowances depend on usage tier and model group and can change. Check the
[program article](https://help.openai.com/en/articles/10306912-sharing-feedback-evaluation-and-fine-tuning-data-and-api-inputs-and-outputs-with-openai)
and your data sharing page. On 2026-12-29 `gpt-5.6-luna` was in the group with
10 million daily tokens for Launch and Grow (2.5 million for Build).

## Read this before the first real use

**One failed submission closes the instance.** A timeout, any HTTP error from
OpenAI (including 429) or incomplete usage stays recorded as unresolved. It is
not retried. From then on no submission is dispatched, however recent the last
success, and no later UTC window is admitted. For the same reason only one
submission can be in flight. There is no reconciliation command in this version. See
[When the instance stays closed](#when-the-instance-stays-closed).

**Each start opens the next UTC day.** After provisioning, a reboot, a crash or
`./manage restart`, requests are refused until 00:00 UTC (21:00 in Brasília). A
timer restarts the service at 23:50 UTC to seal the following day. The gateway
also refuses new submissions in the last ten minutes of a window, so an answer
cannot cross midnight even if the timer does not run.

## Limits of this version

- Text only: system, user and assistant history. No tools, streaming,
  auxiliary calls, other models or fallback.
- Output up to 1,024 tokens, including reasoning. `reasoning_effort` is fixed by
  the profile (`low`). Long answers are cut off without automatic continuation.
- Request body up to 64 KiB. When a conversation grows past it, use `/new`.
- One organization, one project, one dedicated service-account key.
- The Dashboard does not show this instance. Use `./manage status`.

## Provisioning

### 1. OpenAI account (owner only)

1. On the data sharing page, confirm the eligibility notice and your tier.
2. Use a dedicated project that shares inputs and outputs. Allow only
   `gpt-5.6-luna` in its model permissions.
3. Turn off automatic recharge and set a monthly limit on the project. The
   cut-off lags and admits some excess.
4. Create a service account through the Admin API and keep the response private.
   The Dashboard does not return the key ID that PipoRouter verifies.

```sh
umask 077
read -rsp "Admin key: " ADMIN_KEY; echo
read -rp "Project ID: " PROJECT
printf 'Authorization: Bearer %s\n' "$ADMIN_KEY" > admin.header
curl -sS -H @admin.header -H 'Content-Type: application/json' \
  -d '{"name":"piporouter-daily"}' -o service-account.json \
  "https://api.openai.com/v1/organization/projects/$PROJECT/service_accounts"
rm admin.header; unset ADMIN_KEY
```

The Admin key is not used by PipoRouter and must not be copied into the instance.

### 2. Install

Prepare the homologated Hermes checkout as described in
[Hermes dogfooding](HERMES-DOGFOODING.md#install-a-new-instance), with the same host
requirements. Then, from this repository:

```sh
scripts/hermes-dogfood/install --provider openai \
  --root "$HOME/piporouter-openai" \
  --hermes-source "$HOME/hermes-v1.0.6" \
  --hermes-python "$HOME/hermes-v1.0.6/.venv/bin/python"
systemctl --user daemon-reload
systemctl --user enable piporouter-openai-daily.service
systemctl --user enable --now piporouter-openai-daily-renew.timer
loginctl enable-linger "$USER"
```

The defaults are port 24150 and a name separate from the OpenRouter dogfood,
with its own profile, key, database and conversation.

### 3. Declare the conventional stores

A dedicated credential must not also serve the conventional router. List in
`conventionalStores`, inside `runtime/settings.json`, the absolute path of every
other PipoRouter or 9Router database on this host, including ones in containers
(the host path of their data volume):

```json
"conventionalStores": ["/home/you/other-router/db/data.sqlite"]
```

`~/.9router/db/data.sqlite` is added automatically when it exists. The host relay
reads these databases read-only every ten seconds and keeps only SHA-256
fingerprints of their API keys and access tokens. A missing, unreadable or
incompatible store, a list with no store at all, or an inventory older than
60 seconds keeps dispatch closed. A matching fingerprint closes it too, both at
activation and at the dispatch barrier.

Stores listed at provisioning must stay readable afterwards. Stores added later
are checked as well.

**Limits.** The completeness of this list is your declaration. It says nothing
about other hosts, environment variables, other applications, or other keys and
projects of the organization. A host with no conventional store at all cannot use
this version.

### 4. Set the cap and provision

Review `runtime/settings.json` **before** provisioning. These values cannot be
changed afterwards.

| Field | Default | Meaning |
| --- | --- | --- |
| `nominalTokens` | `10000000` | Daily allowance you confirmed for your tier |
| `localCap` | `1000000` | Local daily cap, below `nominalTokens`. Keep it below your real allowance |
| `safetyMargin` | `0.2` | Fraction of the cap held back |
| `inputPaddingPercent` | `150` | Estimated tokens per request byte |
| `reasoningEffort` | `low` | `low` or `none` |

A turn reserves about 1.5 times its bytes plus 1,024. A short turn with the
Hermes system prompt reserves about 5,700 tokens until measured usage replaces
the estimate.

```sh
cd "$HOME/piporouter-openai"
./manage provision   # asks for confirmations, IDs and the response file path
./manage start
./manage status
```

Provisioning reads the model's metadata with the key and the organization and
project headers, without inference. It then repeats the read with a wrong
organization and a wrong project and requires OpenAI to refuse both. If OpenAI
accepts a wrong value, the scope cannot be verified and nothing is provisioned.
No Admin key is used. Delete `service-account.json` afterwards.

| Verified with OpenAI, at provisioning | Declared by you |
| --- | --- |
| The key is accepted for this organization and project and can read the model | The key ID, taken from the issuance response |
| | Data sharing eligibility, usage tier and daily allowance |
| | The list of conventional stores |

## Daily use

```sh
./chat          # resumes the saved conversation; /new clears it, /quit keeps it
./manage status # admission, window, cap, measured and unresolved tokens
```

`measuredTokens` and `unresolvedEstimatedTokens` describe only this instance's
ledger for the current UTC day.

After more than five minutes idle, availability evidence is stale. This profile
allows one further submission when the latest one succeeded and nothing is
unresolved. The evidence is still reported as stale, and credential, binding,
consent, inventory, cap, cooldown and window are checked again before every
dispatch. No probe inference is ever sent.

### Deadlines

| Step | Limit |
| --- | --- |
| Relay connecting to OpenAI | 10 s |
| One submission, total, in the gateway | 90 s |
| Relay silence from OpenAI; Hermes request | 150 s |
| Drain on stop (Docker) | 105 s |
| systemd stop | 135 s |

`./manage stop` closes ingress first and waits for the accepted submission. If the
process is killed before it finishes, the submission stays unresolved and
admission stays closed.

## First real homologation

1. Provision, start and wait for 00:00 UTC. `status` must show `open`.
2. Send one short message with nothing sensitive.
3. `status` must show one submission, measured tokens and nothing unresolved.
4. In the OpenAI usage dashboard, group by service tier and confirm the
   incentivized tier. Check the project's costs once published.
5. Only then continue the conversation. Stop on any unexpected charge or tier.

The returned model name must be `gpt-5.6-luna`. Another name leaves the
submission unresolved.

## When the instance stays closed

| `status` shows | Action |
| --- | --- |
| `closed until <date>` | Wait for that time |
| `closed: unrecovered_owner_epoch` | `./manage stop`, confirm no container is running, `./manage recover`, `./manage start`. Recovery releases only what was never sent |
| `closed: admission_previous_commitments_unresolved` or `unresolvedAllTime` above 0 | See below |
| `closed: conventional_inventory_unavailable` or `conventionalInventory: unavailable` | Check the declared paths and read the journal. Restart after fixing them |
| `closed: conventional_credential_conflict` | The key is also in a conventional store. Remove it there |
| `closed: provisioning_outdated` | The store predates these checks. It stays closed |
| Another `closed:` reason | Keep it closed and check `journalctl --user -u piporouter-openai-daily` |

Keep admission closed while a submission is unresolved. Preserve the original
database, its submission and reservation records, and any independently
attributable provider evidence. The offline recovery command can release only
reservations proven to precede submission. Aggregated usage and the next UTC
window are insufficient to resolve an individual submission.

A new store, a stale backup, a different project, or a rotated credential
cannot reopen the same economic scope. The incentive is shared by the
organization and eligible model group. Admission recovery for this scope
requires the prior commitments and consumption to remain enforceable. See
[the recovery backlog](ROADMAP.md#openai-daily-use-backlog).

## Isolation

The gateway container has no network interface. `relay.py` on the host listens
on the loopback port and forwards the container's only outbound socket to
`api.openai.com:443`, with TLS verified inside the container. Processes of the
same user can reach that socket. The provider key is stored in the private
SQLite database (mode `0600`).
