# Hermes dogfooding

Use a dedicated Linux service, a private persistent SQLite directory and a
separate Hermes home. The gateway listens on IPv4 loopback, exposes only the
protected Chat Completions listener and has no conventional dispatch inventory.
The isolated profile carries only its own local PipoRouter key. Telegram,
trading, scheduled tasks, other provider credentials and external tools are
outside this setup. The only tool enabled by the local launcher is deterministic
integer addition.

## Enrollment and operation

Use a dedicated OpenRouter credential authorized for permanent use. The owner
enters it at the private terminal prompt. The provisioning process checks the
credential-scoped catalog and exact approved endpoint before creating the store.
The gateway remains closed until then. The initial candidate is
`nvidia/nemotron-3.5-lightning:free` on `nvidia/nvfp4`. Admission still requires
current evidence of an exact zero tariff, the bound credential and the original
endpoint. No discovered model or change becomes authorized automatically.
Catalog discovery runs on the existing Collector scheduler. The exact
execution observation is refreshed separately on the same scheduler because
its validity is 60 seconds. Both activities use GET-only OpenRouter APIs.

The private deployment contains the `manage` and `chat` commands. From its root:

```sh
./manage stop
./manage provision
./manage start
./manage status
./chat
```

`./manage status` reads the local policy, latest discovery results, evidence
expiry, recent attempt outcomes, token counts, reserved and calculated
nano-USD, and reported USD separately. It excludes keys and request content.
The profile accepts ordinary terminal prompts and the supported JSON tool
exchange. Use `/new` to reset the current conversation and `/quit` to exit.
The gateway refuses unsupported request shapes. Structured reasoning history
outside a supported tool transcript can be refused. Live multi-turn text and
tool calls over SSE remain pending. A local conversation does not authorize
auxiliary usage, streaming tool calls or other providers.

Stop or restart the dedicated instance with `./manage stop` or
`./manage restart`. Stop it before changing limits. For example,
`./manage limits 1000000 10000000 --approve` saves the daily and monthly limits
in nano-USD and binds explicit acceptance to the existing approved route.
Prior attempts and commitments stay in the same ledger. The initial estimates
use USD 0.001 daily and USD 0.01 monthly. They control the local ledger. They
cannot guarantee the provider's final charge. The existing certified estimator
caps output at 256 tokens per submission. A local daily submission count is
not enforced in this deployment.

## Recovery

The user service starts automatically. A clean restart closes its prior coverage
epoch and retains the database. An abrupt exit leaves the owner marker and
causes requests to fail closed. Stop the dedicated service, confirm that its
container is stopped and run `./manage recover` from the private deployment
root. Recovery backs up the database and WAL and preserves the stale marker
before calling the existing offline recovery utility. Possible submissions
remain indeterminate and retain their financial commitments. A second
recovery does not release them or replay requests. Restart manually after
reviewing the recovery result. Keep the operational gateway and existing Hermes
profiles outside these procedures.
