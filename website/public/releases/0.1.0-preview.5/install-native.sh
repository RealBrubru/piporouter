#!/bin/sh
set -eu
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

die() { printf '%s\n' "$*" >&2; exit 1; }

release_revision=52579e672d15ee22c57e944d13c53f06fba11ff1
generate_secrets() {
    sh -s -- "$1" <<'PIPOROUTER_INIT_ENV'
#!/bin/sh
set -eu
if [ "$#" -ne 1 ]; then
  printf 'Usage: sh %s /absolute/path/to/private/runtime.env\n' "$0" >&2
  exit 1
fi
case "$1" in
  /*) ;;
  *) printf 'Use an absolute path outside the checkout.\n' >&2; exit 1 ;;
esac

umask 077
set -C
password=$(od -An -v -tx1 -N24 /dev/urandom | tr -d ' \n')
jwt_secret=$(od -An -v -tx1 -N32 /dev/urandom | tr -d ' \n')
[ "${#password}" -eq 48 ] && [ "${#jwt_secret}" -eq 64 ]
printf 'INITIAL_PASSWORD=%s\nJWT_SECRET=%s\n' "$password" "$jwt_secret" > "$1"
PIPOROUTER_INIT_ENV
}

if [ -n "$release_revision" ]; then
    [ "$#" -eq 0 ] || die "This versioned installer uses a fixed application checkpoint."
    revision=$release_revision
else
    [ "$#" -eq 1 ] || die "Pass the full Git SHA of the reviewed native Linux checkpoint."
    revision=$1
    [ -f "$(dirname "$0")/init-env.sh" ] || die "Use the installer and secret generator from the same verified checkout."
fi
[ "${#revision}" -eq 40 ] || die "Invalid Git checkpoint."
case "$revision" in *[!0-9a-f]*) die "Invalid Git checkpoint." ;; esac
[ "$(id -u)" -eq 0 ] || die "Run the verified local installer as root."
[ "$(uname -s)" = Linux ] || die "Native installation requires Linux."
# The system supplies the compiler, libraries and systemd. Do not install host packages here.
. /etc/os-release
case "$ID/$VERSION_ID" in debian/12|ubuntu/24.04) ;; *) die "Use Debian 12 or Ubuntu 24.04." ;; esac
[ "$(ps -p 1 -o comm=)" = systemd ] || die "Native installation requires systemd as PID 1."

node_version=22.23.5
case "$(uname -m)" in
  x86_64) arch=x64; node_hash=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8 ;;
  aarch64) arch=arm64; node_hash=2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09 ;;
  *) die "Use Linux AMD64 or ARM64." ;;
esac
for tool in git curl sha256sum tar xz python3 make g++ ss od tr systemctl systemd-analyze getent useradd runuser install; do
    command -v "$tool" >/dev/null || die "Missing prerequisite: $tool"
done

service=piporouter-native
prefix=/opt/$service
config=/etc/$service
unit=/etc/systemd/system/$service.service
data_dir=${PIPOROUTER_NATIVE_DATA_DIR:-/var/lib/$service}
port=${PIPOROUTER_NATIVE_PORT:-20128}
offline=${PIPOROUTER_NATIVE_OFFLINE:-0}
case "$data_dir" in /var/lib/*) ;; *) die "Use a new DATA_DIR directly under /var/lib." ;; esac
case "${data_dir#/var/lib/}" in ''|*[!a-zA-Z0-9_-]*) die "Use a new DATA_DIR directly under /var/lib." ;; esac
case "$port" in ''|0*|*[!0-9]*) die "Invalid port." ;; esac
[ "${#port}" -le 5 ] && [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || die "Invalid port."
case "$offline" in 0|1) ;; *) die "Invalid offline runtime setting." ;; esac
[ -z "$(ss -H -ltn "sport = :$port")" ] || die "Port already in use: $port"
for path in "$prefix" "$config" "$unit" "$data_dir"; do
    [ ! -e "$path" ] && [ ! -L "$path" ] || die "Existing installation path: $path"
done
if getent passwd "$service" >/dev/null || getent group "$service" >/dev/null ||
    [ "$(systemctl show -p LoadState --value "$service.service")" != not-found ]; then
    die "Existing service or account: $service"
fi

# Reserve the installation paths and keep the build separate from configuration and data.
mkdir -m 0755 "$prefix"
mkdir -m 0700 "$config" "$data_dir"
useradd --system --user-group --no-create-home --home-dir "$data_dir" --shell /usr/sbin/nologin "$service"
chown "$service:$service" "$data_dir"
work=$(mktemp -d "$prefix/.build.XXXXXX")
chown "$service:$service" "$work"
trap 'status=$?; if [ "$status" -ne 0 ]; then echo "Installation incomplete. Inspect the native service and reserved paths before retrying." >&2; fi' 0

runuser -u "$service" -- env -i HOME="$work" PATH=/usr/bin:/bin TMPDIR=/tmp GIT_NO_REPLACE_OBJECTS=1 \
    NEXT_TELEMETRY_DISABLED=1 sh -s -- "$work" "$revision" "$arch" "$node_version" "$node_hash" <<'BUILD'
set -eu
umask 022
cd "$1"
revision=$2
arch=$3
version=$4
digest=$5
archive="node-v$version-linux-$arch.tar.xz"
curl --proto '=https' --tlsv1.2 -fSsL "https://nodejs.org/dist/v$version/$archive" -o "$archive"
printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
mkdir node
tar --extract --xz --file "$archive" --strip-components=1 --directory node --no-same-owner
export PATH="$PWD/node/bin:$PATH"
test "$(node --version)" = "v$version"
test "$(node -p process.arch)" = "$arch"
test "$(npm --version)" = 10.9.9
node_root="$PWD/node"

git init --bare -q checkpoint.git
git -C checkpoint.git fetch --no-tags --depth=1 https://github.com/RealBrubru/piporouter.git "$revision"
test "$(git -C checkpoint.git rev-parse 'FETCH_HEAD^{commit}')" = "$revision"
git -C checkpoint.git archive --format=tar --output="$PWD/source.tar" "$revision"
mkdir source
tar -xf source.tar -C source
cd source
npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
(cd node_modules/better-sqlite3 &&
    node "$node_root/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js" rebuild --release --nodedir="$node_root" &&
    node -e 'const db = new (require("."))(":memory:"); if (db.pragma("integrity_check", { simple: true }) !== "ok") process.exit(1); db.close()')
npm run build

# Keep the same standalone runtime additions as the Docker preview image.
runtime=.next/standalone
cp -a open-sse "$runtime/"
mkdir -p "$runtime/src" "$runtime/node_modules"
cp -a src/mitm "$runtime/src/"
for package in next node-forge node-machine-id sql.js playwright-core wreq-js @wreq-js; do
    cp -a "node_modules/$package" "$runtime/node_modules/"
done
cp scripts/developer-preview/start.cjs "$runtime/"
test -f "$runtime/server.js" && test -f "$runtime/custom-server.js"
(cd "$runtime" && node -e 'const db = new (require("better-sqlite3"))(":memory:"); db.close()')
BUILD

# Copy only the verified runtime to root-owned paths. The service can write only its data.
install -d -m 0755 "$prefix/bin"
install -m 0755 "$work/node/bin/node" "$prefix/bin/node"
install -m 0644 "$work/node/LICENSE" "$prefix/NODE-LICENSE"
(umask 022; cp -R --no-preserve=all "$work/source/.next/standalone" "$prefix/app")
chmod -R a-s,go-w "$prefix/app"
generate_secrets "$config/runtime.env"
printf '%s\n' "$revision" > "$prefix/revision"
# The build account owns its temporary output. Clean up before starting the service.
runuser -u "$service" -- find "$work" -mindepth 1 -depth -delete
rmdir "$work"

set -C
cat > "$unit" <<UNIT
[Unit]
Description=PipoRouter Native Linux
After=network.target

[Service]
User=$service
Group=$service
WorkingDirectory=$prefix/app
EnvironmentFile=$config/runtime.env
Environment=HOSTNAME=127.0.0.1 PORT=$port DATA_DIR=$data_dir HOME=$data_dir NODE_ENV=production
Environment=PIPOROUTER_LOCKED_RUNTIME=1 NEXT_TELEMETRY_DISABLED=1 ENABLE_REQUEST_LOGS=false OBSERVABILITY_ENABLED=false
Environment=QUOTA_COLLECTOR_ENABLED=false ATTEMPT_REGISTRY_OPENAI_DIRECT=false MODEL_CATALOG_SYNC=off
ExecStart=$prefix/bin/node --require ./start.cjs custom-server.js
Restart=on-failure
RestartSec=3s
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$data_dir
CapabilityBoundingSet=
UNIT
if [ "$offline" = 1 ]; then
    printf 'IPAddressDeny=any\nIPAddressAllow=localhost\n' >> "$unit"
fi
printf '\n[Install]\nWantedBy=multi-user.target\n' >> "$unit"
chmod 0644 "$unit"
systemd-analyze verify "$unit"
systemctl daemon-reload
systemctl enable --now "$service.service"
for check in $(seq 1 90); do
    if curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then
        systemctl is-active "$service.service"
        printf '%s\n' "PipoRouter is healthy at http://127.0.0.1:$port" \
          "First login: read INITIAL_PASSWORD privately from $config/runtime.env." \
          "SQLite data: $data_dir" \
          "Management: systemctl {status|start|stop|restart} $service.service"
        exit 0
    fi
    sleep 2
done
die "Native healthcheck failed. Inspect systemctl status $service.service."
