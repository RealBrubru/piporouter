#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"
folder=website/public/releases/0.1.0-preview.4
revision=$(sed -n 's/^revision=//p' "$folder/install.sh")
test "$revision" = "$(sed -n 's/^release_revision=//p' "$folder/install-native.sh")"
test "${#revision}" = 40
test "$(git rev-parse "$revision^{commit}")" = "$revision"
cmp install.sh "$folder/install.sh"
for name in install.sh install-native.sh; do
    sh -n "$folder/$name"
    read -r digest _ < "$folder/$name.sha256"
    grep -Fq "releases/0.1.0-preview.4/$name" website/public/install.sh
    grep -Fq "digest=$digest" website/public/install.sh
done
(cd website/public && sha256sum -c ../PUBLIC-ASSETS.sha256)
PREVIEW_RELEASE=0.1.0-preview.4 sh tests/fixtures/native-release-artifact.sh
