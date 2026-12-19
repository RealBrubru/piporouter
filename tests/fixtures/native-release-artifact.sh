#!/bin/sh
set -eu
repo=$(git rev-parse --show-toplevel)
cd "$repo"
artifact=website/public/releases/${PREVIEW_RELEASE:-0.1.0-preview.3}/install-native.sh
revision=$(sed -n 's/^release_revision=//p' "$artifact")
work=$(mktemp -d)
trap 'unlink "$work/regenerated"; unlink "$work/copy"; rmdir "$work"' 0

sh -n "$artifact"
sh scripts/developer-preview/render-native-installer.sh "$revision" > "$work/regenerated"
cmp "$artifact" "$work/regenerated"
(cd "$(dirname "$artifact")" && sha256sum -c install-native.sh.sha256)

cp "$artifact" "$work/copy"
printf '\n# changed\n' >> "$work/copy"
expected=$(cut -d ' ' -f 1 "$artifact.sha256")
if printf '%s  %s\n' "$expected" "$work/copy" | sha256sum -c - >/dev/null 2>&1; then
    echo 'Modified installer unexpectedly matched the reviewed checksum.' >&2
    exit 1
fi
if result=$(sh "$artifact" "$revision" 2>&1); then
    echo 'Versioned installer unexpectedly accepted a revision argument.' >&2
    exit 1
fi
test "$result" = 'This versioned installer uses a fixed application checkpoint.'
printf '%s\n' 'Native installer reproduces from its pinned commit and rejects tampering and revision overrides.'
