# Gemini Resource Management v1

This increment covers the **Gemini Developer API with an API key**. The
upstream conventional Gemini translator and connector keep their existing
behavior. Vertex AI, OAuth-powered Gemini CLI, Gemini web and consumer
subscriptions are outside this scope.

## Evidence contract

| Evidence | Source and boundary |
| --- | --- |
| Exact IDs, base model IDs, versions, token limits and supported methods | Credential-scoped, paginated [Models API](https://ai.google.dev/api/models). The Collector sends only GET requests to the fixed Developer API host, using a key header. Catalog presence establishes listing, not generation availability. Base IDs and versions describe a provider relationship. They do not make alias tariffs, lifecycle dates or quota scopes interchangeable. |
| Model removal or lifecycle | A complete listing can establish a disappearance from that credential's catalog. An incomplete result leaves prior evidence intact. A listed model with no methods field has unknown capabilities, while an explicit empty list declares no supported methods. Deprecations and earliest shutdown dates are transcribed from the [deprecation schedule](https://ai.google.dev/gemini-api/docs/deprecations). The earliest published date is not proof of removal. |
| Published tariffs and Free Tier availability | Administrative transcription from the [pricing page](https://ai.google.dev/gemini-api/docs/pricing), scoped to the exact model, declared tier and input size band. The API listing has no tariff or Free Tier entitlement field. The reference uses exact USD per million token decimals. Other charge components and currency conversions are out of scope. |
| Nominal limits and effective project limits | Separate administrative values from the [rate-limit documentation](https://ai.google.dev/gemini-api/docs/rate-limits) and [active limits in AI Studio](https://aistudio.google.com/rate-limit). Both are declarations in this version. A listed limit is not a guarantee of available capacity. |
| Tier, billing and project identity | Declared by the administrator after checking AI Studio. The inference API key cannot verify this binding or distinguish Free, Prepay or Postpay. Google has an [OAuth/IAM billing read API](https://docs.cloud.google.com/billing/docs/reference/rest/v1/projects/getBillingInfo), which is outside the API-key-only integration. [Gemini billing](https://ai.google.dev/gemini-api/docs/billing). |
| Provider usage and local usage | An operator may transcribe dated daily requests from AI Studio. Local data comes from matching Usage History records since the current credential was bound. It is partial, excludes pre-binding history, and is not a submission ledger. Cloud billing attribution, reconciliation and verified remaining capacity are unknown in this release. |

Project bindings are made by **project number**, with credential identity
checked locally. Two keys declared in the same project see one set of limits
and one aggregate of eligible local records. The same credential cannot be
assigned to conflicting projects. A changed credential needs a new binding.
Independent projects have separate observations. Google may also apply
shared billing-account constraints across projects.

RPM is requests per minute, TPM is **input** tokens per minute, and RPD is
requests per day. TPD can be declared where applicable. Local minute counts
cover the preceding 60 seconds for display. They do not implement Google's
rate algorithm. RPD and daily usage use midnight in
`America/Los_Angeles`, including 23- and 25-hour calendar days. Budget
Manager's local USD ledger continues to use its own policy calendar,
independent of the provider window. An HTTP 429 from the metadata API triggers
Collector backoff and is not proof of exhausted inference quota.

## Administrative and routing boundaries

The Smart Router page shows Gemini catalog, project quota and economic facts
using the existing Collector scheduler, lease, backoff and credential-scoped
history. The Quotas and Budgets pages link to this evidence for local administrators when
a Gemini Developer API connection is configured. Scheduled and manual refresh are off by default. Use
`GEMINI_DISCOVERY_ENABLED=true` on an isolated runtime to allow refresh.
Discovery does not enable connections or refresh OAuth.

The Gemini simulation applies the local key's model and connection policies
before displaying economic facts. Its candidates are always unsupported for
protected execution. Published or declared zero prices cannot become a Budget
Manager quote, a reservation, verified quota or a grant to dispatch.
Conventional routing does not inherit protections from this page.

The Step 229 administrative collector alone cannot support a protected text JSON path.
The public catalog response
cannot establish the credential's project, tier, applicable tariff or
remaining capacity at the dispatch barrier. The requirements for a later
opt-in are independently attributable project evidence, reviewed tiered
pricing including reasoning, chargeable usage and error semantics, and an
explicit contract for retry-free submission and reconciliation. The separate
[Step 230 isolated pilot](GEMINI-VERIFIED-EXECUTION.md) adds provider-verified
identity and unlinked billing for a limited JSON profile. Streaming,
images, audio, hosted tools and grounding are outside this increment.

## Data handling and billing

Google documents Free Tier use with limited model and quota availability.
Under its unpaid terms, prompts and outputs may be used to improve products
and may be reviewed by humans. Paid Service terms describe different data use
for product improvement and limited logging for safety and legal purposes.
The EEA, Switzerland and UK have separate rules, including how the paid
data-use terms apply. Consult the current terms and regional restrictions
before submitting any personal or sensitive data. [Pricing](https://ai.google.dev/gemini-api/docs/pricing) ·
[Gemini API terms](https://ai.google.dev/gemini-api/terms)

Paid service can use Prepay or Postpay depending on the account. A listed
model never establishes the project's tier, its remaining quota or its final
charge. No billing setup or payment is part of the metadata pilot.

## Read-only homologation with a dedicated project

1. Use an isolated PipoRouter runtime with an empty SQLite database and a
   dedicated personal Gemini Developer API project. In AI Studio, verify the
   project and its current tier and record the project number. Leave billing
   unchanged. Install the key privately through the existing provider
   connection form.
2. Start the fixture runtime with `GEMINI_DISCOVERY_ENABLED=true`. In
   **Smart Router → Gemini resource evidence**, choose the direct Gemini
   connection. Declare the project number and select **Collect resource
   metadata**. Compare exact IDs, versions and limits with the Models API
   reference. Inspect the source, collection timestamp, and expiry before
   enabling a periodic refresh.
3. Optionally transcribe the project's nominal and actual displayed limits
   and reviewed prices via the local administrative Smart Router API.
   Use the same project number for all keys belonging to the project.
   Compare the displayed Pacific day, Local Usage History, and transcribed
   provider usage. Verified capacity should remain unknown.
4. Run the simulation with an eligible local key and an exact
   `gemini/<model-id>`. Inspect the model and connection permissions and
   confirm `dispatch: not_authorized`. Keep prompts synthetic. The import
   and simulation send no inference request.

The authenticated `POST /api/smart-router` API uses the existing session,
same-origin controls and `X-Smart-Router-Admin: 1`. Body examples below use
fictional IDs and dates. Read the current revision before changing a
declaration. Set `validUntil` to an appropriate future Unix time in
milliseconds, at most 30 days away. Use JSON null for unknown entries.

```json
{
  "action": "declare_gemini_project",
  "connectionId": "10000000-0000-4000-8000-000000000001",
  "declaration": {
    "expectedRevision": null,
    "tier": "unknown",
    "billingMode": "unknown",
    "validUntil": 1798070400000,
    "models": [{
      "model": "gemini-fixture",
      "freeTier": null,
      "nominalLimits": null,
      "projectLimits": null,
      "tariff": null,
      "earliestShutdown": null,
      "providerDaily": null
    }]
  }
}
```

Use `read_gemini_resources` with the connection ID and optional exact
`model` to inspect the current declaration, collection, and quota view.
Limits may contain `rpm`, `tpm`, `rpd` and `tpd`. A tariff may contain
`input`, `output`, `cachedInput` and `maxInputTokens`, where prices are
decimal strings in USD per million. A daily usage transcription contains
`day`, `rpd` and `observedAt` for the Pacific date shown by the provider.
A later live protected inference pilot requires separate authorization and
the dispatch contract above.
