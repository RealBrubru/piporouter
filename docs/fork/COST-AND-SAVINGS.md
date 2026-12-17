# Cost & Savings calculation

## 7.4a scope

The internal read service evaluates one closed UTC day for one configured OpenAI organization in USD. It opens a local SQLite read snapshot. It reads existing observations and registry events without using an inference route, network adapter, administrative credential, accounting opening or reservation. The caller of a future administrative API must apply organization-level authorization. No HTTP route or dashboard is introduced in this increment.

Pass `{ organizationId, dayStart, currency: "USD" }` to `createCostSavingsReadService(db).read`. `dayStart` is UTC midnight in Unix milliseconds. Historical evidence is read as currently known, including valid later revisions. The exclusive day end stays fixed. The service rejects an open day and supports no project or group summation, exchange rate or cross-provider total.

## Indicators

| Indicator | Basis |
| --- | --- |
| Reference Cost | Complete locally measured token quantities at an exact OpenAI standard catalog entry or reviewed snapshot. The response identifies the current reference applied to historical usage and the tariff revision. Wildcard, cross-provider, free-namespace, promotional and mutable override prices are outside this reference. Context-dependent rate tiers are outside the bundled estimate. |
| Estimated Cost | Complete estimated token quantities at a compatible tariff. The pure calculator prefers an applicable historical tariff when supplied and otherwise can use the declared reference. Pricing estimated use leaves it separate from measured use. |
| Calculated Cost | Complete measured usage at a compatible historical tariff with an explicit revision, scope and effective interval. Current reference pricing cannot fill this field. The read service has no demonstrated effective historical tariff source for real direct attempts. |
| Reported Charges | Exact subtotal of representable USD amounts in the selected provider Costs revision. Explicit zero remains zero. Missing amounts, empty and omitted buckets and unsupported currency remain distinguishable. |
| Subscription Costs | Unknown in the read service. The calculator can accept explicit fixed-cost evidence for the same scope and day with proof that these costs are separate from the Costs lines. |
| Total Accounted Cost | Attributed API charges plus separately established fixed costs. The total can be known without a reference tariff. Local calculated or estimated costs and commitments are never added to provider charges. |
| Estimated Savings | Reference minus Total Accounted Cost when the cohorts and coverage match. API-charge difference is separately labeled and can be known while net savings remains unknown. Signed differences preserve losses. Percentage uses an exact rational and is undefined for a zero reference. |
| Coverage | Local population, priced records, provider collection status, temporal coverage, provider completeness and attribution remain separate. Known subtotals can coexist with partial or unknown coverage. |

Money is serialized as signed integer strings in nano-USD. The shared Budget Manager rater rounds the cost of a rated attempt upward to a nano-USD before aggregation. Cache reads and writes are taken from input and reasoning from output. An unknown subcategory is assigned zero only when the parent proves it is zero or its rate makes that split financially immaterial. Signed Costs adjustments remain signed. A decimal or scientific notation value is summed only if it can be represented exactly at nano-USD precision.

## Sources and comparison

The service uses the Attempt Registry reconstruction from Reconciliation for the direct OpenAI journal, with both occurrence and persisted-knowledge cutoffs. A complete measured event with a confirmed or configured binding and an attributable window can contribute to the local reference subtotal. Configured bindings alone cannot support comparison. Partial known and estimated tokens and unknown or unattributed attempts are tracked separately. Scope changes and midnight crossings remain uncertain. The service deliberately excludes Budget and strict simulation epochs. It also excludes Guard native epochs because the stored instrumentation version alone cannot distinguish a loopback run from a real send. No commitments enter the calculation.

Legacy Analytics may duplicate a Registry attempt. Existing explicit links are counted for diagnostics. This increment excludes legacy rows from monetary and token subtotals. Administrative Usage is displayed independently with incentivized tokens when reported. The full organization aggregate may include activity outside the gateway. Incentivized classification does not establish zero charge or absence of other costs.

The Quota Collector repository selects the stored revision of the canonical daily Usage and Costs scopes. The reader selects a single exact UTC bucket and excludes omitted or future observations. A later collection with no data can leave an earlier reported subtotal visible with stale or partial status. A closed day and full temporal coverage do not certify completeness. The provider watermark must cover the full day, be consistent with collection time, and the latest applicable refresh must support using it. The current OpenAI adapter returns a null watermark. Its Costs parser also receives the numeric amount after JSON decoding into JavaScript `Number` and then converts that value to text. The service can preserve exactly the decimal text that was stored, including scientific notation. Digits lost during decoding cannot be recovered. Finer-than-nano amounts yield a coverage reason and are never rounded to zero.

The pure calculator accepts explicit trusted comparison evidence for a specific organization, USD day, Costs observation ID, and exact local attempt IDs and versions. It requires a complete measured population with confirmed bindings, complete charge coverage, proof that the selected charges are API-only and proof excluding external usage from that cohort. Equal totals and nearby timestamps supply no linkage. A replaced Costs observation or revised attempt invalidates the match. Fixed costs require separate attribution evidence for net savings. The production read adapter currently has no source for these attestations. It leaves net savings and API-charge difference unknown even when Reference Cost and Reported Charges both have values.

## Administrative interface proposal

Start with a server-authorized organization and closed UTC day selector. Show cards for measured use, Reference Cost and Reported Charges. Give every amount a basis and coverage and allow positive subcent values and explicit zero to remain visible. Keep Estimated Cost, Calculated Cost and Subscription Costs in details until they have data. Explain unknown Total Accounted Cost and Estimated Savings. Show collection time, provider completeness, price revisions and exclusions in a small expandable diagnostic section.

Backlog items include reading administrative JSON decimals losslessly, establishing observed tariff revisions for actual requests, wiring defensible charge attribution, distinguishing live Guard transport evidence, and explicit subscription cost attribution. Keep the Open Source Developer Preview sequence in the roadmap.

## 7.4b administrative dashboard

Open **Cost & Savings** below Smart Router. The initial selection is the previous UTC day. The read-only endpoint `GET /api/cost-savings` lists authorized local OpenAI organization IDs and the latest closed day. Pass `organizationId` and `day=YYYY-MM-DD` for the detail view. The endpoint uses an authenticated dashboard session and the Quota organization access rules. Delegated users see only organizations that grant them access. An unauthorized organization is indistinguishable from an absent one. The endpoint opens initialized storage and disables response caching.

The dashboard highlights the reference and keeps the independent provider Usage counters separate from the local registry. An incentivized share is a fraction of classified tokens in the same reported Usage subtotal. The bar conveys coverage of this classification within the observed population. It conveys no monetary result. Reference price coverage applies only to the measured records considered for pricing. It remains separate from coverage of the full local usage population.

The details show exact amounts, source coverage and pricing revisions. Diagnostics are grouped by their original indicator. Missing estimated usage can coexist with measured usage. The reference card identifies the current rates as a PipoRouter catalog reference applied to historical measured usage. These rates are not verified against official prices in real time. The incentivized usage bar represents token classification. Positive and negative subcent values retain their sign and magnitude. Zero-valued provider lines are distinguished from offsets that net to zero. A displayed partial subtotal can change when a later administrative revision is recorded. The current dashboard cannot obtain net savings, historical applicable prices, or subscription costs from this service. The backlog for distinguishing real and loopback Quota Guard Native, lossless Costs decoding and historical tariffs remains open.

### Fixed-day preview

The offline fixture loader accepts only a disposable synthetic preview clone. The Chromium fixture checks both themes and languages and uses days that stay closed. It does not inject attribution or fixed costs.

| Local organization | UTC day | Expected result |
| --- | --- | --- |
| `preview-costs` | `2026-11-26` | Reference USD 0.00255, revised reported USD 0.0000042, savings unknown. Provider Usage totals 36,000 tokens, including 12,000 classified as incentivized, independently of 12,000 locally measured tokens. |
| `preview-costs` | `2026-11-27` | Explicitly reported USD 0. |
| `preview-costs` | `2026-11-28` | Known measured usage with an unknown reference tariff and missing reported charges. |
| `preview-costs` | `2026-11-29` | Reported adjustment of −USD 0.000003 and a partial observed window. |
| `preview-empty` | Any closed day | No usage or charge data. |

Use the current UTC date to test the API's open-day rejection. The date field in the dashboard is bounded by the prior UTC day. No fixture refresh is needed for the historical days.

### Completion in the development environment

The owner approved the administrative, read-only v1. The consolidated ARM64 checkpoint `31b665d` was validated with the existing development volume under ingress isolation. A stopped-volume backup passed checksum and isolated restoration checks. SQLite stayed on schema 006, passed integrity and foreign-key checks, and retained identical contents across all 30 verified tables after the authenticated Cost & Savings reads and browser navigation. The previous image and stopped container remain the rollback checkpoint. Use ingress isolation for any rollback.

The supported scope remains one configured OpenAI organization at a time, USD and closed UTC days. Reference values use the internal catalog and cover only qualifying measured usage. A closed day does not establish provider completeness. Reported charges and local measured usage remain independent subtotals. Net savings, fixed subscription costs and historical tariffs remain unknown when the required evidence is absent.

## Reviewed OpenAI model and tariff

The OpenAI registry records the exact alias and snapshot for GPT-5.4 Nano. The [OpenAI model reference](https://developers.openai.com/api/docs/models/gpt-5.4-nano) and [Standard pricing table](https://developers.openai.com/api/docs/pricing?latest-pricing=standard&latest-pricing-expanded=true) were checked on 2026-12-17. Revision `openai-gpt-5.4-nano-standard-2026-12-17` specifies USD 0.20 per million uncached input tokens, USD 0.02 for cached input, and USD 1.25 for output, including reasoning tokens already counted in output. For 12 uncached input and 4 output tokens the exact reference is 7,400 nano-USD. This schedule does not model nonstandard tiers, regional surcharges or tool charges. Other exact bundled entries retain their legacy reference prices and hash revisions.

New direct OpenAI Analytics rows use exact nano-USD arithmetic before conversion to the existing SQLite REAL estimate. They retain the pricing basis, exact amount, tariff revision, and whether pricing used a provider-returned or recorded model. An exact local override can affect Analytics estimates. Cost & Savings always uses the bundled reference for this indicator. Historical Analytics rows and aggregates remain unchanged. The Attempt Registry retains requested, sent and returned identifiers. Analytics records the returned identifier on JSON and SSE-to-JSON when available. Streaming Analytics without a returned identifier can only use the exact recorded model's price. An unrecognized returned model or conflicting priced identities leave the quote unknown.

The quota reconciliation dashboard recognizes the reviewed snapshot under an explicitly configured canonical group unless a different group explicitly claims that identity. The mapping leaves provider usage dimensions and the incentive label unchanged. Group views expose a flag when local usage could not be classified rather than publishing the same unattributed quantities or attempt counts in multiple groups. Operational quota admission, key eligibility, Budget Manager tariffs and Smart Router quotes still use their own explicit contracts.
