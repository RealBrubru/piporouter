#!/usr/bin/env bash
# Installs a gateway with no resource and its optional Dashboard, over the systemd user manager and loopback only.
# Usage: dashboard-setup.sh {docker|native|none}: which PipoRouter is already on this computer.
# It contacts no provider and uses no credential.
set -euo pipefail
umask 077
source=${1:?}
repo=$(git rev-parse --show-toplevel)
commit=$(git -C "$repo" rev-parse HEAD)
work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/pipo-dashboard.XXXXXXXX")
root=$work/instance
name=pipo-dashboard-ci-$$
port=${PIPO_TEST_PORT:-24346}
dashboard=http://127.0.0.1:$((port + 2))
units=$HOME/.config/systemd/user
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
say() { printf 'Verified: %s\n' "$1"; }
cleanup() {
  status=$?
  if (( status != 0 )); then journalctl --user --no-pager -n 40 -u "$name-admin" -u "$name" >&2 || true; fi
  systemctl --user disable --now "$name-admin.service" "$name.service" >/dev/null 2>&1 || true
  rm -f -- "$units/$name.service" "$units/$name-admin.service"
  systemctl --user daemon-reload || true
  docker image rm "$name-admin:current" "$name-admin:previous" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

if [[ -n ${HERMES_TEST_SOURCE:-} ]]; then hermes=$HERMES_TEST_SOURCE python=${HERMES_TEST_PYTHON:?}
else
  hermes=$work/hermes
  git init -q "$hermes"
  git -C "$hermes" fetch -q --depth 1 https://github.com/NousResearch/hermes-agent.git bfc3c81caa2837c53baa6930c3c9a458b1c0acc0
  git -C "$hermes" checkout -q --detach FETCH_HEAD
  (cd "$hermes" && uv sync --frozen --no-dev --python 3.14)
  python=$hermes/.venv/bin/python
fi
image=()
[[ -z ${PIPO_DOGFOOD_TEST_IMAGE:-} ]] || image=(--image "$PIPO_DOGFOOD_TEST_IMAGE")
"$repo/scripts/hermes-dogfood/install" --root "$root" --hermes-source "$hermes" --hermes-python "$python" \
  --name "$name" --port "$port" "${image[@]}" > "$work/install.log"
systemctl --user daemon-reload
cd "$root"
before=$(sha256sum runtime/settings.json runtime/client.key)
container() { docker inspect --format "$1" "$name-admin"; }
connected() { for _ in {1..40}; do if ./manage dashboard status | grep -Fxq 'Gateway: connected'; then return; fi; sleep 1; done; return 1; }

# A busy port is refused before anything changes.
python3 -c 'import socket,sys,time; s=socket.create_server(("127.0.0.1", int(sys.argv[1]))); time.sleep(120)' "$((port + 2))" & holder=$!
sleep 1
if ./manage dashboard on > "$work/busy.log" 2>&1; then echo 'A busy port was accepted.' >&2; exit 1; fi
kill "$holder"; wait "$holder" 2>/dev/null || true
grep -Fq 'is in use' "$work/busy.log"
test ! -e admin
say 'a busy port changes nothing.'

./manage dashboard on | tee "$work/on.log"
case $source in
  docker) grep -Fq 'Using the PipoRouter image already on this computer.' "$work/on.log" ;;
  native)
    grep -Fq 'Using the PipoRouter installed in ' "$work/on.log"
    test "$(container '{{range .Mounts}}{{if eq .Destination "/app"}}{{.RW}}{{end}}{{end}}')" = false
    ;;
  none) grep -Fq "Building the Dashboard from the gateway's own source." "$work/on.log" ;;
  *) exit 2 ;;
esac
grep -Fq 'Gateway: not reachable.' "$work/on.log"
if grep -Fq "$(sed -n 's/^INITIAL_PASSWORD=//p' admin/runtime.env)" "$work/on.log"; then echo 'The password was printed.' >&2; exit 1; fi
test "$(stat -c %a admin admin/data admin/runtime.env runtime/control | sort -u | tr '\n' ' ')" = '600 700 '
test "$(container '{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.Privileged}} {{.HostConfig.CapDrop}} {{.Config.User}}')" = "none true false [ALL] $(id -u):$(id -g)"
if container '{{range .Mounts}}{{.Source}} {{end}}' | grep -Fq docker.sock; then exit 1; fi
test "$(ss -H -ltn "sport = :$((port + 2))" | awk '{print $4}')" = "127.0.0.1:$((port + 2))"
say "first setup ($source), private files, loopback only and no network."

./manage start
connected
python3 -B - "$dashboard" admin/runtime.env <<'PY'
import http.cookiejar, json, sys, urllib.error, urllib.request
base = sys.argv[1]
password = dict(line.rstrip("\n").split("=", 1) for line in open(sys.argv[2]))["INITIAL_PASSWORD"]
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
def call(path, body=None):
    headers = {"content-type": "application/json", "origin": base} if body is not None else {}
    request = urllib.request.Request(base + path, None if body is None else json.dumps(body).encode(), headers)
    try:
        with opener.open(request, timeout=30) as response: return response.status, response.read()
    except urllib.error.HTTPError as error: return error.code, error.read()
assert call("/api/budgets/resources")[0] == 401
assert call("/api/auth/login", {"password": "wrong"})[0] == 401
assert call("/api/auth/login", {"password": password})[0] == 200
status, body = call("/api/budgets/resources")
view = json.loads(body)
assert status == 200 and len(view["resources"]) == 3, body
assert not any(item["provisioned"] or item["available"] for item in view["resources"])
assert view["automatic"]["state"] != "approved" and view["automatic"]["next"] is None
assert call("/dashboard/budgets")[0] == 200
assert call("/api/budgets/summary")[0] == 200
assert call("/api/providers")[0] == 404
PY
say 'login required, three resources shown and none set up or approved.'

started=$(container '{{.Id}}')
secrets=$(sha256sum admin/runtime.env)
./manage dashboard on > "$work/again.log"
grep -Fxq 'Already up to date.' "$work/again.log"
test "$(container '{{.Id}}')" = "$started"
test "$(find backups -maxdepth 1 -name 'dashboard.*' | wc -l)" = 1
say 'a repeated command changes nothing.'

# The layout that was set up by hand: other scripts, no port or program file, and public settings in the private file.
systemctl --user stop "$name-admin.service"
printf '%s\n' '#!/bin/bash' 'exit 1' > admin/serve
rm admin/port admin/program
printf 'PIPOROUTER_PROTECTED_READ_DIR=/old\nDATA_DIR=/app/data\nPORT=1\n' >> admin/runtime.env
secrets=$(sha256sum admin/runtime.env)
touch admin/data/kept
./manage dashboard on > "$work/adopt.log"
connected
test -e admin/data/kept
test "$(sha256sum admin/runtime.env)" = "$secrets"
say 'an earlier manual setup is adopted with its login and data.'

# A Dashboard that cannot start leaves the previous one running.
good=$(sha256sum admin/serve admin/image admin/port "$units/$name-admin.service")
broken=source/scripts/hermes-dogfood/dashboard/serve
cp "$broken" "$work/serve"
printf '%s\n' '#!/bin/bash' 'exit 1' > "$broken"
if PIPO_DASHBOARD_WAIT=5 ./manage dashboard on > "$work/broken.log" 2>&1; then echo 'A broken Dashboard was accepted.' >&2; exit 1; fi
grep -Fq 'the previous state was restored' "$work/broken.log"
test "$(sha256sum admin/serve admin/image admin/port "$units/$name-admin.service")" = "$good"
connected
# The same when the command is interrupted halfway.
PIPO_DASHBOARD_WAIT=30 bash ./manage dashboard on > "$work/interrupted.log" 2>&1 & command=$!
for _ in {1..60}; do if cmp -s "$broken" admin/serve; then break; fi; sleep .25; done
cmp -s "$broken" admin/serve
kill -TERM "$command"
if wait "$command"; then echo 'An interrupted update reported success.' >&2; exit 1; fi
grep -Fq 'the previous state was restored' "$work/interrupted.log"
cp "$work/serve" "$broken"
test "$(sha256sum admin/serve admin/image admin/port "$units/$name-admin.service")" = "$good"
connected
say 'a failed or interrupted update restores the previous Dashboard.'

# A gateway restart and a killed Dashboard both recover without a command.
./manage restart
connected
docker kill "$name-admin" >/dev/null
sleep 2
connected
say 'it reconnects after a gateway restart and after its own process dies.'

./manage dashboard off >/dev/null
./manage dashboard status | grep -Fq 'Dashboard: off.'
test -z "$(ss -H -ltn "sport = :$((port + 2))")"
if docker container inspect "$name-admin" >/dev/null 2>&1; then exit 1; fi
systemctl --user is-active --quiet "$name.service"
test "$(sha256sum runtime/settings.json runtime/client.key)" = "$before"
for store in protected openai openai-credits; do test ! -e "runtime/$store"; done
say 'turned off, with the gateway running and no resource, limit or approval changed.'
