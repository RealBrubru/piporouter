# OpenRouter Resource Management v1

The OpenRouter adapter keeps model and endpoint identities separate from price and credit evidence. The existing Smart Router planner, local key eligibility, Budget Manager ledger, Attempt Registry, and single-send transport serve the new provider. OpenAI direct retains its policy and does not use these OpenRouter observations.

## Discovery and evidence

- [Model catalog](https://openrouter.ai/docs/api/reference/models) presents provider model IDs and reference rates. Protected discovery uses the authenticated `/api/v1/models/user` view to identify models accessible to the credential. Exact variants retain their suffixes, including `:free`. The adapter does not substitute router aliases or pricing variants. A free variant is a catalog classification, with no guarantee of eligibility, availability or a zero invoice.
- [Model endpoints](https://openrouter.ai/docs/api/api-reference/endpoints/list-all-endpoints-for-a-model) supply endpoint tags, advertised status, supported parameters, context and token bounds, and endpoint prices. Token prices are USD per token on discovery and are converted exactly to USD per million tokens for the budget tariff. Per-request and per-image rates remain separate. Evidence has its source, scope and a 60-second freshness window.
- [Current API key](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key) provides observed key limits and usage. [Remaining credits](https://openrouter.ai/docs/api/api-reference/credits/get-remaining-credits) is an optional separate account observation with its own authorization. Neither observation is a local budget or proves a promotion, entitlement, prepaid funding source, or final invoice. Absence of credit or limit metadata is unknown. No background discovery or inference probe is enabled.

## Protected execution

The first path supports standard, text-only Chat Completions JSON. The administrator must approve the exact model, connection, endpoint slug, tariff revision and live spend consent. The dedicated workspace must have no BYOK, private endpoints, preset injection or implicit plugins. The protected key is restricted to one exact canonical model and its budget connections. Strict zero-additional-charge profiles remain ineligible.

The adapter rejects stale, ambiguous or incomplete endpoint evidence, pricing changes, variable prices and unsupported surcharges. It requires the endpoint to advertise `max_tokens`, limits the estimated input and requested output against its catalog limits, and sends `provider.only`, `provider.order`, `allow_fallbacks: false`, `require_parameters: true` and a `max_price` backed by the approved tariff. OpenRouter defines the token caps in USD per million tokens. Regional or variant prefixes can match multiple endpoints, so the adapter refuses ambiguous matches. The request contains one model and no alternate model list. These controls depend on the provider honoring the documented routing contract. The local reservation is an estimate. See [provider selection](https://openrouter.ai/docs/guides/routing/provider-selection) and [model fallbacks](https://openrouter.ai/docs/guides/routing/model-fallbacks).

OpenRouter documents an omitted per-request price as zero for the `max_price.request` filter. An omitted image price is inapplicable to the validated text-only request. Explicit unknown or positive auxiliary prices remain unsupported. Numeric `discount` is separate commercial metadata. The adapter uses the listed token prices directly and does not apply a discount again. Prompt and completion rates must be explicit, including on `:free` variants. The request still sends zero caps for request and image charges. The caps filter routing candidates and do not replace final cost attribution.

The shared budget ledger commits daily and monthly capacity atomically and records the route revision and price evidence used on the attempt. Admission revalidates the credential, eligibility, tariff, endpoint evidence, exact wire body and policy. After the durable barrier the transport makes at most one submission, with no redirect, retry, alternate provider or conventional fallback. The experimental Protected Gateway can consume an explicitly provisioned OpenRouter budget store. Its routing mode remains disabled when no store is configured.

## Accounting

[Usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting) distinguishes `usage.cost` from upstream cost details. The ledger estimates and reserves before sending, calculates usage at the pinned tariff, and preserves the exact reported decimal and generation ID as separate Attempt Registry evidence. For capacity, it uses the larger of calculated and reported values once per settled generation. It does not add upstream or breakdown costs to `usage.cost`. A separate [generation lookup](https://openrouter.ai/docs/api/api-reference/generations/get-request-&-usage-metadata-for-a-generation) can normalize `total_cost` for offline reconciliation; it is not polled or added to the ledger automatically.

Missing model, returned provider, generation ID, complete usage, explicit non-BYOK evidence, or reported cost leaves the reservation exposed. A duplicate reported generation cannot settle a second attempt. Reported usage follows the provider's response, with any invoice, fees, taxes or later corrections remaining separate. Workspace credit and key limits do not guarantee a maximum charge.

## Future real pilot

Use a fresh private store and a dedicated personal OpenRouter credential with a small spend limit. Verify the workspace has no BYOK, private routing, account-level preset, or automatic plugin configuration. Confirm the exact model and endpoint and approve their applicable Standard tariff. Use the read-only source command to inspect them before provisioning. Its stdin JSON has `apiKey` and optionally a separate `creditsKey` when the account grants access to account balances. Preserve its output privately.

```sh
umask 077
node scripts/openrouter-resources.mjs inspect "$model_slug" < "$private_credentials" > "$evidence_file"
```

Use the [Budget Manager](BUDGET-MANAGER-EXECUTION.md) private input with `provider: "openrouter"`, the exact model slug (without the outer PipoRouter prefix), and a `route` in each connection with `endpoint`, `revision`, `noByok: true` and `noPrivateRouting: true`. Record the normal `estimated-spend-live-v1` consent. Keep credential material outside Git.

```sh
umask 077
node scripts/budget-manager-pilot.mjs init "$pilot_dir" < "$private_input"
node scripts/budget-manager-pilot.mjs refresh "$pilot_dir" "$connection_id"
node scripts/budget-manager-pilot.mjs serve "$pilot_dir" "$pilot_port"
```

Refresh performs read-only discovery with the selected credential. Keep the runtime isolated and allow only verified HTTPS to the official OpenRouter host for this pilot. Once separately authorized, submit exactly one short JSON request with model `openrouter/<author>/<slug>` and an explicit `max_completion_tokens` through the isolated listener, or through a separately provisioned experimental gateway budget store. Shut down ingress and review the attempt, barrier, cost fields and reservation before considering any later submission. Preserve uncertain commitments. No real inference was executed for this increment.

## Dynamic free model discovery

Smart Router administration can list exact text-only `:free` variants
for a configured OpenRouter credential, refresh an exact model through
official HTTPS GET requests, and display the last saved observation.
Variant and snapshot suffixes remain part of the identity. A previously
listed model missing from both catalogs is marked removed from the
catalog. That signal does not establish permanent provider discontinuation.
A model missing only from the credential catalog has a separate state.

A free label and verified zero endpoint rates are separate signals.
Missing token rates cannot establish a zero tariff. A nonzero rate on
a free variant is flagged. The key's monetary limit, account credits
and free request capacity are different measures. A historical HTTP
429 is a rate-limit observation. The supported catalog and key endpoints
do not establish remaining free calls or the reason for quota exhaustion.

Catalog evidence expires after 60 seconds and credential rotation
invalidates prior observations. The dashboard uses the existing
credential-bound evidence store under an administrative namespace.
Protected Smart Router diagnostics retain their own execution evidence.
The dashboard can read a configured isolated budget gateway without
starting it. A certified live attempt with the current binding and
exact model and endpoint can corroborate a historical provider charge.
Loopback attempts and unattributable receipts do not verify a zero
charge. History cannot authorize the next request.

Transport, measurement, settlement and functional results are separate.
The generic dashboard does not evaluate response content. The isolated
functional follow-up used one exact free variant, a single protected
submission and a 256-token ceiling. It returned HTTP 200 and the
expected response with complete usage and a zero charge, corroborated
by the generation API. The earlier pilot also settled at zero but
exhausted its 32-token output allowance before producing visible text.

Dispatch requires fresh evidence and existing financial controls.
Discovery does not run inference probes or change Eligibility Policies
or fallback.

## Protected gateway and client onboarding

The opt-in gateway receives `POST /v1/chat/completions` on the
application server. Provision a separate private Budget Manager store
as above, using a `pr-protected-` local key. Start the gateway in
`budget_manager` mode with `PIPOROUTER_PROTECTED_GATEWAY_DIR` and
managed shutdown. Keep provider credentials exclusive to that store.
The endpoint routes the exact configured model through the budget
executor. Responses from the executor identify the mode and provider
with `x-piporouter-protected-mode` and
`x-piporouter-protected-provider`.

Use the existing `refresh` command to update the isolated store's
credential-scoped catalog and endpoint evidence. The gateway rechecks
the exact binding, tariff, route and evidence during admission and at
the persistent dispatch barrier. Expired or incompatible evidence
produces an explicit refusal. Administrative free-model discovery
uses its own evidence namespace and cannot refresh a dispatch permit.
A free listing or a past zero charge cannot satisfy a strict
zero-additional-charge requirement. Conventional routing stays separate
and a protected key cannot fall through to it.

For an initial Hermes trial, create a separate profile without cloning
existing credentials. Use a private gateway address with base path
`/v1`, the restricted PipoRouter local key, and the exact canonical
`openrouter/<author>/<model>[:free]` ID. Keep the dashboard relay
admin-only. Validate the profile against a disposable loopback fixture
first and inspect the actual request. The protected gateway currently
accepts non-streaming text Chat Completions with an explicit
`max_completion_tokens` bound. Tools, auxiliary model calls and
Responses API requests are outside this contract. Disable those
features, retries and fallback in the test profile. If the installed
client cannot emit the supported request, stop the trial and review
the compatibility gap before enabling live credentials. Switching back
to the original profile needs no change to its configuration.

## Periodic resource discovery and lifecycle

The production runtime supports the optional
`OPENROUTER_DISCOVERY_ENABLED=true` switch. Configure a direct OpenRouter
API-key connection and its interval in the Smart Router administration
page. Collection is disabled by default, and each connection requires
separate opt-in for scheduled work. Manual collection and an exact-model
refresh use the same Collector queue and provider lease. Keep outbound
access restricted to the official HTTPS metadata service. Do not reuse
this administrative store for protected execution credentials.

Collection uses GET only for the public model list, credential model
list, exact model and endpoint records, key limits, and credits if
the existing key permits access. It reuses the public model response for
up to 60 seconds. Endpoint requests rotate through up to eight exact
text models per cycle. An exact manual refresh can include one additional
selected model. A newly listed free variant keeps its exact ID, separate
from the paid model and any discovery aliases.

History records provider source, effective scope and observation time.
Known prices, status, spending limits and credit observations can
record changes. An explicit expiration date is shown independently
of listing status. Model removal requires absence from both lists
and a corroborating 404 for the exact public model. An incomplete
catalog, failed read or missing monetary field does not erase the
previous comparison point or imply a zero. A model's absence from an
endpoint sample does not establish a permanent endpoint removal.

An SQLite lease serializes the OpenRouter jobs across processes and
expires after an interrupted owner. Durable scheduling and failure
history survive restart. HTTP 429 uses the Collector backoff and
honors Retry-After up to one day. A rotated credential starts a
separate observation scope and scheduled collection pauses until the
administrator saves the configuration again. The page shows recent
changes and failures and retains the original observation timestamps.
The full change records remain in the local database.

Automated observations are diagnostic, with a 60-second validity
window. The configured cadence and endpoint rotation can leave some
observations expired. Data from this schedule does not authorize a
connection, accept a tariff, refresh the protected execution store
or substitute for its revalidation at dispatch. The monetary limit
on a key and the account credit balance do not measure remaining
free requests.

## Hermes text client

The OpenRouter protected text path accepts the legacy `max_tokens`
spelling as an explicit output cap. If both cap fields are present,
they must match. The adapter forwards one cap and enforces the
approved profile and endpoint limits. An explicit
`reasoning_effort` is mapped to OpenRouter's equivalent
`reasoning.effort` only when the exact endpoint advertises
`reasoning`. The parameter remains in the final serialized
request, including in the reservation and dispatch checks.
[OpenRouter Chat API](https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request)

For this trial, use a clean Hermes profile with a custom Chat
Completions base URL, a dedicated local gateway key, no tools,
no fallbacks, no streaming, one client attempt and zero recovery
cycles. Pass the output limit explicitly to the Hermes agent
constructor. The configured model context must reflect the provider's
catalog. Hermes may attempt metadata discovery separately. A bounded
loopback trial can supply catalog context without exposing the
protected gateway's inference route to an unrestricted client.

The Hermes agent core and interactive CLI have separate startup
requirements. Validate the latter's session gateway before using
this configuration for everyday interaction. Streaming, tool
calling, multi-turn tool execution and auxiliary routes remain
outside the protected text contract.
