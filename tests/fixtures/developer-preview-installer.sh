#!/bin/sh
# Exercise early refusals and Compose error propagation without a daemon or network.
set -eu
repo=$(git rev-parse --show-toplevel)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' 0
mkdir "$temp/bin"
export PIPOROUTER_CHECKOUT="$repo" PIPOROUTER_PORT=28992
for tool in curl sh sha256sum cut git tar od tr mkdir chmod dirname cat rm; do ln -s "$(command -v "$tool")" "$temp/bin/$tool"; done
cat > "$temp/bin/uname" <<'STUB'
#!/bin/sh
case "$1" in -s) echo Linux ;; -m) echo "${TEST_ARCH:-aarch64}" ;; esac
STUB
cat > "$temp/bin/ss" <<'STUB'
#!/bin/sh
if [ "$TEST_CASE" = port ]; then echo occupied; fi
STUB
cat > "$temp/bin/docker" <<'STUB'
#!/bin/sh
case "$1 $2" in
    "context inspect") echo unix:///var/run/docker.sock ;;
    "info --format") echo "$TEST_ENGINE" ;;
    "volume ls") if [ "$TEST_CASE" = volume ]; then echo piporouter-preview-28992_data; fi ;;
    "compose --env-file")
        case "$*" in
            *" build")
                case "$TEST_CASE" in arm64|amd64)
                    [ "$PIPOROUTER_PLATFORM" = "linux/$TEST_CASE" ] || exit 53
                    ;; build) exit 51 ;; esac
                ;;
            *" up -d"*) [ "$TEST_CASE" != start ] || exit 52 ;;
            *" ps -q"*) echo fixture ;;
        esac ;;
    "inspect --format") case "$TEST_CASE" in arm64|amd64) echo healthy ;; *) echo unhealthy ;; esac ;;
esac
STUB
chmod +x "$temp/bin/uname" "$temp/bin/ss" "$temp/bin/docker"
shell=$(command -v sh)
export PIPOROUTER_OFFLINE_RUNTIME=1
for TEST_CASE in arm64 amd64 arch-mismatch arch-unsupported missing revision port directory volume build start health; do
    export TEST_CASE PIPOROUTER_INSTALL_DIR="$temp/$TEST_CASE"
    TEST_ARCH=aarch64
    export TEST_ARCH TEST_ENGINE=linux/aarch64 PIPOROUTER_CHECKOUT="$repo"
    expected=1
    message=
    case "$TEST_CASE" in
        arm64) expected=0 ;;
        amd64) TEST_ARCH=x86_64; TEST_ENGINE=linux/x86_64; expected=0 ;;
        arch-mismatch)
            TEST_ARCH=x86_64
            message='Host (linux/amd64) and local Docker Engine (linux/arm64) must use the same architecture.'
            ;;
        arch-unsupported)
            TEST_ARCH=riscv64
            message='Unsupported host: Linux/riscv64. Use Linux AMD64 (x86_64) or ARM64 (aarch64).'
            ;;
        missing) mv "$temp/bin/ss" "$temp/ss" ;;
        revision) git init -q --bare "$temp/empty.git"; PIPOROUTER_CHECKOUT="$temp/empty.git" ;;
        directory) mkdir "$PIPOROUTER_INSTALL_DIR"; echo sentinel > "$PIPOROUTER_INSTALL_DIR/keep" ;;
        build) expected=51 ;;
        start) expected=52 ;;
    esac
    status=0
    PATH="$temp/bin" "$shell" "$repo/install.sh" > "$temp/output" 2>&1 || status=$?
    [ "$status" -eq "$expected" ]
    if [ "$expected" -eq 0 ]; then
        [ "$(cat "$PIPOROUTER_INSTALL_DIR/platform")" = "linux/$TEST_CASE" ]
        grep -Fx 'PipoRouter passed its internal healthcheck on the isolated test network.' "$temp/output"
    else
        if grep -q '^PipoRouter \(is healthy\|passed its internal healthcheck\)' "$temp/output"; then exit 1; fi
        if [ -n "$message" ]; then grep -Fx "$message" "$temp/output"; fi
    fi
    case "$TEST_CASE" in
        missing) mv "$temp/ss" "$temp/bin/ss" ;;
        directory) [ "$(cat "$PIPOROUTER_INSTALL_DIR/keep")" = sentinel ] ;;
    esac
    echo "Passed: $TEST_CASE"
done
