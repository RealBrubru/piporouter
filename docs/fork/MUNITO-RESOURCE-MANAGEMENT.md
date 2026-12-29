# Munito AI resource management

Step 241 registers Munito AI as an OpenAI-compatible provider and collects
read-only economic evidence. **Protected execution is not implemented.**
Smart Router reports `dispatch: not_authorized` for this evidence, and no
Budget, Eligibility Policy or ranking uses it.

**Adding the key makes Munito usable through the conventional gateway, and
that path gives no financial protection.** No Budget Manager, Quota Guard,
spending limit or free-tier check runs before a request is sent. A request is
charged whenever the organization has credits, and automatic top-up can buy
more. The economic evidence described here does not block or reroute anything.
Do not add the connection to combos, and do not issue local keys that can
reach it, before you accept that exposure.

## Published terms

Reviewed 2026-12-29 and stored in `src/lib/modelCatalog/munitoCatalog.js`.
Sources: [compatibility](https://docs.munito.ai/compatibility),
[rate limits](https://docs.munito.ai/rate-limits),
[pricing](https://docs.munito.ai/pricing),
[deprecations](https://docs.munito.ai/deprecations) and the
[Admin API](https://docs.munito.ai/administration). Review them again before
relying on a value.

- Free daily tokens apply per organization and chat model and reset at
  00:00 UTC. Input, cached input and output all count in full. The per-minute
  input limit counts a cached token as 0.1.
- DeepSeek V4.1 Flash has 1,000,000 free tokens a day. The abliterated
  variant is paid only (`403 paid_tier_required`).
- A free request is limited to 256,000 tokens of context, runs as `flex` on
  spare capacity, and can be refused with `503` or `429`.
- Prices differ between the global and EU hosts and by service tier. Paid
  traffic over its limit can still run and is charged.
- Deprecated IDs turn into aliases of DeepSeek V4.1 Flash 1214 and are later
  billed at its price. `zai-org/glm-5.3-flash` is an alias from 2026-12-29.

The catalog covers chat models. Decision, embedding and OCR models are not
integrated.

## What the evidence means

| Field | Source | Interpretation |
| --- | --- | --- |
| `nominalAllowance` | Published terms | A ceiling in the documentation. It is not a balance |
| `knownCapacity` | Admin usage since 00:00 UTC | Allowance minus reported tokens, only for an observed free tier. An estimate, never guaranteed |
| `tier` | `usage_tier` from the Admin API, or a declaration with an expiry | Only `free` and `tier 1` to `tier 4` are recognized. The API does not document its values |
| `charge` | Tier | `possible` when paid. `not_expected_while_free` only when the API reports free. Otherwise `unknown`, including a declared free tier |
| `providerSpend` | Admin limits | Reported spend and limits for the day and month |
| `referencePrice` | Published terms | List price for the region. Not a quote or a receipt |
| `listed` | `GET /models` with your key | Listing does not prove capacity or entitlement |

Observations expire after one hour. The Admin key and the inference key are
associated by your declaration; the API offers no proof that both belong to
the same organization.

## Register your dedicated key

Do this later, on an isolated instance built from this branch.

1. In the [Munito console](https://console.munito.ai/keys), create a key with
   only the **Inference** permission. Create a second key with only **Read
   account data (Admin API)**. Do not add other permissions.
2. In the console, note the usage tier, credit balance, automatic top-up and
   spend limits. To homologate the free tier, keep the balance at zero and
   automatic top-up off.
3. In the dashboard, add the **inference** key under Providers → Munito AI.
   Do not enable a proxy for this connection.
4. Store the Admin key in a private directory, without passing it as a
   command argument:

   ```bash
   (
     set +x; set -o noclobber; umask 077
     directory="$HOME/.local/share/piporouter/munito-admin"
     mkdir -p -m 700 -- "$directory" || exit 1
     IFS= read -r -s -p 'Munito Admin API key: ' key </dev/tty || exit 1
     printf '\n' >/dev/tty
     [ -n "$key" ] && printf '%s\n' "$key" >"$directory/munito-admin-v1"
   )
   ```

5. Mount the directory read-only, owned by the runtime user, and set:

   ```text
   MUNITO_DISCOVERY_ENABLED=true
   MUNITO_ADMIN_SECRETS_DIR=/absolute/mounted/directory
   MUNITO_ADMIN_SECRET_REFS=ref:munito-admin-v1
   ```

6. There is no dashboard panel yet. From a signed-in local administrator
   session, open the browser console on the Smart Router page:

   ```js
   const call = body => fetch("/api/smart-router", { method: "POST",
     headers: { "content-type": "application/json", "x-smart-router-admin": "1" },
     body: JSON.stringify(body) }).then(r => r.json());
   const { munitoConnections } = await (await fetch("/api/smart-router")).json();
   const connectionId = munitoConnections[0].id;
   await call({ action: "declare_munito_resource", connectionId, expectedRevision: null,
     declaration: { region: "global", adminRef: "ref:munito-admin-v1", declaredTier: null, validUntil: null } });
   await call({ action: "refresh_munito_lifecycle", connectionId });
   ```

   `region` is `global` or `eu`. To change a declaration, send its current
   `declaration.revision` as `expectedRevision`. Without an Admin key, use
   `adminRef: null`; tier and capacity then stay unverified.
   `configure_munito_lifecycle` with `enabled` and `intervalMinutes` turns on
   periodic collection, which is off by default.

## Homologation checklist

The refresh sends only `GET` requests and uses no inference tokens.

- `collector.lastAttempt.code` is `succeeded`.
- `tier.reportedValue` matches the console. **Record the exact string**; if
  `tier.value` is `unknown`, the parser needs that value.
- `listed` models match the console, and `providerSpend` matches Billing.
- After any later, separately approved use, compare `usedTokens` with the
  console to confirm that cached tokens are counted as documented.
- Confirm that the Admin key format was accepted. A `configuration` error
  means the file, its permissions, the reference list or the format.
