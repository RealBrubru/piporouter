# Smart Router Execution v1

## Runtime contract

The original isolated pilot uses the existing Quota Guard listener and one owner, API key, protected OpenAI direct connection and exact model. The separately enabled multi-connection mode shares the listener, owner and model across its independently admitted connections. Its only route is `POST /v1/chat/completions`. It accepts JSON text with one choice, no streaming and an explicit completion cap. Start it explicitly with `serve … --smart-router`. The gateway, administrative simulation, conventional routing and provider fallbacks use their existing paths.

The server resolves the presented local key, reads a planning snapshot and runs the existing planner. The pilot uses Quota First and can only select its configured native Quota Guard connection. The pilot flag allows consideration of estimated quota after both Guard risk acceptances are independently verified by admission. Internally Priority Order can evaluate the same path. Lowest Estimated Cost gives no selection without comparable eligible quotes. A reference tariff alone is not an applicable request estimate.

The controller accepts only the selected admission epoch. Before reservation and again at the persistent barrier, the server checks the current local key restriction, the exact final body, availability, cooldown, and connection. The native pipeline verifies the credential and policy, the admission receipt, the UTC window and the atomic Guard reservation. The planner output remains `dispatch: not_authorized` and Resource Economics remains diagnostic. No monetary Budget Manager or Quota Only execution is enabled here.

The existing ledger and Attempt Registry record the same reservation and barrier used for dispatch. A proven pre-send failure releases the reservation. Timeout, incomplete usage, an unreviewed returned model or a provider error after possible send retains the commitment for reconciliation. The native Guard records the returned model and accepts a different identifier for complete usage only when the OpenAI catalog explicitly maps that identifier to the requested canonical model. This identity check establishes neither incentive eligibility nor billing. The listener pauses after the first possible submission. The single-connection pilot has no retries, redirects, replays or fallback. The multi-connection mode has the pre-send fallback contract below.

## Availability and first real pilot

The active conventional OpenAI - BHMO connection is unsuitable as configured. Its administrative binding is declared and it is outside personally isolated Guard admission. Provision a dedicated service-account credential using the existing verified issuance procedure. Keep the original issuance response and the pilot's local key private. Do not export or repurpose the active gateway database. Use the isolated [Quota Guard procedure](QUOTA-GUARD-REAL-PILOT.md), including dedicated egress to the official OpenAI endpoint with verified TLS, a small local cap, an explicit output cap and both recorded risk acceptances.

From a reviewed checkout, inside the isolated runtime, initialize a new, nonexistent private data directory. Use the same private JSON input contract as the native Guard pilot. The flag initializes a stable connection ID compatible with the planner and leaves the service stopped.

```sh
umask 077
node scripts/quota-guard-pilot.mjs init "$pilot_dir" --smart-router < "$private_input"
```

Admission is staged before the next UTC boundary. A new isolated connection has unknown availability until a trusted recent observation exists. Strict mode, the default, keeps the five-minute requirement at planning and at the barrier. A successful response from a previous native HTTPS Guard run is usable only for the still-verified credential version and exact sent model. Loopback runs and older protected journal records without live provenance cannot supply this signal.

For a future isolated pilot the operator can opt in to Cold Start only for genuine absence of observations. The administrator uses the local CLI to change the same preferences contract on that pilot's own SQLite database:

```sh
node scripts/quota-guard-pilot.mjs availability "$pilot_dir" cold-start
node scripts/quota-guard-pilot.mjs availability "$pilot_dir" strict
```

A separate provisioned option of the [OpenAI daily use](OPENAI-DAILY-USE.md) profile, `resumeAfterIdle`, allows one submission after a successful observation expired, on a single connection with nothing unresolved. The evidence stays stale. Cold Start itself is unchanged.

Use `strict` to revoke the opt-in. The gateway Dashboard edits its own administrative preferences, separate from an isolated pilot database. The execution path compares the persisted preference revision and recomputes availability before reserve and again inside the persistent dispatch barrier transaction. When the revision changes or evidence becomes unavailable before the barrier, the runtime refuses dispatch and releases only a reservation proven not sent. Cold Start does not issue a coverage receipt, renew a window, clear cooldowns or change financial authorization. An observation that has expired, conflicts, cannot be read, or is incompatible never qualifies. The first actual submission is the authorized inference itself, with no probe or automatic warm-up.

In strict mode, if the same isolated connection has no usable evidence, obtain separate owner authorization for a native Guard baseline. Start plain `serve` on the same newly initialized directory in advance of its staging boundary. Schedule the single authorized baseline in the final minutes before a subsequent UTC boundary, with enough time to confirm complete measured usage, stop the listener, and stage the next owner before midnight. Do not stage with unsettled commitments. For the first Smart Router execution, use a fresh following window and the explicitly enabled listener:

```sh
node scripts/quota-guard-pilot.mjs serve "$pilot_dir" "$pilot_port" --smart-router
```

After the logged window opens, send at most one separately authorized request through the isolated loopback listener. Use the private local key via stdin, never via a command argument. Prepare `$request_file` in a private directory with an exact `openai/<model>` identifier, short nonsensitive text, `n: 1`, `stream: false` and the explicit cap within policy.

```bash
(
  set +x
  umask 077
  read -rsp 'Isolated local API key: ' local_key
  printf '\n'
  printf 'Authorization: Bearer %s\n' "$local_key" |
    curl --silent --show-error --noproxy '*' --max-time 40 --header @- \
      --header 'Content-Type: application/json' --data-binary "@$request_file" \
      --output "$private_response" --write-out '%{http_code}\n' \
      "http://127.0.0.1:$pilot_port/v1/chat/completions"
)
```

A stale observation, expired credential, changed policy, unverified identity, uncertain baseline or exhausted capacity blocks the pilot. Do not retry after a possible send. Stop the listener and its dedicated relay, retain the private response and inspect the registry, reservation, measured usage and state. Validate one barrier and one transport submission before drawing any accounting conclusions. Collector snapshots can be compared separately and are not proof of individual billing.

## Multi-connection execution and controlled fallback

This separate mode accepts two to eight active direct OpenAI API-key connections for the same canonical model. Use one newly provisioned isolated directory and one local key restricted to the authorized connection IDs and model. Each provider credential must have verified issuance, an active temporal binding and a current local-only Quota Guard policy with both accepted risks. Each connection must have its own OpenAI organization and financial scope. A shared organization, including separate projects or nominal groups in that organization, is refused before issuing receipts. This version provides no shared coverage or balance pooling.

The single local owner stages one barrier-certified epoch for the fleet at the next UTC boundary. Every organization receives its own sealed receipt and keeps its existing organization-scoped ledger. The receipt binds fleet membership and the selected organization's own inventory revision. Activating an unmanaged connection or changing the covered organization map invalidates the fleet inventory. Credential, policy and commitment checks still apply independently to each candidate. The original single-connection mode retains its one-shot inlet.

The initial routing strategy and priority order are administrator-set. Priority Order applies the list directly. Quota First uses the existing quota scoring, so local-only Guard candidates tie on quota rank and use the configured priority order. Lowest Estimated Cost refuses to order a fleet without eligible comparable estimates. Catalog reference tariffs do not enter the comparison. The router considers only connections allowed by the presented key and admitted for the final body. Cold Start, cooldowns, and current financial consent apply to every selection.

A client request has one registry request ID. A fallback attempt has a new attempt ID linked to its predecessor under that request. The router rebuilds the snapshot and applies the current strategy to remaining candidates only after it reads persisted proof of no send. The previous attempt must have a certified `not_sent` outcome and either a released commitment or a denial that held no reservation. A failed read, an unrecorded preflight refusal, a failed release, loss of required coverage, or a changed admission epoch ends the sequence. Cancellation also ends the sequence. Every alternate still requires its own atomic reserve and dispatch barrier. The barrier rechecks that no attempt under the same request ID has reached possible send.

No candidate is reused within the same request. Once any attempt reaches possible send, the sequence ends even if transport subsequently fails before a provider response. Timeouts, redirects, provider errors and incomplete usage never trigger fallback. Independently presented client requests are distinct and contend through the existing atomic reservations.

### Isolated CLI configuration

Use a new private input file with the existing top-level model, local API key and estimator fields. Add an optional `strategy` (`quota_first` by default) and a `connections` array in priority order. Each connection uses the existing `openAiOrganizationId`, `projectId`, original private `issuance`, `nominalTokens`, `localCap`, `safetyMargin`, `acceptResidualRisk`, and `acceptUnknownExternalUse` fields. The initializer creates the restricted key, independent policies and revisioned routing preferences. Source JSON and secrets remain outside Git.

```sh
umask 077
node scripts/quota-guard-pilot.mjs init "$pilot_dir" --smart-router-multi < "$private_input"
# Optional for truly unobserved connections, after an explicit administrative decision.
node scripts/quota-guard-pilot.mjs availability "$pilot_dir" cold-start
node scripts/quota-guard-pilot.mjs serve "$pilot_dir" "$pilot_port" --smart-router-multi
```

Stage before the next UTC window, using verified isolated infrastructure. The CLI rejects mismatched single and multi pilot modes. Its local listener is the only inlet. There is no schema migration, provider discovery, automatic retry or real Budget Manager dispatch.

## Offline verification

The execution suite uses disposable SQLite and the actual native single-use transport against an HTTP server on loopback. It checks the destination credential and final body seen by that server. Scenarios include multiple connection rows, excluded alternatives, the two usable strategies, no comparable price, key restrictions, availability, policy and identity changes after reserve, expiry, UTC rollover, exhaustion, concurrency, pre-send failure, provider error and incomplete or uncertain use.

The fleet fixtures distinguish the two upstream credentials and check the number of actual HTTP requests, per-scope reservations, the predecessor and request identities, post-barrier failures, inability to release a reservation, and refusal of shared organizations.
