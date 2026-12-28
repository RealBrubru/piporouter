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
  standard tier, global inference and `thinking: {type: "disabled"}`.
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
   Use a dedicated workspace and developer key. The former Max grant,
   Claude Pro usage windows, subscription extra usage and Claude Duet
   promotion are independent of this Console balance. Manual account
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

Apply the same design to token-counting APIs of other providers only after
checking their billing, scope, content projection, caching, error and
confidence contracts. Claude Agent SDK session control remains a separate
investigation.
