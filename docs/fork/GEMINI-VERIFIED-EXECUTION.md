# Gemini Verified Resource Execution

The isolated Protected Gateway can route one expressly approved Gemini
Developer API connection through the existing Smart Router, Budget Manager,
Attempt Registry and single-send transport. It accepts one user text message
on `POST /v1/chat/completions` with an exact `gemini/<model-id>` and
`max_completion_tokens` of 1–32. It uses native `generateContent` JSON.
Access is opt-in and limited to one possible provider submission over the
lifetime of the dedicated SQLite store. A received 429, timeout or ambiguous
send uses that allowance. There are no generation retries or fallbacks.
Vertex AI, OAuth inference, streaming, history, tools and media are outside
the profile.

## Verification and accounting

| Evidence | Scope and effect |
| --- | --- |
| API Keys `LookupKey` | Uses the official unary gRPC method so the key travels in the TLS request body. Its owning project and non-deleted key resource must match the reviewed project. OAuth scope `cloud-platform.read-only`, permission `apikeys.keys.lookup`. [REST contract](https://cloud.google.com/api-keys/docs/reference/rest/v2/keys/lookupKey) · [RPC contract](https://cloud.google.com/api-keys/docs/reference/rpc/google.api.apikeys.v2) |
| Key and project metadata | `GetKey` requires `apikeys.keys.get`, validates an API restriction to Generative Language only and detects the presence of a bound service account. If present, IAM Service Accounts Get must confirm its exact address, stable unique ID, active status and owning project. The OAuth scope is `iam` and the permission is `iam.serviceAccounts.get`, granted on that one inference account. [IAM ServiceAccounts Get](https://cloud.google.com/iam/docs/reference/rest/v1/projects.serviceAccounts/get). Resource Manager `projects.get` resolves the project number to the active project ID with `resourcemanager.projects.get`. [Key metadata](https://cloud.google.com/api-keys/docs/reference/rest/v2/projects.locations.keys/get) · [Gemini key types](https://ai.google.dev/gemini-api/docs/api-key) · [Project metadata](https://cloud.google.com/resource-manager/reference/rest/v3/projects/get) |
| Cloud Billing | `getBillingInfo` requires `resourcemanager.projects.get` and the `cloud-billing.readonly` OAuth scope. Only an explicit `billingEnabled: false` and no billing account link can pass. A closed linked account, missing flag, error or enabled billing blocks this path. Billing metadata does not distinguish Prepay from Postpay or prove Free Tier entitlement. [Method](https://cloud.google.com/billing/docs/reference/rest/v1/projects/getBillingInfo) · [Billing fields](https://cloud.google.com/billing/docs/reference/rest/v1/ProjectBillingInfo) |
| Model and economics | A credential-scoped Models GET must confirm the exact ID, generation method and input/output limits. The separate administrative declaration must record Free Tier, the applicable published zero text rates and a validity window. The versioned execution consent pins the declaration, tariff, key, project and policy. Provider price quotes are unavailable in this profile. [Models API](https://ai.google.dev/api/models) · [Pricing](https://ai.google.dev/gemini-api/docs/pricing) |
| Quotas | Published and AI Studio limits, transcribed daily provider observations and partial local Usage History retain their Step 229 provenance. Known zero effective limits or transcribed exhaustion deny admission. Remaining provider quota is unknown, so administrator-approved Cold Start is required. Cloud Quotas can return quota configuration where available, without promising remaining capacity for a Gemini model/window. The pilot makes no Cloud Quotas or Monitoring calls and requires neither permission. [Gemini limits](https://ai.google.dev/gemini-api/docs/rate-limits) · [Cloud Quotas API](https://cloud.google.com/docs/quotas/api-overview) |

Standard keys must already be API-restricted and still accepted by Gemini.
AI Studio now issues service-account-bound authorization keys by default.
Verification checks provider metadata for either type, without relying on
key prefixes. The live metadata preflight checks authorization keys through IAM on the dedicated project. A key or project that
cannot be independently verified stays closed. Do not enable billing to
resolve a verification or eligibility failure.

Verification is refreshed before planning for each request. The local reserve
and persistent barrier recheck it with a maximum age of 20 seconds, then the
native transport makes one direct TLS submission with the key in the
`x-goog-api-key` header. Google does not provide an atomic billing/quota
attestation for the subsequent generation, so a concurrent provider-side
change remains possible. Keep billing unlinked and prevent concurrent billing
or key changes during the pilot. Existing strict zero-additional-charge policy
continues to deny this estimated Budget Manager path.

Gemini's output usage includes response and reasoning tokens. The gateway
checks that prompt, candidate and thought counts sum to the provider total,
and reports reasoning as a subset of output. The exact returned model version
must match the approved ID for settlement. The budget records a calculated
cost against the originally approved rates. The GenerateContent response
supplies no provider invoice amount, so reported charge remains unknown.
Incomplete usage, unexpected model identity or provider errors keep the
commitment indeterminate. The local day uses the Budget policy time zone.
Gemini's provider day still resets at midnight Pacific. [GenerateContent and usage metadata](https://ai.google.dev/api/generate-content)

## Private provision and metadata-only preflight

1. In Google Cloud Console, select **New Project**, choose a unique ID for
   the dedicated personal PipoRouter pilot and record its ID and number.
   Leave billing unlinked. In the project's API Library enable **Generative
   Language API**, **API Keys API**, **Cloud Resource Manager API**,
   **Cloud Billing API**, **IAM API** and **IAM Service Account Credentials API**. Enabling
   the Cloud Billing API does not link a billing account. If setup requires a
   linked account, stop. Import only this project in AI Studio **Dashboard →
   Projects** and complete any required Free Tier project verification.
2. In AI Studio **Dashboard → API Keys**, create a Gemini key in that project
   and verify its Generative Language restriction. Keep the generated
   authorization key and its dedicated inference service account separate
   from the verifier. Confirm Free Tier and select an exact text model ID
   currently listed at zero input/output price. Review AI Studio limits and
   the applicable data-use terms. [Gemini project and API key setup](https://ai.google.dev/gemini-api/docs/api-key) · [Gemini API terms](https://ai.google.dev/gemini-api/terms)
3. In the dedicated project's **IAM → Service Accounts**, create
   `piporouter-gemini-verifier` without a downloaded service account key.
   Create a project-level custom role with only `apikeys.keys.lookup`,
   `apikeys.keys.get`, and `resourcemanager.projects.get`, and bind it to this
   service account on the dedicated project. Create a second custom role with only
   `iam.serviceAccounts.get` and grant it on the dedicated inference service
   account resource alone to the verifier. On the verifier service account alone,
   permit the operator to mint OAuth tokens using
   `iam.serviceAccounts.getAccessToken` (included in Service Account Token
   Creator). Do not grant the verifier permission to fetch key strings,
   generate text or manage billing. [Short-lived credentials](https://cloud.google.com/iam/docs/create-short-lived-credentials-direct)
4. In a private terminal on the isolated pilot host, set these variables to
   local paths and public project/model identifiers. Keep shell tracing and
   HTTP tracing disabled. Use a new protected directory and a separate,
   empty conventional database. From the reviewed checkout with the
   project's Node 22 dependencies installed, initialize the protected store.
   The input key is read without echo. Generation is unavailable at this step.

```sh
umask 077
export PILOT_DIR="$HOME/.local/share/piporouter-gemini-pilot"
export PILOT_PROJECT_ID='your-dedicated-project-id'
export PILOT_PROJECT_NUMBER='your-dedicated-project-number'
export PILOT_MODEL='exact-reviewed-gemini-model-id'
python3 - <<'PY' | node scripts/budget-manager-pilot.mjs init "$PILOT_DIR"
import getpass, json, os, secrets, time, warnings
model = os.environ["PILOT_MODEL"]
local_key = "pr-protected-" + secrets.token_hex(32)
warnings.simplefilter("error", getpass.GetPassWarning)
api_key = getpass.getpass("Dedicated Gemini API key: ")
print(json.dumps({
    "model": model, "provider": "gemini", "localApiKey": local_key,
    "strategy": "priority_order", "allowColdStart": True,
    "policy": {"scopeId": "gemini-personal-pilot", "revision": "p1", "mode": "fixed_daily",
               "currency": "USD", "dailyLimit": "1000000", "monthlyLimit": "10000000",
               "timeZone": "UTC", "eligibleWeekdays": list(range(7)), "zeroAdditionalChargesRequired": False},
    "tariff": {"revision": "reviewed-free-v1", "currency": "USD", "priceKind": "standard",
               "rates": dict.fromkeys(["input", "cachedInput", "cacheWrite", "output", "reasoning"], "0")},
    "connections": [{"providerApiKey": api_key, "acceptLiveSpend": True,
                     "acceptanceVersion": "estimated-spend-live-v1",
                     "profile": {"inputPaddingPercent": 150, "maxBodyBytes": 2048, "maxCompletionTokens": 32}}],
    "geminiProject": {"projectNumber": os.environ["PILOT_PROJECT_NUMBER"], "declaration": {
        "expectedRevision": None, "tier": "free", "billingMode": "none",
        "validUntil": int(time.time() * 1000) + 86400000, "models": [
            {"model": model, "freeTier": True, "nominalLimits": None, "projectLimits": None,
             "tariff": {"input": "0", "output": "0", "cachedInput": None, "maxInputTokens": 2048},
             "earliestShutdown": None, "providerDaily": None}]}},
}))
PY
```

5. Mint a short-lived verifier token only when needed. The operator's
   `gcloud` access token and the verifier token travel via memory and a
   private file, without echo or command-line credential arguments. The file
   may be replaced before it expires. Use a terminal authenticated to the
   project owner account without debug/HTTP tracing.

```sh
python3 - <<'PY'
import json, os, pathlib, subprocess, urllib.request
project = os.environ["PILOT_PROJECT_ID"]
email = f"piporouter-gemini-verifier@{project}.iam.gserviceaccount.com"
owner = subprocess.check_output(["gcloud", "auth", "print-access-token"], text=True).strip()
url = f"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/{email}:generateAccessToken"
payload = {"scope": ["https://www.googleapis.com/auth/cloud-platform.read-only",
                     "https://www.googleapis.com/auth/cloud-billing.readonly",
                     "https://www.googleapis.com/auth/iam"], "lifetime": "900s"}
request = urllib.request.Request(url, data=json.dumps(payload).encode(),
                                 headers={"Authorization": f"Bearer {owner}", "Content-Type": "application/json"})
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect()).open(request, timeout=10) as response:
    result = json.load(response)
root = pathlib.Path(os.environ["PILOT_DIR"])
pending = root / "gemini-verifier-token.new"
with pending.open("x") as output:
    output.write(result["accessToken"] + "\n")
pending.replace(root / "gemini-verifier-token")
PY
node scripts/budget-manager-pilot.mjs verify-gemini "$PILOT_DIR" '<connection-id-from-init>'
```

## First real call, after separate authorization

Start one [isolated Protected Gateway](PROTECTED-GATEWAY.md) from the
reviewed build with `HOSTNAME=127.0.0.1`,
`PIPOROUTER_PROTECTED_GATEWAY_DIR="$PILOT_DIR"`,
`PIPOROUTER_PROTECTED_GATEWAY_MODE=budget_manager`,
`PIPOROUTER_GEMINI_VERIFIED_PILOT=1`, and `NEXT_MANUAL_SIG_HANDLE=1`.
Use a separate app `DATA_DIR`, an unused loopback port and the existing
private preview credentials procedure. Allow egress only to
`apikeys.googleapis.com`, `cloudresourcemanager.googleapis.com`,
`cloudbilling.googleapis.com`, `iam.googleapis.com` and `generativelanguage.googleapis.com` over
TLS (HTTP/2 required for LookupKey). Do not expose either listener through a
public relay. Confirm the metadata-only preflight and remain in Free Tier.

After explicit authorization, submit once via the protected endpoint. This
example retrieves the dedicated local key directly from the private store.
Use the configured loopback port in `PILOT_PORT`.

```sh
export PILOT_PORT=24151
python3 - <<'PY'
import json, os, pathlib, sqlite3, urllib.request
path = pathlib.Path(os.environ["PILOT_DIR"]) / "db" / "data.sqlite"
with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
    local_key, = db.execute("SELECT key FROM apiKeys WHERE id='budget-pilot-local'").fetchone()
body = {"model": "gemini/" + os.environ["PILOT_MODEL"], "messages": [{"role": "user", "content": "Respond only OK."}],
        "max_completion_tokens": 32, "stream": False, "n": 1}
url = f"http://127.0.0.1:{int(os.environ['PILOT_PORT'])}/v1/chat/completions"
request = urllib.request.Request(url, data=json.dumps(body).encode(),
                                 headers={"Authorization": f"Bearer {local_key}", "Content-Type": "application/json"})
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect()).open(request, timeout=60) as response:
    result = json.load(response)
    print(json.dumps({"status": response.status, "attempt": result.get("id"), "model": result.get("model"),
                      "response": result.get("choices"), "usage": result.get("usage")}))
PY
```

Stop the isolated gateway, confirm no listener and preserve the store for
review. Compare the single dispatch event, normalized usage, original tariff,
settlement or unresolved commitment, and upstream status. Do not repeat the
call after any possible submission. Gemini billing and usage reports remain
separate evidence. No live Google requests were used for the implementation
tests.
