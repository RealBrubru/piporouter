#!/usr/bin/env bash
# On a disposable Linux runner, provision and exercise only loopback fixtures.
set -euo pipefail
umask 077
repo=$(git rev-parse --show-toplevel)
work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/pipo-dogfood.XXXXXXXX")
deployment=$work/instance
hermes=$work/hermes
name="pipo-dogfood-ci-$$"
port=24146
fixture=$work/fixture
container="$name-fixture"

cleanup() {
  docker container stop --time 1 "$container" >/dev/null 2>&1 || true
  python3 -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$work"
}
trap cleanup EXIT

revision=bfc3c81caa2837c53baa6930c3c9a458b1c0acc0
if [[ -n ${HERMES_TEST_SOURCE:-} ]]; then
  hermes=$HERMES_TEST_SOURCE
  python=${HERMES_TEST_PYTHON:?}
else
  git init -q "$hermes"
  git -C "$hermes" fetch --depth 1 https://github.com/NousResearch/hermes-agent.git "$revision"
  git -C "$hermes" checkout -q --detach FETCH_HEAD
  (cd "$hermes" && uv sync --frozen --no-dev --python 3.14)
  python="$hermes/.venv/bin/python"
fi
test "$(git -C "$hermes" rev-parse HEAD)" = "$revision"
export XDG_CONFIG_HOME="$work/systemd"
image_argument=()
if [[ -n ${PIPO_DOGFOOD_TEST_IMAGE:-} ]]; then
  image_argument=(--image "$PIPO_DOGFOOD_TEST_IMAGE")
fi
"$repo/scripts/hermes-dogfood/install" --root "$deployment" --hermes-source "$hermes" \
  --hermes-python "$python" --name "$name" --port "$port" "${image_argument[@]}"
cmp "$repo/scripts/hermes-dogfood/manage" "$deployment/manage"
grep -Fq "$deployment/manage serve" "$XDG_CONFIG_HOME/systemd/user/$name.service"
systemd-analyze verify "$XDG_CONFIG_HOME/systemd/user/$name.service"
test ! -e "$deployment/runtime/protected"
test "$(stat -c %a "$deployment/runtime/client.key")" = 600
if "$repo/scripts/hermes-dogfood/install" --root "$deployment" --hermes-source "$hermes" \
    --hermes-python "$python" --name "$name" --port "$port" "${image_argument[@]}" >/dev/null 2>&1; then
  echo 'Dogfood setup overwrote an existing installation.' >&2
  exit 1
fi
mkdir -p "$fixture/tls"
cp "$repo/tests/fixtures/hermes-dogfood/provider.cjs" "$fixture/"
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=openrouter.ai -addext subjectAltName=DNS:openrouter.ai -days 1 \
  -keyout "$fixture/tls/key.pem" -out "$fixture/tls/cert.pem" >/dev/null 2>&1
jq '. + {testToolCase: true}' "$deployment/runtime/settings.json" > "$work/settings.json"
mv "$work/settings.json" "$deployment/runtime/settings.json"
image=$(cat "$deployment/runtime/runner-image")
args=(--network none --add-host openrouter.ai:127.0.0.1 --cap-drop ALL --security-opt no-new-privileges:true
  --user "$(id -u):$(id -g)" -e NODE_EXTRA_CA_CERTS=/fixture/tls/cert.pem
  --mount "type=bind,src=$deployment/source,dst=/code,readonly"
  --mount "type=bind,src=$deployment/runtime,dst=/state"
  --mount "type=bind,src=$fixture,dst=/fixture,readonly" --entrypoint node)
docker run --rm -d --name "$container" "${args[@]}" "$image" /fixture/provider.cjs >/dev/null
test "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$container")" = none
for _ in {1..30}; do
  if docker exec "$container" node -e 'const s=require("tls").connect(443,"openrouter.ai",{servername:"openrouter.ai"},()=>s.end());s.on("error",()=>{process.exitCode=1});'; then break; fi
  sleep .25
done

node_input() {
  python3 - "$deployment" "$1" <<'PY'
from pathlib import Path
import json
import sys

root = Path(sys.argv[1])
s = json.loads((root / "runtime/settings.json").read_text())
print(json.dumps({
    "provider": "openrouter", "model": "nvidia/nemotron-3.5-lightning:free",
    "localApiKey": (root / "runtime/client.key").read_text().strip(),
    "allowColdStart": True, "strategy": "priority_order", "dailySubmissionLimit": int(sys.argv[2]),
    "policy": {"name": "Dogfood fixture", "scopeId": "hermes-dogfood", "revision": "v1", "mode": "fixed_daily",
               "timeZone": "UTC", "currency": "USD", "dailyLimit": s["dailyNanoUsd"],
               "monthlyLimit": s["monthlyNanoUsd"], "eligibleWeekdays": list(range(7)),
               "zeroAdditionalChargesRequired": False},
    "tariff": {"revision": "fixture-zero-v1", "currency": "USD", "priceKind": "standard",
               "rates": dict.fromkeys(("input", "cachedInput", "cacheWrite", "output", "reasoning"), "0")},
    "connections": [{"providerApiKey": "sk-or-v1-" + "fixture-only", "acceptLiveSpend": True,
                     "acceptanceVersion": "estimated-spend-live-v1",
                     "profile": {"inputPaddingPercent": 120, "maxBodyBytes": s["bodyBytes"],
                                 "maxCompletionTokens": s["maxCompletionTokens"]},
                     "route": {"endpoint": "nvidia/nvfp4", "noByok": True, "noPrivateRouting": True,
                               "revision": "fixture-route-v1"}}],
}))
PY
}
if node_input 0 | docker exec -i "$container" node /code/scripts/hermes-dogfood-provision.mjs; then
  echo 'Provisioning accepted a zero submission limit.' >&2
  exit 1
fi
test ! -e "$deployment/runtime/protected"
node_input 20 | docker exec -i "$container" node --no-warnings /code/scripts/hermes-dogfood-provision.mjs
pid=$(docker inspect -f '{{.State.Pid}}' "$container")
start_gateway() {
  docker exec "$container" node --no-warnings /code/scripts/hermes-dogfood.mjs serve > "$work/gateway.log" 2>&1 &
  for _ in {1..40}; do
    if "$deployment/manage" status | tail -1 | jq -e '.catalog[0].result == "succeeded"
      and .executionEvidence[0].validUntil > (now * 1000) and .dailySubmissionLimit == 20' >/dev/null; then return; fi
    sleep .25
  done
  tail -10 "$work/gateway.log" >&2
  "$deployment/manage" status | tail -1 | jq '{catalog, executionEvidence}' >&2
  exit 1
}
start_gateway
run_chat() {
  sudo -n nsenter --net="/proc/$pid/ns/net" -- runuser -u "$(id -un)" -- "$deployment/chat" "$@"
}
printf '%s\n' 'Draft an agenda for the planning meeting.' /quit | run_chat > "$work/turn-one.log" 2>&1
test "$(stat -c %a "$deployment/conversation.json")" = 600
printf '%s\n' 'Continue with the earlier agenda.' 'Use local_sum to total 2 and 5.' /quit | run_chat > "$work/turn-two.log" 2>&1
grep -Fq 'Resumed your saved conversation.' "$work/turn-two.log"
grep -Fq 'Hermes> 7' "$work/turn-two.log"
test "$(wc -l < "$deployment/runtime/submissions.log")" = 4
check_ledger() {
  "$deployment/manage" status | tail -1 | jq -e '.unsettled == 0 and
    ([.latest[] | select(.settlement == "measured" and .reportedUsd == "0")] | length) == 4' >/dev/null
}
check_ledger
docker stop -t 1 "$container" >/dev/null
"$deployment/manage" recover > "$work/recovery.log"
docker run --rm -d --name "$container" "${args[@]}" "$image" /fixture/provider.cjs >/dev/null
start_gateway
check_ledger
test "$(wc -l < "$deployment/runtime/submissions.log")" = 4
pid=$(docker inspect -f '{{.State.Pid}}' "$container") # the container was replaced for recovery
"$deployment/manage" automatic openrouter >/dev/null
printf '%s\n' 'Not approved yet.' /quit | run_chat --auto > "$work/auto-refused.log" 2>&1 && exit 1
grep -Fq 'Automatic selection is not approved.' "$work/auto-refused.log"
if "$deployment/manage" automatic openai --approve >/dev/null 2>&1; then
  echo 'An unprovisioned resource was approved.' >&2
  exit 1
fi
"$deployment/manage" automatic openrouter --approve >/dev/null
"$deployment/manage" status | tail -1 | jq -e '.automatic.next == "openrouter" and .resources[0].available
  and .resources[1].available == false' >/dev/null
printf '%s\n' 'Draft an agenda for the planning meeting.' /quit | run_chat --auto > "$work/auto-one.log" 2>&1
grep -Fq 'Selected: openrouter/nvidia/nemotron-3.5-lightning:free.' "$work/auto-one.log"
printf '%s\n' 'Continue with the earlier agenda.' /quit | run_chat --auto > "$work/auto-two.log" 2>&1
grep -Fq 'continuing with openrouter/' "$work/auto-two.log"
test "$(stat -c %a "$deployment/conversation-auto.json")" = 600
test "$(wc -l < "$deployment/runtime/submissions.log")" = 6
printf '%s\n' 'Verified: automatic selection only after approval, with the conversation kept on its resource.'
printf '%s\n' 'Verified: locked setup, mandatory cap, periodic discovery, persisted history, local tool, and restart with no replay.'
