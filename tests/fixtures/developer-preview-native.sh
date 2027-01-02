#!/usr/bin/env bash
# Run only on a disposable runner with a local Docker Engine.
set -euo pipefail
umask 077

arch=${PREVIEW_EXPECTED_ARCH:?Expected native runner architecture is required}
case "$arch" in amd64|arm64) ;; *) exit 2 ;; esac
repo=$(git rev-parse --show-toplevel)
work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/pipo-native.XXXXXXXX")
install_dir="$work/install"
port=20128
bridge="pipo-ci-$$"
firewall=()
memory_pid=
started=$SECONDS

cleanup() {
    local status=$?
    trap - EXIT
    if [[ -n "$memory_pid" ]]; then
        kill "$memory_pid" 2>/dev/null || true
        wait "$memory_pid" 2>/dev/null || true
    fi
    if [[ -x "$install_dir/manage" ]]; then
        "$install_dir/manage" down --volumes >/dev/null 2>&1 || status=1
    fi
    if (( ${#firewall[@]} )); then
        sudo -n iptables -D DOCKER-USER "${firewall[@]}" || status=1
    fi
    if [[ -s "$work/memory-kib" ]]; then
        awk 'NR==1 {base=$1} $1>peak {peak=$1}
            END {printf "Runner-wide used RAM baseline: %.0f MiB; sampled peak: %.0f MiB; increase: %.0f MiB\n", base/1024,peak/1024,(peak-base)/1024}' "$work/memory-kib"
    fi
    printf 'Total elapsed: %ds\n' "$((SECONDS-started))"
    # Remove only this run's disposable directory, including local test credentials.
    python3 -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$work"
    exit "$status"
}
trap cleanup EXIT

printf 'Host: %s\n' "$(uname -sm)"
docker info --format 'Docker Engine: {{.ServerVersion}}, {{.OSType}}/{{.Architecture}}'
docker compose version
docker buildx version
df -h "$work"
case "$(uname -m):$arch" in x86_64:amd64|aarch64:arm64) ;; *) exit 1 ;; esac

(
    while true; do
        awk '/^MemTotal:/{total=$2} /^MemAvailable:/{available=$2} END {print total-available}' /proc/meminfo
        sleep 1
    done
) > "$work/memory-kib" &
memory_pid=$!

# Build using the candidate installer. Its first startup runs on an internal bridge.
export PIPOROUTER_CHECKOUT="$repo" PIPOROUTER_INSTALL_DIR="$install_dir" PIPOROUTER_PORT="$port"
export PIPOROUTER_OFFLINE_RUNTIME=1
(cd "$repo/website/public" && sha256sum -c ../PUBLIC-ASSETS.sha256)
cmp "$repo/install.sh" "$repo/website/public/releases/${PREVIEW_RELEASE:-0.1.0-preview.2}/install.sh"
if ! sh "$repo/install.sh" > "$work/install.log" 2>&1; then
    # Build output before Compose starts the container comes from public inputs.
    awk '/^#[0-9]+ .* (RUN|ERROR|CANCELED)|failed to solve|Setup incomplete/' "$work/install.log" | tail -20 >&2
    exit 1
fi
printf 'Build and isolated installation: %ds\n' "$((SECONDS-started))"
test "$(cat "$install_dir/platform")" = "linux/$arch"
project=$(cat "$install_dir/project")
manage="$install_dir/manage"
test "$(docker network inspect "$project"_default --format '{{.Internal}}')" = true
test "$(stat -c %a "$install_dir/runtime.env")" = 600

# For a real host-loopback test, recreate on a disposable bridge that publishes
# ports. Install a scoped forwarding guard before that bridge or container starts.
"$manage" down
rule=(-i "$bridge" ! -o "$bridge" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP)
sudo -n iptables -I DOCKER-USER 1 "${rule[@]}"
firewall=("${rule[@]}")
cat > "$install_dir/internal.yaml" <<NET
networks:
  default:
    enable_ipv6: false
    driver_opts:
      com.docker.network.bridge.name: $bridge
NET
"$manage" up -d --wait --wait-timeout 180 --no-build
cid=$("$manage" ps -q piporouter)
test "$(docker port "$cid" 20128/tcp)" = "127.0.0.1:$port"
test "$(docker network inspect "$project"_default --format '{{.EnableIPv6}}')" = false
image=$(docker inspect "$cid" --format '{{.Image}}')
test "$(docker image inspect "$image" --format '{{.Architecture}}')" = "$arch"
test "$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" = "$(cat "$install_dir/revision")"
docker exec "$cid" node -e '
    const expected = { amd64: "x64", arm64: "arm64" }[process.argv[1]];
    if (process.arch !== expected) process.exit(1);
    console.log("Image runtime:", process.version, process.arch);
' "$arch"

check_runtime() {
    local phase=$1
    python3 "$repo/tests/fixtures/developer-preview-native.py" "$install_dir" "$port" "$phase"
    docker exec -e "PREVIEW_RELEASE=${PREVIEW_RELEASE:-}" "$cid" node --no-warnings -e '
        const db = new (require("node:sqlite").DatabaseSync)("/app/data/db/data.sqlite", {readOnly:true});
        const assert = require("node:assert/strict");
        assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
        assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
        assert.equal(db.prepare("SELECT value FROM _meta WHERE key = ?").get("schemaVersion").value, /preview\.[67]$/.test(process.env.PREVIEW_RELEASE) ? "7" : "6");
        assert.equal(db.prepare("SELECT count(*) AS n FROM inferenceAttempts").get().n, 0);
        assert.equal(db.prepare("SELECT count(*) AS n FROM providerConnections").get().n, 0);
        assert.equal(db.prepare("SELECT count(*) AS n FROM apiKeys WHERE name = ?").get("CI persistence fixture").n, 1);
        console.log("SQLite integrity, foreign keys, versioned schema, and isolated fixture verified.");
    '
}

if [[ ${PREVIEW_RELEASE:-} == 0.1.0-preview.[4567] ]]; then
    test "$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.version"}}')" = "$PREVIEW_RELEASE"
    docker exec -i "$cid" sh -s < "$repo/tests/fixtures/protected-gateway-package.sh"
fi
check_runtime initial
"$manage" restart
"$manage" up -d --wait --wait-timeout 180 --no-build
check_runtime restarted
if [[ ${PREVIEW_RELEASE:-} == 0.1.0-preview.7 ]]; then
    python3 -B "$repo/tests/fixtures/conventional-stores.py" docker "$(docker inspect --format '{{.Name}}' "$cid")"
fi
