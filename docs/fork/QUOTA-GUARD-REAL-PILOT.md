# Quota Guard real pilot #001

## Accepted scope

On 2026-12-01 UTC, the owner ran and accepted the first authorized OpenAI GPT-6 Luna inference through the isolated Quota Guard pilot. The pilot used the approved ARM64 image, a dedicated service-account credential, a restricted local key, and an explicitly accepted local-only policy. The request used text Chat Completions, one choice, a maximum of 100 completion tokens, and one submission.

| Evidence | Verified outcome |
| --- | --- |
| Persistent admission, attempt and dispatch barrier | One receipt, one attempt, one barrier |
| Upstream response | One HTTP 200 response |
| Estimate and reservation | 198 input estimate + 100 output reserve = 298 tokens |
| Final provider usage | 12 input + 4 output = 16 tokens, complete |
| Settlement | Closed/completed, measured, 16 retained, measured minus reserved = −282 |
| Local estimate after settlement | 7,984 tokens from a 10,000 local cap with a 20% margin |
| Shutdown | Ingress paused after the barrier. The listener, pilot container and dedicated relay were stopped. |

The SQLite archive was checksum-verified and restored into a temporary networkless container. Schema 005 passed integrity and foreign-key checks. The restored database retained the closed coverage epoch and measured settlement. Keep administrative IDs, exact event timestamps, credentials, the SQLite archive and raw evidence in private storage outside Git.

HTTP success and measured tokens establish the operational outcome. Incentive classification and billing require separate provider records. The local estimate cannot reopen one-shot ingress or guarantee future cost. Functional acceptance is complete for this scope.

Quota Only still has no real dispatch path. At the time of this pilot, Quota Guard real dispatch was limited to this isolated one-shot JSON pilot. The later [OpenAI daily use](OPENAI-DAILY-USE.md) profile is verified in loopback only. The Dashboard configures policy and consent and displays diagnostics. Admission and dispatch belong to the isolated controller. The reconciled source has synthetic validation. This real run validated local-only mode. Protected rotation, automatic renewal, automatic resumption, multiple owners, SSE and other providers remain on the roadmap.

## Later administrative verification

In the OpenAI Usage Dashboard, select the personal organization and pilot project for the UTC day of the pilot. Review Chat Completions by model and service tier, filtering to the dedicated credential when available. Use the same project and day in Costs. For API verification, use independently authorized Usage Read credentials for that organization. The provisioning Admin API Key remains dedicated to provisioning. Run these GET requests from an authorized administrative environment and leave the pilot offline. [Usage API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions/) · [Costs API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs)

Set project_id, inference_key_id (administrative ID) and audit_dir in a private local shell. For the final full-day query, wait until the UTC window closes. A provisional Usage query may use the current UTC time as the exclusive end. If more pages are available, repeat the same query with the returned cursor and retain all pages.

```bash
(
  set -euo pipefail
  set +x
  umask 077
  [[ -n "$project_id" && -n "$inference_key_id" && -n "$audit_dir" ]]
  start=$(date -u -d '2026-12-01 00:00:00 UTC' +%s)
  end=$(date -u -d '2026-12-02 00:00:00 UTC' +%s)
  (( $(date -u +%s) >= end ))
  mkdir -p -- "$audit_dir"
  test "$(stat -c '%a' "$audit_dir")" = 700
  read -rsp 'Authorized Usage Read key: ' usage_key; printf '\n'

  printf 'Authorization: Bearer %s\n' "$usage_key" |
    curl --get --fail --silent --show-error --max-time 30 --proto '=https' --header @- \
      --data-urlencode "start_time=$start" --data-urlencode "end_time=$end" \
      --data-urlencode 'bucket_width=1d' --data-urlencode 'limit=1' \
      --data-urlencode "project_ids=$project_id" --data-urlencode "api_key_ids=$inference_key_id" \
      --data-urlencode 'group_by=project_id' --data-urlencode 'group_by=api_key_id' \
      --data-urlencode 'group_by=model' --data-urlencode 'group_by=service_tier' \
      --output "$audit_dir/usage.json" \
      https://api.openai.com/v1/organization/usage/completions

  printf 'Authorization: Bearer %s\n' "$usage_key" |
    curl --get --fail --silent --show-error --max-time 30 --proto '=https' --header @- \
      --data-urlencode "start_time=$start" --data-urlencode "end_time=$end" \
      --data-urlencode 'bucket_width=1d' --data-urlencode 'limit=1' \
      --data-urlencode "project_ids=$project_id" --data-urlencode "api_key_ids=$inference_key_id" \
      --data-urlencode 'group_by=project_id' --data-urlencode 'group_by=api_key_id' \
      --data-urlencode 'group_by=line_item' --output "$audit_dir/costs.json" \
      https://api.openai.com/v1/organization/costs
  unset usage_key
)
```

Compare the scoped Usage row with one request and 12 input / 4 output tokens. The reported service tier supports incentive classification when present. Keep aggregate attribution separate from proof of inclusion of an individual request. Compare Costs amounts by currency and line item. If key filtering or grouping is unavailable for the period, query only by project and label the result as project totals. An empty bucket, omitted record, null amount or unavailable report remains unknown. An explicit zero is evidence for the returned row and scope. Delay the billing conclusion until the relevant records are published. [OpenAI incentive reporting](https://help.openai.com/en/articles/10306912-sharing-feedback-evaluation-and-fine-tuning-data-and-api-inputs-and-outputs-with-openai)

## Proposed publication and development deployment

After owner acceptance, revalidate the private origin and remote base, publish the reviewed feature branch, and advance master by fast-forward. Retain the feature branch as a checkpoint. Publication and deployment are separate authorized actions.

Build the consolidated ARM64 image from the reviewed commit with git archive. Inspect its revision label and ID, rehearse migrations 004 and 005 from a synthetic 003 database, and verify integrity and health. For the future piporouter-dev cutover, close every inference entry point before stopping the old container. Back up and verify its own stopped data directory, preserve its configuration, credentials, relay and network isolation, and retain the old image and container. Bring up the candidate with the gateway's own data. Re-run integrity and foreign-key checks, confirm schema 005, and smoke-test administrative routes and Eligibility Policies before restoring ingress. Keep the dedicated pilot archive separate from the development database.

An older application may ignore the newer quarantine and reservation semantics. Rollback requires all inference paths to be isolated. Restore the pre-upgrade backup while both gateway versions are stopped, retain the newer database for investigation, and verify the older application in isolation before authorizing any traffic.
