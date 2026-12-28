# GitHub Copilot resource management

The Smart Router administrative view can collect GitHub Copilot billing
reports for individual accounts. The Collector has independent global
and per-account opt-in controls. A manual refresh works after the global
switch is enabled. This integration is read-only with respect to GitHub.
It does not authorize dispatch, discover a Copilot execution credential,
change billing, adjust budgets, or send prompts.

## Sources and scope

The client pins GitHub REST API version `2026-03-10` and uses HTTPS GET
requests to `api.github.com`. It verifies the token's user ID and login
with `/user` before requesting personal billing reports. GitHub documents
`Plan: Read` for both billing endpoints. The authenticated-user endpoint
does not require an additional fine-grained permission.

| Endpoint | Evidence |
| --- | --- |
| `/users/{username}/settings/billing/ai_credit/usage` | Current UTC calendar month and, on manual refresh, the two preceding months for product Copilot and the Copilot AI Credits SKU, with model, SKU, AI Credits, USD usage amounts, discounts and optional token counts |
| `/users/{username}/settings/billing/premium_request/usage` | Separate legacy report for product Copilot, using the current month or an explicitly selected historical month within the documented 24-month window, plus the two preceding months on manual refresh |

An empty successful report shows that no usage rows were returned. An
unavailable report, incomplete response and an explicit zero in a row
are separate states. Monetary amounts and fractional credits are
preserved as exact decimal strings. Input, output, cache and image
token counts are optional and independent. Missing token fields stay
unknown. Both reports retain their source, period, scope, observation
time and freshness. The Collector retains its last validated evidence
on malformed, partial or failed reads, records changes and honors rate-limit
backoff. Report history records evidence revisions, plan and allowance
changes, and revised rates for a matching model and SKU. Only the latest
report rows are shown. Legacy requests and AI Credits are never summed
or converted into each other.

The authenticated user ID establishes the personal billing resource.
It does not verify plan, subscription ownership, current flex allotment,
remaining allowance, budget enforcement, or a final invoice. Those fields
stay unknown or have explicit administrator provenance when declared.
Personal included credits reset at midnight UTC on the first of each
calendar month according to GitHub's published policy. The subscription
billing date can differ. The documentation defines the credit unit as
USD 0.01. A positive net USD amount in a usage report is distinct from
a posted charge, and a zero does not establish future exposure. Values
in this view do not affect Budgets, Cost & Savings, Eligibility Policies
or Smart Router ranking.

An account can reference multiple existing PipoRouter GitHub connections.
A single Collector job and report cover the billing ID, regardless of
the number of linked connections. The connection links are declared.
Organization and enterprise license records are also declaration-only,
scoped to the declared billing entity. They do not trigger personal
API calls or receive a share of a personal report. A future corporate
collector must verify entity membership and billing authority and read
the correct shared billing pool independently.

[Billing Usage REST API](https://docs.github.com/en/rest/billing/usage) ·
[Authenticated user REST API](https://docs.github.com/en/rest/users/users#get-the-authenticated-user) ·
[Copilot billing](https://docs.github.com/en/billing/concepts/product-billing/github-copilot-billing) ·
[Individual billing and credit renewal](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing)

## Private, read-only acceptance

1. In GitHub, open **Settings → Developer settings → Personal access
   tokens → Fine-grained tokens → Generate new token**. Name it
   `PipoRouter - Personal - Copilot Billing`, select your personal
   account as resource owner, and choose a short expiry. Select
   **Public repositories** and grant no repository or organization
   permissions. Under **Account permissions**, set **Plan** to
   **Read-only**. Leave other optional permissions unset. Use a
   dedicated token independent of CLI, IDE, ACP and OAuth credentials.
2. On the VPS, run the command below **as the account that will own the
   runtime secret**. Enter the token only in the private terminal. The
   command requires a tty, disables echo and refuses to replace a
   previous file.

   ```sh
   python3 - <<'PYTHON'
   import getpass
   import os
   import re
   import warnings
   from pathlib import Path

   os.umask(0o077)
   folder = Path.home() / "piporouter" / "copilot-billing-secrets"
   folder.mkdir(mode=0o700, parents=True, exist_ok=True)
   if folder.is_symlink() or folder.stat().st_mode & 0o077:
       raise SystemExit("The secret directory must be private.")
   warnings.simplefilter("error", getpass.GetPassWarning)
   try:
       token = getpass.getpass("Dedicated Copilot billing token: ")
   except (EOFError, KeyboardInterrupt, getpass.GetPassWarning):
       raise SystemExit("Use a private interactive terminal.")
   if not re.fullmatch(r"github_pat_[A-Za-z0-9_]{20,255}", token):
       raise SystemExit("A fine-grained GitHub personal access token is required.")
   flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
   try:
       with os.fdopen(os.open(folder / "copilot-personal", flags, 0o600), "w") as handle:
           handle.write(token + "\n")
   except FileExistsError:
       raise SystemExit("An existing token was preserved.")
   print("Dedicated Copilot billing token saved privately.")
   PYTHON
   ```

3. Use a disposable PipoRouter checkout with an isolated SQLite database.
   Give the runtime user read access and ownership of the secret file,
   keep the directory at `0700` and the file at `0600`, and mount that
   directory read-only when using Docker. Set
   `COPILOT_BILLING_ENABLED=true`,
   `COPILOT_BILLING_SECRETS_DIR` to the absolute path **inside the running
   environment**, and
   `COPILOT_BILLING_SECRET_REFS=ref:copilot-personal`.
   Permit HTTPS access to `api.github.com` for this isolated runtime.
4. Sign in locally as a dashboard administrator and open **Smart Router →
   GitHub Copilot billing evidence**. Declare a **Personal account** with
   your GitHub login, numeric user ID and the reference
   `ref:copilot-personal`. GitHub's public GET `/users/{username}` displays
   the numeric `id` without a token. Optional fields come from your own
   plan settings. Link existing GitHub connections only when they share
   that billing scope. Select **Refresh**. Leave periodic collection
   disabled for initial acceptance.
5. Verify account identity, each report's month and status, and the
   returned model, unit and amounts. Compare usage with the same period
   in GitHub's personal billing settings. Record missing periods or
   permissions without changing the account plan or budget. Availability
   for this account remains unverified until this acceptance is performed.

A safe future protected execution investigation should evaluate public
Copilot CLI or ACP contracts, applicable terms, model and tool semantics,
provider acknowledgments, measured usage attribution, billing scope,
credential separation and enforceable single-submission behavior.
This collector does not use credentials extracted from Hermes, VS Code
or Copilot CLI.

[Creating a fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token)

## Comparing a usage report with a payment

Compare each receipt in **Billing and licensing → Payment history** with
the product, plan, billing period and line items it records. Look for
proration, subscription charges, metered charges, discounts, taxes and
adjustments only when those lines are present. Current Copilot Pro+ list
price is USD 39 per month, with 3,900 base and 3,100 flex AI Credits in the
published plan. This does not establish the account's plan or explain a
different receipt. Additional usage can be billed separately and its usage
dates can differ from the payment date. Use the same month and model filters
in **AI usage** for the usage reconciliation. Keep final paid amounts,
reported net usage and current plan or allowance evidence separate.
[Copilot individual billing](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing) ·
[Payment history and receipts](https://docs.github.com/en/billing/how-tos/set-up-payment/manage-payment-info#viewing-payment-history)

See the [SDK, CLI and ACP review](COPILOT-PROTECTED-EXECUTION-REVIEW.md)
for the limits of a future protected execution pilot.

For loopback deployments that use the administrative relay, the persisted
Copilot evidence can be viewed through the authenticated
`GET /api/smart-router?copilotAccount=<account-id>` route. Keep declarations,
manual collection and schedule configuration on the private operator path
unless the deployment explicitly permits those individual administrative
actions. The existing inference ingress restrictions continue to apply.

## Personal live validation

A dedicated fine-grained PAT returned the expected authenticated personal
identity and GitHub's `plan=read` permission header. The filtered AI Credits
report returned three monthly observations. The live API uses product
`Copilot` with SKU `Copilot AI Credits`. The product name in the published
sample produced HTTP 404 when used as a filter. A regression fixture covers
both the documented sample and the verified live envelope. The separately
filtered Copilot usage summary agreed with the monthly monetary totals and
was used for comparison only. The premium request report returned empty
monthly rows.

Usage, discounts and net amounts are visible in Smart Router. Plan,
allowance components, current balance, overage settings and actual
payments remain separate evidence. A month of recorded usage with zero net
metered charges does not establish the subscription charge or plan. User
reports, receipts and credentials remain outside the repository.
