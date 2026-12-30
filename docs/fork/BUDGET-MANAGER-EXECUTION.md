# Budget Manager Execution v1

## Isolated operational contract

The isolated loopback listener accepts direct OpenAI Chat Completions JSON, one canonical model, one restricted local key and one or more dedicated provider API keys. It accepts text, one choice, no streaming and an explicit output cap. It claims the existing private database owner lock and opens one barrier-certified Attempt Registry epoch. The default gateway and administrative simulator do not construct this listener. There is no Quota Guard, Quota Only or conventional fallback.

The administrator records Smart Router spending permission and a separate `estimated-spend-live-v1` consent. The private HMAC pins the exact credential, connection, model, policy and tariff revisions, estimator configuration and acceptance revision. The proof key stays outside SQLite with owner-only permissions. Simulation consent cannot activate live execution. A scope with simulation assignments or simulated ledger history cannot become a live scope. A live database and a loopback-test database cannot mix execution epochs. Live credentials remain quarantined from conventional routing after revocation.

Smart Router uses fresh availability evidence or the existing Cold Start opt-in for genuinely unobserved connections. It compares compatible estimates from explicit approved tariffs for the exact final body. The selected key scope, connection, body, availability, binding revision, tariff and policy are checked again before reserve and in the dispatch transaction. The ledger rechecks the applicable calendar day, monthly period and remaining capacity. A strict zero-additional-charge requirement excludes this path.

## Accounting

- Monthly Only, Fixed Daily and Adaptive Daily use the existing integer nano-USD engine. For the first Adaptive Daily request, planning previews the opening without writing. The atomic reserve records the opening once and can deny the selection if concurrent commitments changed capacity.
- One reservation accounts for daily and monthly exposure. Connections assigned to the same scope contend for that balance. The dispatch transaction records the Attempt Registry barrier and the reservation's barrier reference together.
- The native transport submits once, without retries, redirects or fallback. A pre-barrier failure can release the commitment with persisted no-send evidence. After possible submission, timeout, provider error, incomplete usage, an unrecognized returned model or uncertain attribution retains exposure.
- Complete attributable usage is priced at the reserved tariff revision. A reviewed OpenAI snapshot of the authorized model can settle at that revision. If calculated cost exceeds the reservation, the ledger records the full calculated amount. An unresolved prior month blocks new commitments for the scope. Calculated cost is distinct from reported billing.
- The local cap controls accounting based on approved rates and estimates. Provider billing, external consumption and estimator error can differ from that cap. Use dedicated credentials exclusively in the isolated path.

## API credits of one organization

An OpenAI store can add `credits` at initialization. It then requires one connection, a
declared conventional inventory and the Protected Gateway, and accepts bounded
conversation text at a server-owned reasoning effort. Stores without `credits` behave
as before.

- Require the original service-account issuance and verify active project key
  metadata, owner and organization using the official API. OpenAI must accept the
  issued key and the Admin key for the same organization ID, sent in the
  `OpenAI-Organization` request header, and refuse the issued key for the personal one. A
  masked key listing cannot establish identity. Dispatch validates the stored
  credential digest and recorded expiry.
- Approval records the owner-declared grant reference and UTC window, kind,
  balance and renewal. Its local cap cannot exceed the declared balance or
  monthly budget. Approval expires at the recorded expiry or after 31 days.
  Reapproving the same grant retains its original window and usage. A different
  grant requires a known earlier expiry and a non-overlapping window.
- When the grant is not known, the owner may approve a `local_budget` instead: limits and
  an end date of this gateway, at most 31 days ahead. It carries no grant facts, which stay
  unknown. Approving it again before the end, or over a grant without a known expiry,
  keeps the earlier start, so usage never restarts. After the end a new budget starts and
  the calendar month limit still counts earlier usage.
- Exposure since the grant or budget start is calculated cost plus the full reservation
  of anything unsettled. The grant, budget, tariff, inventory and absence of
  unresolved submissions are checked before planning and again at the barrier.
  Daily and monthly budgets also apply. The Collector does not establish
  available credit or account-wide exposure.
- After idle time the lane may resume on the last successful observation. It sends no
  hidden probe, and the evidence stays marked as stale.
- This lane explicitly requests the standard service tier. Missing or different
  tier evidence keeps the reservation unresolved. All input is valued at the
  cache write rate to cover incomplete cache attribution. The calculated cost is a local valuation. It is not a provider charge or a
  credit balance.
- No dispatch starts in the last two minutes of the UTC day or of the authorization.

## Future personal pilot

Use a fresh private directory and a reviewed runtime. Reuse the isolated setup with no published ports or general network access. Verify TLS through the dedicated relay restricted to api.openai.com:443. Keep the relay off during initialization. Use a fresh database for live work and obtain distinct owner authorization before submitting an inference.

1. Confirm the personally funded credential, model and applicable tariff. Prepare a private JSON file containing `model`, a unique 64-character hexadecimal `localApiKey`, `policy`, `tariff` and `connections`. Each connection contains its dedicated `providerApiKey`, estimator `profile`, `acceptLiveSpend: true` and `acceptanceVersion: "estimated-spend-live-v1"`. The operator may explicitly set `allowColdStart: true` for a genuinely new connection.
2. Define a small USD limit in the existing policy format. For example, use Fixed Daily with monthly and daily limits of `"10000000"` and `"1000000"` nano-USD, equivalent to USD 0.01 and USD 0.001. Supply an IANA timezone and eligible weekdays. The `tariff` contains a revision, `currency: "USD"`, a `priceKind` and verified decimal USD-per-million-token rates for `input`, `cachedInput`, `cacheWrite`, `output` and `reasoning`. The initializer binds this tariff to the configured model and budget scope. Set `inputPaddingPercent`, `maxBodyBytes` and a small `maxCompletionTokens` in the estimator profile.
3. Initialize and start the isolated listener. Keep the proof key, SQLite and local key private. Record the connection IDs returned by initialization.

```sh
umask 077
node scripts/budget-manager-pilot.mjs init "$pilot_dir" < "$private_input"
node scripts/budget-manager-pilot.mjs serve "$pilot_dir" "$pilot_port"
```

4. After authorization, send one short nonsensitive request with the exact `openai/<model>`, explicit `max_completion_tokens`, `stream: false` and `n: 1`. Pass the local key through stdin. Close the listener and its relay after the call. Review the attempt, barrier, estimate, calculated cost, settlement and capacity. Stop and preserve the database if submission or usage is uncertain.
5. The local operator can revoke live consent for the selected connection. Revocation preserves committed exposure.

```sh
node scripts/budget-manager-pilot.mjs revoke "$pilot_dir" "$connection_id"
```

A change to tariff, policy or credential invalidates live consent. The current CLI has no remote configuration, rotation or automatic reauthorization. Preserve the original ledger when investigating an unresolved attempt.
