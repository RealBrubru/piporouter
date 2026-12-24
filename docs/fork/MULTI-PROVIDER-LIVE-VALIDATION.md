# Multi-Provider Live Validation

An isolated, operator-started harness serves `piporouter/free-text`
through the JSON Protected Gateway. The original Gemini pilot, the
operational Hermes profiles and their ledgers remain separate. The
default installed runtime keeps the multi-provider live path disabled.

## Evidence and token renewal

Use the existing dedicated Gemini Developer API project, the restricted
inference key and the project-scoped verifier. Authenticate the Google
CLI in a private operator configuration outside the gateway. Use
[scripts/mint-gemini-verifier.py](../../scripts/mint-gemini-verifier.py)
with the dedicated project and trial directory. IAM Credentials issues
a 15-minute token with Cloud Platform read-only, Cloud Billing read-only
and IAM OAuth scopes. The verifier service account's existing resource
permissions supply the IAM boundary. The script transfers the operator
token in process memory and atomically replaces a private token file.
A failed renewal leaves the previous file intact. Gemini must still
return fresh valid authorization, model and unlinked disabled billing
evidence for each submission. The gateway reads the token file at each
verification. Keep its directory mounted so replacement is visible.

The current KVM host has no evidenced workload OIDC issuer or managed
workload identity for this service. Workload Identity Federation is
viable once a trusted issuer can attest the gateway host or service and
Google can validate that workload. Local JWKS can omit a public issuer
endpoint where supported, but still requires a trusted issuer and key
rotation. A GitHub Actions identity belongs to its workflow job. Treat
a continuous VPS workload as a separate trust boundary. Before
automation, restrict the subject and audience, limit impersonation to
the existing verifier, verify token rotation and denial, and keep the
token directory isolated. This round creates no federation pool,
identity service or permanent service-account key. [Workload Identity
Federation](https://cloud.google.com/iam/docs/workload-identity-federation) ·
[Short-lived credentials](https://cloud.google.com/iam/docs/create-short-lived-credentials-direct)

## Manual acceptance

The validation host's private wrapper supplies these commands. Run them
from the isolated trial directory:

```sh
./store-openrouter-key
./manage renew
./manage preflight
./manage init
./manage status
```

Use a dedicated OpenRouter key with no automatic credit purchases.
The pinned OpenRouter route is `nvidia/nemotron-3.5-lightning:free`
on `nvidia/nvfp4`; listing, endpoint parameters and zero prices must
be revalidated for this credential. The Gemini route is
`gemini-3.1-flash-lite` with independently verified disabled and
unlinked billing and a declared Free Tier tariff. Both scopes have
the 1,024-token output ceiling and distinct budget policies. An
unverified route keeps the preflight closed. Recheck any applicable
provider data terms and use only synthetic text for these trials.

After separately authorizing each trial, execute in this order:

```sh
./manage trial-a --authorize
./manage status
./manage trial-b --authorize
./manage status
./manage stop
```

Trial A selects Gemini for up to three submissions: one `OK` turn,
one function call for `local_sum`, and one response after the tool
result. Trial B starts a clean Hermes conversation and asks OpenRouter
for a single text response. The harness pins provider selection for
each trial. Each attempt uses the existing protected reserve and
dispatch path. The persistent ledger caps are three Gemini and one
OpenRouter dispatch across the trial store's lifetime, including
possible sends. Status reports provider, measured tokens, local
settlement and available provider charge evidence. A recorded possible
send ends replay eligibility for that trial. A pending dispatch stops
further live admission until reviewed. Provider outages and 429 remain
terminal for the affected request. Tool calling keeps its originating
provider metadata, and only the local synthetic sum tool is available
in trial A.

### Initialization and diagnostics

`manage status` distinguishes an uninitialized, incomplete or ready store.
Preflight uses scratch storage and leaves the store untouched. Init provisions
SQLite, the proof key, both provider bindings and the local client key in a
private staging directory. It publishes the directory only after provisioning
and closing the database. An existing store is refused. The Gemini and
OpenRouter API keys remain in separate private files.

Failures report the command, stage and a bounded reason code. SQLite failures
may include a numeric SQLite code. The host wrapper keeps these diagnostics in
its private directory. Credentials, request bodies, database queries and raw
exception text are excluded. Keep incomplete stores for offline inspection.
Before moving an empty directory left by the earlier initializer, confirm with
the owner lock held that no database, attempt ledger or listener was created.
If a database exists, inspect the ledger and recover only after ruling out
possible dispatches. Preserve all financial records.

The server accepts the Hermes client through a private Unix socket
and a loopback relay. Its container has no network interface apart from
loopback, and its TLS passthrough opens only the required Google APIs
and OpenRouter. The gateway mounts no gcloud or operator credential
configuration. Review the final status for closed owner epochs and
preserve the store. Use `manage stop` for a running trial and keep the
store for investigation after a crash. Never reset its ledger to repeat
a trial.
