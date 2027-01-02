# Protected Gateway Integration v1

An opt-in local key can use the ordinary gateway's `POST /v1/chat/completions` endpoint with an existing certified execution path. There is one protected key, a provisioned provider/model inventory and a protected SQLite store per gateway instance. Ordinary keys still use the existing gateway. Protected keys use the reserved `pr-protected-` namespace followed by 64 lowercase hexadecimal digits and live only in the dedicated store. A request presenting a protected key stays on the protected side even when the owner is disabled, unavailable or denies admission. Other routes and authentication carriers are refused, including Responses, native Gemini endpoints and query keys. Mode initialization failures keep protected keys closed. If a configured protected inventory cannot be read, conventional connection lookup also fails closed because credential separation cannot be checked. Rewrites of the same Chat Completions endpoint are supported.

## Provisioning and startup

1. Use a fresh private directory owned by the gateway process. Select **Quota Guard** (`quota_guard`), **Budget Manager** (`budget_manager`) or **Unified Resource Routing** (`unified`). Use the existing [Guard](SMART-ROUTER-EXECUTION.md), [Budget](BUDGET-MANAGER-EXECUTION.md) or [unified](UNIFIED-RESOURCE-ROUTING.md) provisioning input and accepted versioned consent. Generate the new local key offline and set `localApiKey` to `pr-protected-` plus 32 random bytes encoded in lowercase hex. For Guard, use `quota-guard-pilot.mjs init ... --smart-router-multi`, which accepts a single Guard connection for a gateway key. For mixed mode, use `init ... --unified`. The Budget initialization command is unchanged. Use the CLIs for offline provisioning only.
2. Keep the protected directory, database, marker and Budget proof key private. Mount it separately from conventional `DATA_DIR`. Keep dedicated credentials exclusive to the protected store. The gateway checks for credential overlap before activation and at the barrier, and conventional selection and final Chat Completions authorization screen against those credentials. Administrative and external use of the same accounts remains outside the local ledger; preserve the existing exclusivity and coverage assumptions.
3. Set `PIPOROUTER_PROTECTED_GATEWAY_DIR` to the protected directory's absolute path, `PIPOROUTER_PROTECTED_GATEWAY_MODE` to its provisioned mode, and `NEXT_MANUAL_SIG_HANDLE=1`. Start one Linux Node 22 gateway process with its supported Next.js production entry point. No separate pilot listener or per-call CLI is needed. Keep ordinary deployment controls, including loopback binding and a restricted provider egress path. Start disabled by omitting the directory.
4. Check `X-PipoRouter-Protected-Mode` and the sanitized error code for a refusal. The client-facing header names the configured route mode, while the Attempt Registry and the appropriate ledger identify the actual financial modality. Strict zero-additional-charge requirements cannot use these estimated modes. Quota Only is outside this scope. OpenRouter has a separately provisioned Budget path. The [Gemini verified pilot](GEMINI-VERIFIED-EXECUTION.md) requires its own one-connection loopback Gateway, a private verifier token and explicit runtime opt-in.

The gateway takes the existing exclusive owner lock and uses one protected runtime. Unless same-day admission is provisioned, Quota Guard and mixed mode require staging before the next UTC day. Requests stay closed before that window opens and after it expires. A clean stop and restart before the sealed window may restage only if the prior epoch closed cleanly without a barrier and never entered the window. A process restart after the window opened requires a fresh future UTC admission. There is no automatic rollover. Budget-only mode revalidates its own calendar, capacity, credential, policy and tariff on each reserve and barrier.

The [OpenAI daily use](OPENAI-DAILY-USE.md) profile adds text history, resume after idle and a systemd timer that restarts its own gateway before midnight. The admission rules above are unchanged.

## Admission inside the current UTC day

`sameDayAdmission` is an explicit provisioning option for a Guard store that also uses
`resumeAfterIdle` and a conventional credential inventory. It lets the coverage window
be sealed after midnight when all of these hold:

- The provider's usage for the bound organization, for this UTC day, was observed at
  most 30 minutes earlier. Usage that is missing, incomplete, older or from another
  organization is never read as zero: admission waits for the next window.
- The previous epoch in this ledger, if any, closed cleanly, with every submission of
  the day measured or approved as [retained exposure](#retained-exposure). After a crash, admission waits for the next UTC day.
- No submission in the scope is unresolved without that approval.

The receipt records the observed split by project and API key. Capacity uses other
credentials' reported usage, the dedicated key's locally measured total and open
reservations. Verified, closed earlier stores contribute deduplicated same-day
measurements. A higher provider total for the dedicated key blocks dispatch
because exclusive coverage cannot account for it. A clean reseal keeps the former
receipt and carries its usage floor forward. Same-day dispatch stays closed when
the observation expires and a valid replacement is unavailable. Collector time
records when usage was observed. It does not establish a completeness watermark
or a remaining provider allowance.

With this option the gateway also seals the next window in the same process before
midnight.

## Local cap and shared allowance

A `local_only` Guard policy may set `sharedAllowance: true`. It then has two limits, each
with the configured margin:

- **Local cap:** measured usage and open reservations of this gateway only.
- **Nominal allowance:** the local usage once, plus verified usage from earlier
  stores and usage reported for the organization's other keys.

The gateway stores the latest attributable report of the day in its own store and checks
both limits when planning, reserving and at the dispatch barrier. How the window was
sealed and restarts preserve the usage floor. Missing, incomplete, unattributable,
conflicting, regressive or expired reports refuse. They cannot extend the freshness
of an earlier report. A valid newer report is published by the gateway, the only owner of
the store, at the first check that sees it: maintenance, inspection, planning or the
dispatch barrier. Inspection still reserves, dispatches and records no submission. The
status never writes. It applies the same check and counts the same report as the gateway.
All models of the organization count, which is conservative when they belong to different
allowance groups.

This policy needs its own acceptance, `quota-guard-risk-v2`. A
`quota-guard-risk-v1` acceptance never covers it, and the reverse also holds. Existing
policies keep their rule. `scripts/openai-usage-policy.mjs` shows the terms, requires
`--approve`, works only with the owner stopped and keeps the replaced policy in the
store. The quota Dashboard's own Guard API cannot accept this policy. The control socket
below can, with the same terms.

## One listener for several protected stores

`operationalGateway.js` serves one Quota Guard and one Budget Manager store on one
listener. The canonical model selects the store. There is no fallback between them, and
each opens, closes and recovers independently. Responses name the lane in
`x-piporouter-resource` and `x-piporouter-model`.

### Automatic selection

`piporouter/auto` selects among the lanes the owner approved, in the owner's order. Each
lane runs its own gates and Smart Router planning on the exact request, without reserving,
recording or sending. The first that would plan it receives it and applies its normal
admission. A refusal or failure after that is returned as is.

- Approval pins the model and revisions of the resource's credential, scope and policy.
  A changed resource requires new consent. Ordinary usage and availability updates do
  not invalidate approval.
- A request with an assistant or tool message is refused on `piporouter/auto` with
  `automatic_conversation_bound`. The client keeps the selected model and its opaque
  approval binding. Every explicit-model turn in that automatic conversation sends
  the binding in `x-piporouter-automatic-binding`. Revocation or a new approval closes
  the old binding, including at the dispatch barrier. The binding stays local.
- `POST /v1/routing/select` returns the resource, model, approval binding and refusals
  without submitting a request. Manual requests without a binding keep their own policy.
- Lanes are not compared by price or quality: they have different models, currencies and
  evidence. The order is the policy.

### Evidence of a project key's identity

A key is bound to an organization, project, key ID and service account only by its original private
creation response together with the active metadata of that ID. OpenAI must also accept the key for
that organization and project. A masked value in a listing is never evidence.

`setup_resource.py` creates a key with one request:

- Before the request, it creates `runtime/.issued-RESOURCE.json` exclusively, with mode 0600 and
  without following links, and records the request there with a unique service account name.
- The answer replaces that record in the same open file, whose space is already reserved.
- Without a conclusive answer, the record stays and no other key is requested. A later run looks for
  that name in the project. It continues only if the name is absent 15 minutes after the request.
- A saved key is reused if this setup created it and never published it, if OpenAI reports no use, or
  if a declared earlier store has it. Every declared store must be closed and measured, also for a
  new key, and its usage of the day is counted.

### Agent endpoint

`agentIngress.js` serves `POST /agent/v1/chat/completions` for a full agent, over the same
lanes. It has no store and grants nothing: it rewrites the request into a lane's own
contract, and that lane validates, reserves and settles it.

- Each lane also answers to the friendly name in `modelLabels.json`. It is only a second name:
  ledgers, conversations and policies record the canonical model.
- It answers only while `settings.agent` holds the owner's approval.
  `scripts/hermes-dogfood-agent.mjs` writes it together with the larger accepted profiles:
  `tools`, 262,144 body bytes and 4096 output tokens. Other profiles keep their bounds.
- Requests are sent without streaming. A client that asks for a stream receives the
  settled answer as one event stream.
- The client's disconnection is not passed on after the request started, so it cannot turn a
  measurable answer into an unresolved submission.
- Each lane has a queue. The first automatic request of a conversation waits for all lanes,
  so a busy one is not skipped.
- Automatic selection needs `x-piporouter-conversation`. The owner of each conversation is
  saved before the dispatch. An unknown conversation with history is refused.
- `dispatchScope.js` records when the request passes the dispatch barrier. Only that record
  separates the two kinds of refusal, never the status or body of a response. Before the
  barrier, a refusal keeps its code, and 401, 413 and 429 keep their status. After it, every
  failure is HTTP 400 `submission_not_repeated` with `x-should-retry: false` and none of the
  provider's text, because an agent also repeats a 400 that names a limit or the context.
- `settings.agentOriginals` keeps the size limits that each resource had before the first
  activation. Turning the access off restores them.

### Control socket

The Hermes gateway also listens on `runtime/control/admin.sock` (directory 0700, socket
0600) for the Dashboard. It accepts four operations and nothing else:

| Operation | Effect |
| --- | --- |
| `GET /resources` | State of every lane, with no credential or provider identifier |
| `POST /preview` | Describes one change over the current state and returns its confirmation |
| `POST /apply` | Applies that exact change, once accepted |
| `POST /summary` | Builds and saves the daily summary of one UTC day |

The changes are the automatic order, the OpenAI cap and usage rule, the OpenRouter
limits, [retained exposure](#retained-exposure), and opening one lane again. They use the same code and acceptances as `./manage`.
A confirmation is bound to the running process, the change and the reviewed state. It
expires after five minutes and can be used once. For reopening, the gateway also checks
that the lane still has the reviewed failure state. The lane refuses new requests and
drains accepted work before releasing its store. Financial changes commit together in
SQLite before settings are published. A mismatch blocks the affected lane at startup.

The connected Dashboard enforces local administrative authentication, same-origin JSON
writes and password re-entry for policy changes. The socket trusts the Dashboard process
that mounts it. Keep that process on loopback with a dedicated password and mount only the
control directory read-only. The summary operation reads accounting data and saves a
report without changing policies or ledgers.

For the summary, the host relay answers one socket with the Collector rows of a given UTC
day. It accepts only a date. Neither socket carries a command, a path or a credential.

## Shutdown, recovery and accounting

Use `SIGTERM` or `SIGINT` with a service stop allowance of at least 60 seconds. The process closes protected ingress, drains in-flight work, closes its coverage epoch and releases its lock. Never run a pilot CLI listener against the same store. A crash leaves a lock and can leave an open epoch. Startup refuses to resume it.

For crash recovery, stop the gateway and verify that all owners and relays for the store have stopped. Back up SQLite with its WAL and preserve the lock as evidence outside its original path, then run the offline recovery utility against the same private directory:

```sh
node scripts/protected-gateway-recovery.mjs "$protected_dir" --confirmed-owner-stopped
```

The utility claims the existing lock, records owner-exit evidence through Attempt Registry and releases only certified reservations proven not sent. Possible sends remain uncertain and retain exposure. Guard admission and Budget capacity continue applying their existing rules. Provider errors, ambiguous usage, lost responses and revoked consent do not qualify for conventional fallback. Within Unified Resource Routing the existing explicit pre-barrier transition is the only cross-mode fallback. Revocation is recorded with the checked policy or binding and is revalidated at the barrier.

The protected response uses the existing native single-send transport. It has its own coverage and ledger diagnostics, with no merge into conventional Usage & Analytics. Cost measured at a tariff remains separate from reported provider billing.

## Retained exposure

In the two OpenAI lanes, a submission that crossed the dispatch barrier without attributable
complete usage stays `dispatch_possible` and blocks its scope. The owner can approve keeping its
reservation as estimated exposure:

| Evidence | Treatment |
| --- | --- |
| Certified as not sent | Released by the existing settlement or offline recovery. No approval |
| HTTP error from the provider | Shown with its status. It does not prove that nothing was charged, so the reservation stays |
| No answer, or an answer without complete usage | Possible dispatch. The reservation stays |

- **Record.** The approval is one immutable `kv` row (`retainedExposure`) per attempt and
  version, with the scope, period, evidence and amount. The attempt, its events, the commitment
  and its state do not change.
- **Bound.** It is refused unless the attempt is closed, the reservation is known, the returned
  model matches, partial counts fit the estimate, and the recorded times fit the UTC day that
  reserved it. One refusal keeps the lane blocked.
- **Price terms.** The service tier of the answer is recorded with the answer, even when usage is
  missing. In the credits lane, any known tier other than `default` is contradictory evidence and
  is refused. An unknown tier is missing evidence: the answer did not report it, there was no
  answer, or the attempt is older than this record. The owner can accept it, and the preview says
  that the reservation assumes the standard tier. An answer with every count that still did not
  settle is refused.
- **Limits.** The reservation keeps counting under the local cap, the shared allowance, the day,
  the month and the credit approval.
- **Periods.** The local timeout does not stop the provider, so usage can be attributed to the day
  after the dispatch. The reservation counts in its own UTC day and in the next one, and in both
  months when a month ends between them. A credit approval that starts in the day after also counts
  it. This is a conservative double count, not a second reservation: the row keeps its original
  day. A late report about the original day needs no other window. If OpenAI reports more usage for the
  dedicated key than measured usage plus retained exposure, the lane stays closed.
- **Later evidence.** Any new event of the attempt changes its version and ends the approval, so
  the lane blocks again. Complete attributable usage replaces the reservation, and is counted once.
- **Availability.** A reviewed failure no longer counts as the latest answer of the connection.
  The approval permits a new submission, never a repeat of the earlier one.

The preview applies the same rules to a temporary copy of the keys table on a read-only
connection. The change runs after the lane drains and without another owner of its store.

## Homologation scope

The real isolated pilots are documented in [Pilot Results](PROTECTED-EXECUTION-PILOTS.md). Gateway integration was validated with disposable SQLite and loopback transport. No live calls or operational upgrades were performed for this increment.
