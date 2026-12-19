# Unified Resource Routing v1

An explicitly started isolated listener can serve one restricted local key and one canonical OpenAI model across a mixed inventory. The listener uses direct Chat Completions JSON and the existing native single-send paths. The conventional gateway never starts the listener.

## Selection and safeguards

- Quota Guard is the first tier. The configured strategy orders admitted candidates within each tier. Budget Manager becomes eligible for selection only when no remaining Guard candidate is eligible and the isolated startup configuration explicitly enables the transition. A Guard candidate with an unavailable or incompatible price estimate blocks that transition under Lowest Estimated Cost. It can still qualify under Priority Order or Quota First.
- Budget requires Smart Router spending permission and its separate, current live consent. Simulation consent and catalog prices confer no authority. Strict zero-additional-charge requirements exclude both tiers. Quota Guard has residual charge exposure.
- Eligibility, availability, Cold Start and each modality's own identity, tariff, capacity and policy checks still apply. The owner must stage the next UTC window before accepting requests. Budget also checks its own policy calendar at reserve and at dispatch.
- The owner claims one exclusive database lock. Guard and Budget keep distinct certified coverage epochs and ledgers. The inventory requires locally verified issuance evidence for Budget credentials as well as Guard credentials, with distinct OpenAI organization identities across the fleet. Shared or unverified organizations are refused, and the inventory is rechecked inside each dispatch barrier.
- A Guard attempt can advance to another admitted Guard or, when enabled, to Budget only if its certified no-send event and settled token decision prove there is no exposure. The alternative is planned and reserved again. Both attempts share a request ID and the fallback links to its predecessor. An HTTP error, timeout or incomplete usage after the persistent barrier cannot trigger an alternate submission. Selecting Budget ends the sequence even when it fails before sending.

No new schema or ledger is needed. Cross-mode price ranking is unavailable because Guard does not supply an approved operational monetary quote. Lowest Estimated Cost still applies within the Budget tier when the approved tariffs and estimators are comparable for the exact request. Shared organizations, reverse fallback and automatic recovery of unknown exposure remain out of scope.

## Isolated setup

Use a fresh private directory, a verified checkout, and a restricted runtime with no published ports or general egress. Live inference and an OpenAI-only relay require separate authorization. The same owner and runtime should remain active from staging until the end of the intended test.

Extend the existing Guard multi-connection private input with the following fields. Pass the file via stdin and keep it private.

- `connections` contains one or more Guard entries in the existing format, including each verified issuance response and the two Guard risk acceptances.
- `budget.policy` and `budget.tariff` use the [Budget Execution contract](BUDGET-MANAGER-EXECUTION.md). The initializer assigns the tariff to the policy scope and configured model. For a small isolated pilot, use a personally authorized budget such as USD 0.01 monthly and USD 0.001 daily.
- Each entry in `budget.connections` provides `openAiOrganizationId`, `projectId`, the locally verified service-account `issuance` response, the Budget estimator `profile`, `acceptLiveSpend: true` and `acceptanceVersion: "estimated-spend-live-v1"`. Use an organization different from every other fleet member. Total fleet size is limited to eight.
- `budget.allowTransition` defaults to false. Use true only after explicitly authorizing the separate monetary tier. `allowColdStart` also defaults to false and only applies to genuinely unobserved connections.

```sh
umask 077
node scripts/quota-guard-pilot.mjs init "$pilot_dir" --unified < "$private_input"
node scripts/quota-guard-pilot.mjs serve "$pilot_dir" "$pilot_port" --unified
```

The listener binds only to IPv4 loopback and reports its next UTC window. After any separately authorized run, close ingress and the dedicated relay, then inspect certified attempts, authorization and the separate ledgers. Preserve indeterminate exposure for investigation.
