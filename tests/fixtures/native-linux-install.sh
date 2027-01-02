#!/bin/sh
set -eu

service=piporouter-native.service
config=/etc/piporouter-native
data=/var/lib/piporouter-native-ci
port=24284
installer=website/public/releases/${PREVIEW_RELEASE:-0.1.0-preview.3}/install-native.sh
revision=$(sed -n 's/^release_revision=//p' "$installer")

trap 'sudo systemctl stop "$service" >/dev/null 2>&1 || true' EXIT
test "$(uname -m)" = "$EXPECTED_ARCH"
printf 'Host: %s\n' "$(uname -sm)"
sudo env PIPOROUTER_NATIVE_OFFLINE=1 PIPOROUTER_NATIVE_PORT="$port" PIPOROUTER_NATIVE_DATA_DIR="$data" \
    sh "$installer"
test "$(sudo cat /opt/piporouter-native/revision)" = "$revision"
test "$(systemctl show -p User --value "$service")" = piporouter-native
test "$(systemctl show -p Restart --value "$service")" = on-failure
test -n "$(systemctl show -p IPAddressDeny --value "$service")"
test "$(sudo stat -c '%a:%U' "$config/runtime.env")" = 600:root
test "$(sudo stat -c '%a:%U' "$data")" = 700:piporouter-native
test "$(ss -H -ltn "sport = :$port" | awk '{print $4}')" = "127.0.0.1:$port"

case ${PREVIEW_RELEASE:-} in
0.1.0-preview.[4567])
    (cd /opt/piporouter-native/app && sudo -u piporouter-native env PATH=/opt/piporouter-native/bin:/usr/bin:/bin sh -s)         < tests/fixtures/protected-gateway-package.sh
    ;;
esac
fixture=tests/fixtures/developer-preview-native.py
sudo env PREVIEW_RELEASE="${PREVIEW_RELEASE:-}" python3 "$fixture" "$config" "$port" initial
if sudo env PIPOROUTER_NATIVE_PORT=24285 sh "$installer"; then
    echo 'An existing native installation was overwritten.' >&2
    exit 1
fi
sudo systemctl restart "$service"
for check in $(seq 1 40); do
    if curl --noproxy '*' -fsS --max-time 1 "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then break; fi
    sleep 1
done
sudo env PREVIEW_RELEASE="${PREVIEW_RELEASE:-}" python3 "$fixture" "$config" "$port" restarted
if [ "${PREVIEW_RELEASE:-}" = 0.1.0-preview.7 ]; then
    python3 -B tests/fixtures/conventional-stores.py native "$data/db/data.sqlite"
fi
sudo -u piporouter-native /opt/piporouter-native/bin/node - "$data/db/data.sqlite" <<'NODE'
const assert = require("node:assert/strict");
const Database = require("/opt/piporouter-native/app/node_modules/better-sqlite3");
const db = new Database(process.argv[2], { readonly: true, fileMustExist: true });
assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
assert.deepEqual(db.pragma("foreign_key_check"), []);
assert.equal(db.prepare("SELECT count(*) AS count FROM inferenceAttempts").get().count, 0);
assert.equal(db.prepare("SELECT count(*) AS count FROM providerConnections").get().count, 0);
db.close();
console.log("SQLite integrity, foreign keys and zero inference attempts verified.");
NODE
