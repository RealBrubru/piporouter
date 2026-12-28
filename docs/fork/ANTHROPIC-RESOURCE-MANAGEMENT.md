# Anthropic and Claude resource management

Step 237 adds administrative economics for Claude subscriptions and Claude
Console API organizations. The shared Collector handles scheduling, leases,
rate-limit backoff and persistent evidence. Smart Router shows the evidence
with `dispatch: not_authorized`. Quotas, Budgets and Cost & Savings link to
that view. Provider limits and reported costs remain independent of local
reservations, eligibility, estimates and financial authorization.

## Scope and evidence

| Resource | Source and interpretation |
| --- | --- |
| Claude personal or organization subscription | Administrator-declared plan, usage windows, renewal timestamps, extra usage and optional purchased or promotional subscription usage credits. Missing limits and balances stay unknown. A declared five-hour or weekly window is a snapshot, including for Claude Code. |
| Claude Agent SDK | A supported sign-in with a Claude plan draws from that plan. A Console API key draws from the Console organization's API terms. No SDK session is created by the Collector. |
| Claude Console API | One record per verified organization UUID, with optional workspace limits and declared connection association. Organization amounts and limits are read once regardless of the number of connections. A declared connection association does not verify an inference key's ownership. |
| Console API credits | Explicit administrator snapshots for included, purchased, promotional or other balances, with amount, expiry, renewal and validity when known. They apply to the organization. Expiration invalidates the declaration without creating a new balance or assuming renewal. |
| Provider charges | The analytics cost report gives usage cost after discounts and before credits. It excludes amounts reported elsewhere, such as applicable commitment fees, and does not prove a receipt, an invoice, payment or the credit balance. |

Claude publishes monthly Console API credits for eligible Max, Ultra and Team
plans. Linking and a credit grant are account-specific. Team grants are
pooled and unused included credits expire at the end of their cycle.
Purchased credits have their own expiry. Console auto-reload can buy
additional credits, and invoiced accounts can incur costs beyond applicable
credits. Extra usage credits on Claude subscriptions are distinct from the
Console pool. Neither product's entitlement is inferred from a plan name.
An explicit zero is retained with its provenance. Absent or expired
evidence gives no verified balance. [Monthly API credits](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans) ·
[Console billing](https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage) ·
[Claude usage credits](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) ·
[Agent SDK billing](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)

## Official contracts

Every wired call uses GET on the fixed Claude API origin with TLS,
`anthropic-version: 2026-10-21`, credentials only in headers and redirects
disabled. The Collector uses the following operations.

- `/v1/organizations/me` verifies the configured organization before reporting.
- `/v1/organizations/analytics/usage` and `/analytics/cost` use the
  documented `analytics-usage-cost-2026-08-24` beta. They read matching
  seven-day UTC windows, ending at the previous UTC midnight with at least
  24 hours for provider refresh. Rows are grouped by model, workspace and
  product, with cost further split by component and token type. Usage
  retains uncached input, output, cache read and 5-minute and 1-hour cache
  writes. Cost amounts are decimal US cents, converted exactly to nano-USD.
  Pre-credit cost and list-price differences remain separate from tokens.
  Matching report dimensions do not tie aggregate amounts to any individual
  inference. A complete empty report remains empty. An unavailable watermark
  or partial page does not replace prior usable evidence.
- `/v1/organizations/rate_limits` and
  `/v1/organizations/workspaces/{workspace_id}/rate_limits` return
  configured limits and model groups. Workspace reads request inherited
  values. These are not remaining counters or reset times. Dated IDs and
  aliases in a rate group share limits. Group membership does not resolve
  a model alias to the served snapshot.
- Optional `/v1/models` uses a separate dedicated developer API key and
  checks its organization first. The credential-scoped catalog preserves exact
  names, capability flags, input and output limits and lifecycle dates when
  present. An unlisted model indicates a listing change for the credential.
  Only exact reviewed direct API model IDs receive published reference
  rates. Standard Sonnet 5.6 and the two prompt-size tiers of Haiku 5.5
  include distinct cache read and write rates. Other model pricing is
  unknown. This does not update the approval store or grant dispatch.

Analytics uses `next_page` with `page`, rate limits use a nullable
`next_page` with `page`, and models use `last_id` with `after_id`.
The client bounds pagination and rejects repeated rows or cursors rather
than storing inflated totals. It uses the shared Collector's persisted
backoff and honors `Retry-After` for 429s. Older reports use different
endpoints and grouping. The Collector does not fall back to legacy reports
or combine them with the new analytics. Claude Code Analytics is a separate
daily organization report with actor-level identifiers and estimated costs.
It does not establish current usage-window capacity. This version does not
collect that actor-level feed.

The wired analytics credential is a Claude **Console** Admin API key.
A personal Console account without an organization cannot create it.
A Claude Team subscription is not a Console organization. Claude Enterprise
has its own official analytics credential with `read:analytics`; this
version represents Enterprise subscription economics by declaration only.
Cloud platform, OAuth and workload federation authentication are outside
this Collector's initial scope. [Analytics and legacy comparison](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) ·
[Rate limits](https://platform.claude.com/docs/en/manage-claude/rate-limits-api) ·
[Claude Code Analytics](https://platform.claude.com/docs/en/manage-claude/claude-code-analytics-api) ·
[Admin keys and tokens](https://platform.claude.com/docs/en/manage-claude/admin-api-keys) ·
[Models API](https://platform.claude.com/docs/en/api/typescript/models/list)

## Personal validation

Step 238 verified authenticated Claude Console organization and workspace
identity, usage and pre-credit cost reports, and configured rate limits in
a read-only run. The dashboard was validated against the same organization
scope, with periodic collection disabled. Account-specific evidence stays
in the private deployment archive. Empty reports, credits, actual provider
charges and available capacity remain distinct.

## Reproducing personal validation

1. Use a dedicated Claude Console organization and identify its UUID and any
   workspace IDs in Console. Use the organization UUID rather than a
   subscription username. Review the organization Billing page independently
   for the plan link, credit snapshots, auto-reload and invoice evidence.
2. Create a dedicated Console Admin API key in organization settings. Choose
   narrower read scopes if available and compatible with the identity,
   analytics and limit reads. A broad Admin API key remains broad at the
   provider. The PipoRouter component constrains its own HTTP calls.
   To inspect model availability, optionally create a separate developer API
   key in a dedicated workspace. Store only that dedicated key for catalog
   reads. Subscription-only declarations require no credential.
3. In an authorized isolated Linux runtime, provision opaque refs in separate
   directory mounts. Use `ANTHROPIC_ADMIN_SECRETS_DIR` and
   `ANTHROPIC_ADMIN_SECRET_REFS` for admin refs, and the corresponding
   `ANTHROPIC_CATALOG_*` names for optional developer refs. Use an empty
   directory with mode `0700`, owned by the runtime UID, and files with
   mode `0600`. Mount both directories read-only. Set
   `ANTHROPIC_ANALYTICS_ENABLED=true` only for validation. Periodic
   collection remains disabled for each resource by default.

   Use a Bash terminal as the service file owner. Substitute the dedicated
   directory and filename for each credential. This reads directly from the
   terminal and creates a new file without passing the secret to a process.

   ```bash
   (
     set +x
     set -o noclobber
     umask 077
     directory="$HOME/.local/share/piporouter/anthropic-admin"
     mkdir -p -m 700 -- "$directory" || exit 1
     IFS= read -r -s -p 'Dedicated Claude Console Admin API key: ' key </dev/tty || exit 1
     printf '\n' >/dev/tty
     [ -n "$key" ] || exit 1
     printf '%s\n' "$key" >"$directory/anthropic-admin-v1"
     result=$?
     unset key
     exit "$result"
   )
   ```

   Configure `ANTHROPIC_ADMIN_SECRET_REFS=ref:anthropic-admin-v1` and the
   matching runtime directory. Use an independent directory and reference for
   the optional catalog key. Rotate to a new ref, update the local declaration
   with its current revision, and re-enable periodic collection if desired.
   A ref change fences prior evidence from the new credential scope.
4. From an authenticated local admin session, submit this declaration to
   `POST /api/smart-router` with the same-origin
   `x-smart-router-admin: 1` header. Use the runtime's isolated admin
   ingress. Replace the example UUID and use only opaque file references.

   ```json
   {
     "action": "declare_anthropic_resource",
     "expectedRevision": null,
     "declaration": {
       "kind": "console",
       "organizationId": "00000000-0000-4000-8000-000000000001",
       "workspaceIds": [],
       "connectionIds": [],
       "adminRef": "ref:anthropic-admin-v1",
       "catalogRef": null,
       "terms": {}
     }
   }
   ```

   A standalone subscription declaration uses `kind: "subscription"`,
   a local opaque `accountId`, `subscriptionScope: "personal"` or
   `"organization"`, `connectionIds` and `terms`. Subscription terms
   can include `plan`, `extraUsage`, `autoReload`, `usageCredits`,
   `linkedOrganizationId` and `windows`. A window records `product`,
   `period`, `remaining`, `limit`, `unit`, `renewsAt` and `validUntil`.
   The API credit declaration uses `terms.credits`, with an optional
   snapshot per kind. Each snapshot has `grantedNanoUsd`,
   `remainingNanoUsd`, `expiresAt`, `renewsAt` and `validUntil`.
   Money is an integer string in nano-USD and timestamps are Unix
   milliseconds. Use null for unknown amounts, expiry or renewal.
5. Open **Smart Router → Anthropic and Claude resource evidence**. Select the
   Console resource, refresh manually and compare the matching UTC range with
   Console Usage and Cost. Verify organization identity, workspace limit
   provenance, pre-credit versus invoice amounts and distinct cache categories.
   Check that the periodic switch remains off. Compare subscription
   declarations only with their corresponding subscription settings.

Protected Claude Messages API and protected Claude Agent SDK need separate
evaluations. Admit each submission against verified billing identity and
capacity before send. Verify SDK internal calls, continuation, retry,
exposure, cancellation and attributable receipts separately for subscription
and API-key paths. Keep all execution and billing changes out of this
read-only validation.
