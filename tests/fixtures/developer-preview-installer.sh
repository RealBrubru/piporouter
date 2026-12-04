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
    "info --format") echo linux/aarch64 ;;
    "volume ls") if [ "$TEST_CASE" = volume ]; then echo piporouter-preview-28992_data; fi ;;
    "compose --env-file")
        case "$*" in
            *" build") [ "$TEST_CASE" != build ] || exit 51 ;;
            *" up -d"*) [ "$TEST_CASE" != start ] || exit 52 ;;
            *" ps -q"*) echo fixture ;;
        esac ;;
    "inspect --format") echo unhealthy ;;
esac
STUB
chmod +x "$temp/bin/uname" "$temp/bin/ss" "$temp/bin/docker"
shell=$(command -v sh)
for TEST_CASE in arch missing revision port directory volume build start health; do
    export TEST_CASE PIPOROUTER_INSTALL_DIR="$temp/$TEST_CASE"
    TEST_ARCH=aarch64
    export TEST_ARCH PIPOROUTER_CHECKOUT="$repo"
    expected=1
    case "$TEST_CASE" in
        arch) TEST_ARCH=x86_64 ;;
        missing) mv "$temp/bin/ss" "$temp/ss" ;;
        revision) git init -q --bare "$temp/empty.git"; PIPOROUTER_CHECKOUT="$temp/empty.git" ;;
        directory) mkdir "$PIPOROUTER_INSTALL_DIR"; echo sentinel > "$PIPOROUTER_INSTALL_DIR/keep" ;;
        build) expected=51 ;;
        start) expected=52 ;;
    esac
    status=0
    PATH="$temp/bin" "$shell" "$repo/install.sh" > "$temp/output" 2>&1 || status=$?
    [ "$status" -eq "$expected" ]
    if grep -q 'PipoRouter is healthy' "$temp/output"; then exit 1; fi
    case "$TEST_CASE" in
        missing) mv "$temp/ss" "$temp/bin/ss" ;;
        directory) [ "$(cat "$PIPOROUTER_INSTALL_DIR/keep")" = sentinel ] ;;
    esac
    echo "Passed: $TEST_CASE"
done
