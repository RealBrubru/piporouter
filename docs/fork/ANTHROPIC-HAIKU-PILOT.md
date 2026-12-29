# Step 239.1 — Counted Anthropic pilot

This pilot is prepared for manual validation. It uses one dedicated
Console developer key, one workspace, one exact Haiku model and one
possible inference for the lifetime of a fresh isolated SQLite store.
The administrative Collector key is outside execution. No scheduled
collection or production inference route is enabled.

## Why the original reservation reached USD 4.00032

The Sonnet 5.6 loopback proof reserved the full 1,000,000 input-token
ceiling at USD 4 per million tokens, the most expensive applicable cache
write category, plus 32 output tokens at USD 10 per million. At the
reviewed standard global price, uncached input costs USD 2 per million,
cache reads USD 0.10, 5-minute writes USD 2.50 and 1-hour writes USD 4.
Output already includes thinking. No extra thinking tokens are added.
There is no additional percentage buffer in that calculation. The
conservatism comes from pricing the entire input ceiling as 1-hour cache
writes, even for a short payload, and reserving every allowed output
token. The full ceiling cannot fit the proposed local budget.

## Counted Haiku price and policy

The initial counted path pins `claude-haiku-4-5-20251001` and the
standard global direct tariff. Its single published price band avoids
tier-dependent estimates for the first pilot. Per million tokens, the
rates are USD 1 input, USD 0.10 cache read, USD 1.25 for 5-minute cache
writes, USD 2 for 1-hour cache writes and USD 5 output.

- The final request is fixed to `Reply only OK.`, `max_tokens: 32`,
  standard-only service tier and `thinking: {type: "disabled"}`. Haiku 4.5
  uses the standard tariff and rejects the `inference_geo` request field.
  A missing geography in its response is compatible with the reviewed
  tariff. An explicitly different geography remains unverified.
  Tools, explicit cache, history, retries and fallbacks are outside this
  route. The payload cannot be edited through the launcher.
- Verify organization with the developer key and verify its workspace on
  the model and count responses. Validate the exact active model and limits.
  Send the same input projection to `POST /v1/messages/count_tokens`.
  Counting is a documented free operation with its own limits, separate
  from generation. On transport error, rate limit, wrong identity, missing
  count or expired evidence, stop before dispatch.
- The valid count (c) is a positive integer up to 64. The local policy
  reserves (max(256, 4c + 64)) input tokens at USD 2 per million,
  plus 32 output tokens at USD 5 per million. It hashes the final wire
  body and binds the evidence to the credential, workspace, model,
  tariff revision and short validity window. The persisted barrier
  revalidates these facts and requires monetary consent and remaining
  local capacity.
- The reservation is USD 0.000672 to USD 0.000800, within the initial
  local USD 0.001 daily and USD 0.01 monthly budgets. The estimate is
  the provider count at the uncached rate plus the full output cap.
  The bound here is a conservative admission policy for this fixed
  measured input and a generous overhead margin. The provider count
  is approximate, and the reserve does not guarantee the final bill.
- Measure actual uncached, cached, both cache-write contexts and output
  independently. Preserve any overshoot or indeterminate commitment.
  If the provider reports thinking for the disabled mode, do not settle
  it as a normally attributable result. Keep actual invoice/credits
  separate and unknown until there is provider evidence.

[Sonnet reference prices](https://platform.claude.com/docs/en/models/sonnet-5-6/overview) ·
[Haiku reference prices](https://platform.claude.com/docs/en/models/haiku-4-5/overview) ·
[Token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting) ·
[Thinking settings](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration)

## Operator procedure

1. On your own initiative, confirm the observed prepaid API balance of at
   least USD 5 and disabled auto-reload in **Claude Console → Billing**.
   Use a dedicated workspace and developer key. Subscription allowances,
   subscription extra usage and promotions are independent of this Console
   balance. Manual account
   evidence records what the administrator saw, its capture or declaration
   time and the applicable scope. A historical capture grants no current
   spend authority.
2. Use the private terminal helper to store a dedicated [Developer API key](
   https://platform.claude.com/docs/en/manage-claude/api-keys) separately.
   Enter the key at the hidden prompt. The helper checks only local input
   safety and rejects recognizable Admin keys. The preflight verifies
   Developer access by successfully counting tokens and matching the actual
   organization and workspace. Use the real workspace ID even for Default
   workspace. Confirm the account that created the key in Claude Console.
   Run `./confirm-funding` in an interactive terminal. Explicitly confirm
   the organization UUID and workspace ID suggested by the private Console
   inventory, when available, or enter the correct IDs. Enter the current
   prepaid API balance in USD and confirm that Console auto-reload is off.
   The local confirmation expires in 15 minutes.
3. Run `./manage preflight`. Verify the model, count estimate,
   estimated cost and exact reserve. Preflight makes no inference. A
   future live run requires a separate operator action and a fresh
   preflight in that run. Its privately persisted verification precedes
   the monetary reservation.
4. After explicit authorization, run the one-shot launcher and type its
   approval phrase. It creates a fresh isolated ledger and checks a
   recent read-only fingerprint inventory of the conventional instance
   for overlap. No provider credential is printed or supplied in shell
   arguments. The gateway has no public listener.
5. Inspect the private result and ledger for provider request ID, initial
   count, reservation, measured buckets, calculated cost and amount
   released. Compare any separately reported credit balance and Usage &
   Cost Analytics without treating aggregate or delayed records as proof
   of a particular message. Stop on possible incomplete dispatch and
   preserve the store. Never recreate or delete the ledger to try again.

## Handling a rejected live request

The first manual run completed preflight and received HTTP 400 from
Messages. The retained wire digest matched the original payload, which sent
`inference_geo: "global"` to Haiku 4.5. The documented incompatibility
explains the rejection. The original result retained status and request ID
and did not retain the provider's error envelope.

The adapter now keeps the recognized upstream error type and a fixed
sanitized reason in the receipt when available. It returns a fixed
description to the pilot launcher. Raw provider messages and payloads
are discarded. HTTP rejection and incomplete usage do not settle a
commitment automatically.

Anthropic documents that failed requests are not charged. The isolated
pilot can reconcile a confirmed HTTP 400 validation rejection using the
native coverage epoch, persisted barrier, scoped transport receipt and
provider request ID, final provider-error event, and the matching
pre-dispatch payload digest and tariff evidence. The historical payload
is accepted because Haiku 4.5 explicitly rejects its geography field.
For the corrected payload the receipt must carry the provider's
`invalid_request_error` type. Timeouts, local errors, ambiguous receipts,
and any contrary usage or cost evidence leave the commitment outstanding.

`./manage reconcile` runs offline against the original isolated database.
One transaction records a policy-versioned audit entry linked to the
original events and releases the budget commitment. Replaying identical
evidence returns the same result. It leaves the original attempt,
reservation amount, dispatch barrier and count in place. Reported charge
and measured usage remain unknown. The Spend Limits list is in early
access for Claude Console organizations. If it is unavailable, inspect the
organization and workspace on the Console Spend limits page.

The reviewed follow-up uses the same database, budget, submission counter,
connection and credential. Run `./confirm-funding` and `./manage preflight`
in the review directory to verify fresh funding and the corrected wire.
After the original UTC day has ended and the operator explicitly approves,
`./manage run` requires a terminal confirmation phrase and allows one
additional submission, with its own barrier, on a new budget day. A
reconciled attempt still counts toward its original daily submission limit.
An inconclusive follow-up closes access to further sends for this pilot.

## Live HTTP 200 with unresolved accounting

The manual follow-up returned the expected Haiku snapshot and a converted
`stop` response. The pilot's exact `OK` check failed. The saved result
contains neither the original completion text nor the raw usage fields,
and the registry has no usage event. The difference from the expected
text and the exact usage field that prevented normalization cannot be
recovered from the existing evidence. The reservation remains outstanding.
The rejection reconciliation rule cannot settle a successful HTTP response.

For the fixed Haiku request, the adapter now accepts an omitted service
tier when the wire explicitly selected `standard_only`. With no cache
controls in the wire, it accepts nullable cache counters when there is
no conflicting cache evidence. Explicit alternative pricing and any
thinking block or nonzero thinking count still prevent settlement under
the reviewed contract. A successful response can carry an allowlisted
usage diagnostic in its private receipt. The operator report classifies
the functional result without saving completion text. An unexpected
answer may still settle when its scoped usage is complete.

The native gateway checks credential-inventory freshness at admission
and binds its expiry to the final dispatch proof. The runner sets migration
paths to the isolated pilot root before loading database modules.

[Inference geography support](https://platform.claude.com/docs/en/manage-claude/data-residency#model-availability) ·
[Messages API](https://platform.claude.com/docs/en/api/messages/create) ·
[Service tiers](https://platform.claude.com/docs/en/api/service-tiers) ·
[Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) ·
[Claude API errors](https://platform.claude.com/docs/en/api/errors) ·
[Prepaid billing](https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage) ·
[Spend limits](https://platform.claude.com/docs/en/api/http/beta/organization/spend_limits/list)

Apply the same design to token-counting APIs of other providers only after
checking their billing, scope, content projection, caching, error and
confidence contracts. Claude Agent SDK session control remains a separate
investigation.

## Schema upgrade, backup and rollback

Migration 007 rebuilds `budgetCommitments` to add the `provider_rejected`
state (schema 6 to 7, `SCHEMA_VERSION` 7 to 8). Its
[regression test](../../tests/unit/budget-provider-rejection-migration.test.js)
covers record preservation, SQLite integrity, foreign keys, restoring the
pre-migration backup and rolling back an interrupted rebuild on
`better-sqlite3` and `node:sqlite`. An upgrade and restore with the
`0.1.0-preview.5` code was also checked on a disposable store.

- The automatic backup is written under `DATA_DIR/db/backups`, next to the
  runtime's data directory and not next to the database being migrated. An
  isolated launcher with a temporary `DATA_DIR` loses that copy when the
  container exits, and a failed backup only logs a warning. Before running
  any command that may migrate a ledger, stop its owner and take a verified
  manual copy of the database, including committed WAL content.
- To restore, stop every owner, keep the upgraded files as evidence, remove
  the `-wal` and `-shm` files and put the backup in place of `data.sqlite`.
  Indexes are recreated at startup. A restore drops everything recorded after
  the backup, so never use it to discard a possible submission.
- Preview.5 opens an upgraded ledger without a restore. It counts a
  `provider_rejected` commitment as pending again, which reduces capacity
  and grants no extra spend.
