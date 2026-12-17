#!/bin/sh
# Install the reviewed Compose distribution. The script and application may have different Git revisions.
set -eu
export GIT_NO_REPLACE_OBJECTS=1
umask 077
revision=33cd0deaee57ddce38d4dd6cb4200dedf20c0bb7
die() { printf '%s\n' "$*" >&2; exit 1; }

if [ "${1:-}" = "--native" ]; then
    shift
    native_script="$(dirname "$0")/scripts/developer-preview/install-native.sh"
    [ -f "$native_script" ] || die "Use --native from a verified PipoRouter checkout."
    exec sh "$native_script" "$@"
fi

platform_for() {
    case "$1" in
        Linux/x86_64|Linux/amd64|linux/x86_64|linux/amd64) echo linux/amd64 ;;
        Linux/aarch64|Linux/arm64|linux/aarch64|linux/arm64) echo linux/arm64 ;;
        *) return 1 ;;
    esac
}

host=$(uname -s)/$(uname -m)
platform=$(platform_for "$host") || die "Unsupported host: $host. Use Linux AMD64 (x86_64) or ARM64 (aarch64)."
for tool in git docker tar ss curl od tr mkdir chmod dirname sha256sum cut; do
    command -v "$tool" >/dev/null || die "Missing prerequisite: $tool"
done
endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
case ${DOCKER_HOST:-} in ""|unix://*) ;; *) die "Select a local Docker socket." ;; esac
case "$endpoint" in unix://*) ;; *) die "Select a local Docker socket." ;; esac
engine=$(docker info --format '{{.OSType}}/{{.Architecture}}') || die "Cannot inspect the local Docker Engine."
engine_platform=$(platform_for "$engine") || die "Unsupported Docker Engine: $engine. Use a local Linux AMD64 or ARM64 engine."
[ "$engine_platform" = "$platform" ] || die "Host ($platform) and local Docker Engine ($engine_platform) must use the same architecture."
docker buildx version >/dev/null
docker compose version >/dev/null

root=${PIPOROUTER_INSTALL_DIR:-"$HOME/.local/share/piporouter-preview"}
port=${PIPOROUTER_PORT:-20128}
case "$root" in /*) ;; *) die "Use an absolute installation directory." ;; esac
case "$port" in ''|0*|*[!0-9]*) die "Invalid port." ;; esac
[ "${#port}" -le 5 ] && [ "$port" -le 65535 ] || die "Invalid port."
mkdir -p "$(dirname "$root")"
parent=$(cd "$(dirname "$root")" && pwd -P)
root="$parent/${root##*/}"
[ -n "${root##*/}" ] || die "Use a new directory without a trailing slash."
suffix=$(printf '%s' "$root" | sha256sum | cut -c1-16)
project=piporouter-preview-$port-$suffix
listeners=$(ss -H -ltn "sport = :$port")
[ -z "$listeners" ] || die "Port already in use: $port"
volume=$(docker volume ls --format '{{.Name}}' --filter "name=^${project}_data$")
network=$(docker network ls --format '{{.Name}}' --filter "name=^${project}_default$")
[ -z "$volume$network" ] || die "Existing project volume or network. Inspect it before installing."
containers=$(docker ps -aq --filter "label=com.docker.compose.project=$project")
[ -z "$containers" ] || die "Compose project already in use."
images=$(docker image ls -q "$project-piporouter")
[ -z "$images" ] || die "Project image already exists."
case ${PIPOROUTER_OFFLINE_RUNTIME:-0} in 0|1) ;; *) die "Invalid offline runtime setting." ;; esac

mkdir -m 700 "$root" || die "Installation directory must be new. Existing installations use their manage script."
root=$(cd "$root" && pwd -P)
# Keep partial installations for diagnosis. An interrupted install never deletes a volume.
trap 'status=$?; if [ "$status" -ne 0 ]; then echo "Setup incomplete. Inspect the private installation directory before retrying." >&2; fi' 0
if [ -n "${PIPOROUTER_CHECKOUT:-}" ]; then
    repo=$PIPOROUTER_CHECKOUT
else
    repo="$root/checkpoint.git"
    git init -q --bare "$repo"
    git -C "$repo" fetch -q --depth=1 https://github.com/RealBrubru/piporouter.git "$revision"
fi
[ "$(git -C "$repo" rev-parse --verify "$revision^{commit}")" = "$revision" ] || die "Application checkpoint unavailable."
git -C "$repo" archive --format=tar --output="$root/source.tar" "$revision"
# Export public source modes inside the owner-only installation directory.
(umask 022; mkdir "$root/source"; tar -xf "$root/source.tar" -C "$root/source")
rm "$root/source.tar"
sh "$root/source/scripts/developer-preview/init-env.sh" "$root/runtime.env"
printf '%s\n' "$port" > "$root/port"
printf '%s\n' "$project" > "$root/project"
printf '%s\n' "$revision" > "$root/revision"
printf '%s\n' "$platform" > "$root/platform"
if [ "${PIPOROUTER_OFFLINE_RUNTIME:-0}" = 1 ]; then
    printf 'networks:\n  default:\n    internal: true\n' > "$root/internal.yaml"
fi
cat > "$root/manage" <<'MANAGE'
#!/bin/sh
set -eu
cd "$(dirname "$0")"
root=$(pwd -P)
PIPOROUTER_PORT=$(cat port)
PIPOROUTER_REVISION=$(cat revision)
PIPOROUTER_PLATFORM=$(cat platform)
export PIPOROUTER_PORT PIPOROUTER_REVISION PIPOROUTER_PLATFORM PIPOROUTER_ENV_FILE="$root/runtime.env"
if [ -f internal.yaml ]; then
    set -- -f "$root/internal.yaml" "$@"
fi
exec docker compose --env-file /dev/null -p "$(cat project)" -f "$root/source/compose.yaml" "$@"
MANAGE
chmod 700 "$root/manage"
"$root/manage" build
"$root/manage" up -d --wait --wait-timeout 180 --no-build
cid=$("$root/manage" ps -q piporouter)
[ "$(docker inspect --format '{{.State.Health.Status}}' "$cid")" = healthy ] || die "Healthcheck failed."
if [ -f "$root/internal.yaml" ]; then
    echo "PipoRouter passed its internal healthcheck on the isolated test network."
else
    curl --noproxy '*' -fsS --max-time 5 "http://127.0.0.1:$port/api/health" >/dev/null || die "Loopback HTTP healthcheck failed."
    echo "PipoRouter is healthy at http://127.0.0.1:$port"
fi
printf '%s\n' \
    "First login: open $root/runtime.env privately and use INITIAL_PASSWORD." \
    "SQLite: Docker volume ${project}_data, /app/data/db/data.sqlite." \
    "Management: run the manage script in $root with ps, stop, start or restart."
