#!/bin/sh
set -eu

repo=$(git rev-parse --show-toplevel)
public="$repo/website/public"
work=$(mktemp -d)
trap 'find "$work" -depth -delete' 0
mkdir "$work/bin" "$work/tmp"
export QUICK_FIXTURE_PUBLIC="$public" QUICK_FIXTURE_MARK="$work/trace" TMPDIR="$work/tmp"
shell=$(command -v sh)

cat > "$work/bin/curl" <<'STUB'
#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
    case "$1" in
        https://piporouter.com/releases/*) asset=${1#https://piporouter.com/} ;;
        -o) shift; output=$1 ;;
    esac
    shift
done
echo "download $asset" >> "$QUICK_FIXTURE_MARK"
if [ "$QUICK_FIXTURE_CASE" = interrupted ]; then
    head -c 150 "$QUICK_FIXTURE_PUBLIC/$asset" > "$output"
    exit 18
fi
cp "$QUICK_FIXTURE_PUBLIC/$asset" "$output"
if [ "$QUICK_FIXTURE_CASE" = tampered ]; then printf '\n# modified\n' >> "$output"; fi
STUB
cat > "$work/bin/sh" <<'STUB'
#!/bin/sh
set -eu
test "$(stat -c %a "$(dirname "$1")")" = 700
if IFS= read -r value; then exit 11; fi
printf 'shell %s\n' "$(sha256sum "$1" | cut -d ' ' -f 1)" >> "$QUICK_FIXTURE_MARK"
if [ "$QUICK_FIXTURE_CASE" = child_error ]; then exit 42; fi
STUB
cat > "$work/bin/sudo" <<'STUB'
#!/bin/sh
set -eu
test "$#" -eq 3 && test "$1" = -- && test "$2" = /bin/sh
echo sudo >> "$QUICK_FIXTURE_MARK"
sh "$3"
STUB
cat > "$work/bin/id" <<'STUB'
#!/bin/sh
echo "$QUICK_FIXTURE_UID"
STUB
chmod +x "$work"/bin/*
export PATH="$work/bin:$PATH"

docker="releases/${PREVIEW_RELEASE:-0.1.0-preview.2}/install.sh"
native="releases/${PREVIEW_RELEASE:-0.1.0-preview.3}/install-native.sh"
docker_digest=$(sha256sum "$public/$docker" | cut -d ' ' -f 1)
native_digest=$(sha256sum "$public/$native" | cut -d ' ' -f 1)
for QUICK_FIXTURE_CASE in docker native_root native_sudo tampered interrupted child_error invalid extra help; do
    export QUICK_FIXTURE_CASE QUICK_FIXTURE_UID=1000
    : > "$QUICK_FIXTURE_MARK"
    expected_code=0
    expected_trace=
    message=
    set --
    case "$QUICK_FIXTURE_CASE" in
        docker) expected_trace=$(printf 'download %s\nshell %s' "$docker" "$docker_digest") ;;
        native_root|native_sudo)
            set -- --native
            if [ "$QUICK_FIXTURE_CASE" = native_root ]; then
                QUICK_FIXTURE_UID=0
                expected_trace=$(printf 'download %s\nshell %s' "$native" "$native_digest")
            else
                expected_trace=$(printf 'download %s\nsudo\nshell %s' "$native" "$native_digest")
            fi
            ;;
        tampered)
            set -- --native
            expected_code=1; expected_trace="download $native"; message="Installer checksum mismatch."
            ;;
        interrupted) expected_code=1; expected_trace="download $docker"; message="Could not download" ;;
        child_error) expected_code=42; expected_trace=$(printf 'download %s\nshell %s' "$docker" "$docker_digest") ;;
        invalid) set -- --unknown; expected_code=2; message="invalid arguments" ;;
        extra) set -- --native --help; expected_code=2; message="invalid arguments" ;;
        help) set -- --help; message="Usage:" ;;
    esac
    status=0
    cat "$public/install.sh" | "$shell" -s -- "$@" > "$work/output" 2>&1 || status=$?
    [ "$status" -eq "$expected_code" ] || { cat "$work/output"; exit 1; }
    [ "$(cat "$QUICK_FIXTURE_MARK")" = "$expected_trace" ]
    [ -z "$(find "$TMPDIR" -mindepth 1 -print)" ]
    if [ -n "$message" ]; then grep -Fq "$message" "$work/output"; fi
    printf 'Passed: %s\n' "$QUICK_FIXTURE_CASE"
done
