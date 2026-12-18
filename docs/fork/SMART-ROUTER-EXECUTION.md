# Smart Router Execution v1

## Runtime contract

The isolated pilot uses the existing Quota Guard listener and one owner, API key, protected OpenAI direct connection and exact model. Its only route is `POST /v1/chat/completions`. It accepts JSON text with one choice, no streaming and an explicit completion cap. Start it explicitly with `serve … --smart-router`. The gateway, administrative simulation, conventional routing and provider fallbacks use their existing paths.

The server resolves the presented local key, reads a planning snapshot and runs the existing planner. The pilot uses Quota First and can only select its configured native Quota Guard connection. The pilot flag allows consideration of estimated quota after both Guard risk acceptances are independently verified by admission. Internally Priority Order can evaluate the same path. Lowest Estimated Cost gives no selection without comparable eligible quotes. A reference tariff alone is not an applicable request estimate.

The controller accepts only the selected admission epoch. Before reservation and again at the persistent barrier, the server checks the current local key restriction, the exact final body, availability, cooldown, and connection. The native pipeline verifies the credential and policy, the admission receipt, the UTC window and the atomic Guard reservation. The planner output remains `dispatch: not_authorized` and Resource Economics remains diagnostic. No monetary Budget Manager or Quota Only execution is enabled here.

The existing ledger and Attempt Registry record the same reservation and barrier used for dispatch. A proven pre-send failure releases the reservation. Timeout, incomplete usage, an unreviewed returned model or a provider error after possible send retains the commitment for reconciliation. The native Guard records the returned model and accepts a different identifier for complete usage only when the OpenAI catalog explicitly maps that identifier to the requested canonical model. This identity check establishes neither incentive eligibility nor billing. The listener pauses after the first possible submission. There are no retries, redirects, replays or fallback candidates in this path.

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

## Offline verification

The execution suite uses disposable SQLite and the actual native single-use transport against an HTTP server on loopback. It checks the destination credential and final body seen by that server. Scenarios include multiple connection rows, excluded alternatives, the two usable strategies, no comparable price, key restrictions, availability, policy and identity changes after reserve, expiry, UTC rollover, exhaustion, concurrency, pre-send failure, provider error and incomplete or uncertain use.
