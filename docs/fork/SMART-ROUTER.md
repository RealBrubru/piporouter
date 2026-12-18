# Smart Router

## 7.3a decision planner

[planSmartRoute](../../src/lib/routing/smartRouter.js) accepts a trusted server-side snapshot and proposes an order for direct OpenAI candidates for one canonical model. It performs no I/O or state changes. Every result has `dispatch: "not_authorized"`. Existing selectors, cooldown handling, round-robin, combos and System One keep their current behavior.

### Snapshot contract

| Field | Contract |
| --- | --- |
| `strategy` | `priority_order`, `quota_first` or `lowest_estimated_cost`. |
| `evaluatedAt` | Explicit evaluation time in Unix milliseconds. Observations must satisfy `observedAt <= evaluatedAt < validUntil`. |
| `request` | Canonical `openai/…` model, effective connection and model allowlists in `access`, and `policy` containing `allowedModes`, `allowMonetarySpend`, `zeroAdditionalChargesRequired` and optional `allowColdStart`. A trusted `comparisonKey` binds quotes and protected capacity assessments to the evaluated request. Access and policy must come from the trusted caller. An empty allowlist permits no matching candidates. |
| `priorityOrder` | Optional ordered UUID list. Unlisted candidates follow listed candidates when the strategy score ties. A final ascending UUID comparison breaks remaining ties. |
| `candidates` | One row per stable connection UUID at the requested model. Each row carries provider, path, mode, active state, availability with validity interval, explicit cooldown end or `null`, and operational path status. Duplicate connection IDs invalidate the snapshot. |
| `candidate.financial` | A normalized assessment tied to connection, canonical model, protection mode and the same `comparisonKey`, with status, validity interval, evidence quality, source and applicable consent status. A protected candidate requires current evidence of capacity for the request. |
| `candidate.cost` | Optional quote tied to connection, canonical model and validity interval. The lowest-cost strategy compares current USD estimates for the same trusted `request.comparisonKey`. Amounts are canonical nonnegative integer strings in nano-USD with at most 30 digits. |

The caller supplies normalized facts for the same request and effective revisions. The planner checks identity and validity of those facts. Raw Dashboard balances, configuration records, audit data or inference-client fields are insufficient inputs. A future adapter must resolve effective key and connection access, match the policy, credential, pricing revision, financial scope and applicable window, and validate risk acceptance and evidence quality before returning the snapshot. Availability alone supplies no financial evidence.

### Eligibility and ordering

All strategies require a connection authorized for the canonical model, active, with no active or unknown cooldown. The default requires current positive availability evidence. The [Cold Start policy](#cold-start-and-availability) can admit genuine absence through the availability gate. The policy must explicitly allow the mode. Observation, Quota Guard and Budget Manager require explicit permission to incur costs. Quota Guard and Budget Manager additionally require current estimated capacity and valid applicable risk acceptance. Strict zero-additional-charge policies can consider only Quota Only with verified capacity and a defensible bound. A failed financial gate excludes the candidate from every strategy.

| Strategy | Ordering of eligible candidates |
| --- | --- |
| Priority Order | Administrator order, then ascending connection UUID. |
| Quota First | Verified quota capacity, then applicable reconciled Quota Guard capacity, then remaining candidates. A local-only Guard cap or monetary budget supplies no provider quota. |
| Lowest Estimated Cost | Current comparable estimated amount, ascending. Unknown, incompatible or stale quotes are excluded from this ordering. An explicit zero is a valid estimate. |

Quota First and Lowest Estimated Cost use Priority Order to break score ties. An estimate, a tariff-based theoretical cost, a cost calculated from measured use and a provider-reported charge are distinct bases. Only `estimated` participates in Lowest Estimated Cost. The planner derives no cost from a subscription, a quota or an acceptance of risk.

### Result and diagnostic codes

`order` contains the proposed connection IDs. `considered` lists all candidates in UUID order with `eligible`, `included`, the evidence states, reason codes and operational limitations. A candidate can pass eligibility and still lack a comparable quote. Operational path values `simulated_only`, `unsupported` and `ready_for_revalidation` describe the trusted caller's current support, independently of planning eligibility. The result contains no credentials, fingerprints, prompts, arbitrary text from the input or dispatch artifacts.

| Area | Codes |
| --- | --- |
| Result | `planned`, `invalid_input` (`invalid_planning_snapshot`), `no_eligible_candidate`, `no_comparable_estimates` |
| Access and operation | `unsupported_candidate`, `connection_not_authorized`, `model_not_authorized`, `connection_inactive`, `connection_unavailable`, `availability_unknown`, `availability_stale`, `availability_read_failed`, `availability_evidence_incompatible`, `availability_evidence_conflict`, `availability_cold_start`, `cooldown_unknown`, `connection_in_cooldown` |
| Financial policy and evidence | `protection_mode_not_allowed`, `zero_additional_charges_required`, `monetary_spend_not_allowed`, `financial_evidence_unavailable`, `financial_evidence_stale`, `financial_evidence_insufficient`, `risk_acceptance_required`, `quota_unavailable`, `budget_exhausted`, `financial_capacity_unknown` |
| Ranking | `eligible_for_planning`, `applicable_quota_capacity`, `estimated_cost_unknown`, `estimated_cost_incompatible`, `estimated_cost_stale` |
| Dispatch limitations | `real_dispatch_unavailable`, `dispatch_revalidation_required` |

With explicitly allowed modes and spend, Quota First orders verified quota ahead of reconciled Guard capacity even when the administrator lists Guard first. If a strict policy's only Quota Only candidate is exhausted, the result is `no_eligible_candidate` even when Budget Manager has capacity. With Lowest Estimated Cost, two comparable estimates of 5 and 7 nano-USD appear in that order. An otherwise eligible candidate with an unknown estimate remains visible with `estimated_cost_unknown` and is omitted from `order`.

## 7.3b read-only snapshot adapter

[createSmartRouterSnapshotAdapter](../../src/lib/routing/smartRouterSnapshot.js) accepts an initialized local SQLite adapter and an internal request. The caller passes the routing settings separately from the inference body. The result is `{ status, reason, diagnostics, snapshot }`. The caller can pass `snapshot` to `planSmartRoute` when it is available. Both are internal functions, with no HTTP route or production selector integration.

- Use a local Bearer API key and a canonical OpenAI model on the direct Chat Completions route. The accepted body is textual JSON with an explicit output limit, one completion and no streaming. The adapter rejects alias or combo shadowing and alternate authentication. It resolves the key and filters connection IDs and the direct model in one SQLite read snapshot. Protected candidates require the restricted local key used by the existing protected pilots.
- Read model and account cooldowns without advancing round-robin. An active connection or an editable health label cannot establish availability. Positive availability requires an HTTP success recorded by the direct Attempt Registry path for the exact connection and sent model, after the latest connection update and within five minutes. Expired responses remain visible with their last direct response timestamp in UTC. Missing evidence and observed unavailability have distinct states. Simulated responses supply no availability. This is a recent local signal. It supplies no guarantee that the provider will accept another request.
- Use the protected pilot's final-body transformation and bind all generated facts to a single evaluation key for that body. The key contains no body content or digest. The snapshot and diagnostics omit provider credentials, administrative identifiers, fingerprints, prompts, policy and tariff documents, and admission IDs.
- Read-only repository operations reuse the existing budget and quota evaluators and ledgers. The adapter does not create attempts, coverage, openings, reservations, permits or outgoing calls. Budget proof material and an optional Guard controller are internal dependencies.

| Mode | Input to the planner |
| --- | --- |
| Observation | A compatible direct path can be marked ready for revalidation. Financial evidence and prices remain unknown where no applicable revision-bound source exists. |
| Quota Only | An aggregate bound supplies no verified bound for the final request. The current adapter leaves strict capacity unknown and reports `strict_submission_bound_unavailable`. |
| Quota Guard | Confirm the issuance and model group, then use the current estimator and the existing quota evaluation. The same in-process controller must still hold an admission for the selected connection, model and UTC window. Persisted coverage and ledger checks still apply. The adapter preserves the distinction between a local cap and reconciled quota and marks unreported external consumption as unknown. The current isolated controller only admits local-only Guard, so reconciled Guard has no positive planning evidence here. The conventional gateway has no protected Guard dispatch path. |
| Budget Manager | Verify the assigned connection, current credential, model, consent, policy and tariff revisions. The exact existing pricing and budget evaluation consider the request cost, daily and monthly exposure and commitments. An absent adaptive day opening remains unknown. The path is simulated only. |

Quotes use current connection-bound USD standard or discounted budget tariffs, priced as estimates in nano-USD. The shared estimator uses the final serialized JSON and an explicit output limit. When eligible priced candidates use different input padding, the quotes are marked incomparable. A tariff revision replaced since acceptance, a future tariff revision, a missing rate, or an unbound price cannot supply a comparable quote. The tariff is a local configuration. It provides no guarantee of upstream pricing or actual charges.

The adapter returns safe machine-readable diagnostics alongside the planner snapshot, including issues such as `guard_coverage_unavailable`, `budget_manager_tariff_changed` and `missing_day_opening`. A failed protected assessment retains its mode and remains subject to the planner's financial gates.

## 7.3c administrative simulation

Open Smart Router below Budgets. The page saves the strategy, explicit connection priorities, allowed modes and two separate financial controls. The default is Priority Order with only Quota Only included and monetary consideration disabled. The zero-additional-charge requirement excludes conventional routing and both estimated modes. Priorities order eligible candidates while the selected key controls access. The screen explains which financial preference takes precedence. Choosing an allowed mode leaves the original key permissions, financial policies and recorded risk acceptance in effect.

The [administrative endpoint](../../src/app/api/smart-router/route.js) uses the local Dashboard session. GET returns preferences and sanitized names and IDs for up to 100 local keys and connections. Both POST actions require same-origin JSON with the administrative request header. A save writes only the dedicated `smartRouter/preferences` row in `kv`, using an expected revision to reject changes based on stale data. No schema migration is required.

Simulation resolves the selected key on the server, uses the saved preferences and accepts one canonical OpenAI model, up to 2,048 bytes of sample text and an output limit from 1 to 256. The text stays in memory for the evaluation. The API returns the allowlisted plan and diagnostic codes with `dispatch: "not_authorized"`. The UI shows the order, candidate evidence and limitations, and comparable USD estimates with exact nano-USD precision. Simulation opens no accounting day and does not change usage, availability, cooldowns, reservations or attempts.

The dashboard uses the local database. Missing fresh health evidence remains unknown. An unavailable direct path and a simulated budget stay distinct. The isolated Guard controller is not attached to the dashboard. A separate dispatch increment would still need live revalidation and reservation before the existing transport barrier.

### Synthetic preview walkthrough

Run `tests/fixtures/smart-router-preview.sh` on the Docker host immediately before a positive scenario. The script requires an isolated preview and a synthetic database marker. It refreshes local test observations only. The normal five-minute cutoff remains active. The fixture set preserves an expired response, an observed failure and a connection with no response to demonstrate all three states.

Use the local key named **Smart Router demo**, the model `openai/fixture-smart-model` and a short sample with 16 output tokens. Enable Budget Manager and Observation and permit possible charges. Keep the zero-additional-charge requirement off for the positive scenarios.

| Scenario | Expected order or result |
| --- | --- |
| Priority Order, with Atlas ahead of Harbor | Atlas, Harbor, Park. Reverse the two priorities to get Harbor, Atlas, Park. |
| Quota First, with Atlas ahead of Harbor | Atlas, Harbor, Park. The dashboard has no verified strict quota or admitted Guard candidate. The [pure planner test](../../tests/integration/smart-router.node.mjs) separately verifies verified quota before reconciled capacity and remaining candidates. |
| Lowest Estimated Cost | Harbor, Atlas. Mesa has incompatible padding and is in cooldown. Its quote does not affect the comparison. |
| Lowest Estimated Cost with Observation example | No comparable cost estimates. |
| No connections example or zero additional charges enabled with monetary consideration | No eligible connections. |

The [Chromium walkthrough](../../tests/fixtures/smart-router-browser.mjs) refreshes fixtures before each simulation. It compares read-only SQLite fingerprints after each simulation and preference save, excluding only the preferences row. The fixture tool lives in the test suite and is never called by the application.

## Cold Start and availability

The administrative **Allow Cold Start for connections without observations** preference defaults to off, including for existing preference records. It uses the same authenticated, revision-checked preferences row. A client request cannot turn it on.

| Local evidence | Effect of Cold Start |
| --- | --- |
| A trusted successful response for the current credential, connection and model within five minutes | Already passes the availability gate. |
| No prior dispatch evidence, recorded usage, or connection activity indicating earlier use or a test | An explicit opt-in can pass the availability gate. Availability remains unknown and the result shows Cold Start separately. |
| An observed failure or a connection marked unavailable | Excluded. |
| Expired evidence | Excluded. |
| Conflicting outcomes at the same observation time, incompatible history, or a read failure | Excluded, with distinct reason codes. |

History for another model, a superseded credential, a simulated path, or a dispatch without a usable acknowledgment does not establish availability and does not count as empty history. Connection metadata and legacy usage can establish prior activity without establishing health. A stale observation is never a Cold Start candidate. Connection and model permissions, cooldowns, and each financial gate are evaluated independently. The opt-in creates no remote test, inference, attempt or reservation in the administrative simulation.

## Isolated execution

The [Smart Router Execution v1 pilot](SMART-ROUTER-EXECUTION.md) uses the planner before native Quota Guard admission. The administrative simulation and its `dispatch: not_authorized` contract remain separate.

The [multi-connection mode](SMART-ROUTER-EXECUTION.md#multi-connection-execution-and-controlled-fallback) plans across independently admitted organizations under one owner. It replans only after persisted evidence that the preceding attempt never reached possible send.
