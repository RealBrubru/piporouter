#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"
folder=website/public/releases/0.1.0-preview.7
revision=$(sed -n 's/^revision=//p' "$folder/install.sh")
test "$revision" = "$(sed -n 's/^release_revision=//p' "$folder/install-native.sh")"
test "${#revision}" = 40
test "$(git rev-parse "$revision^{commit}")" = "$revision"
cmp install.sh "$folder/install.sh"
for name in install.sh install-native.sh; do
    sh -n "$folder/$name"
    read -r digest _ < "$folder/$name.sha256"
    grep -Fq "releases/0.1.0-preview.7/$name" website/public/install.sh
    grep -Fq "digest=$digest" website/public/install.sh
done
(cd website/public && sha256sum -c ../PUBLIC-ASSETS.sha256)
PREVIEW_RELEASE=0.1.0-preview.7 sh tests/fixtures/native-release-artifact.sh
# The published notes must be the ones of this release, in the workflow and in the file.
notes=docs/fork/RELEASE-PREVIEW-7.md
test "$(grep -o 'notes-file [^ ]*' .github/workflows/publish-preview-7.yml)" = "notes-file $notes"
case "$(head -n 1 "$notes")" in '# PipoRouter 0.1.0-preview.7 '*) ;; *) echo 'The release notes are from another version.' >&2; exit 1 ;; esac
test "$(git show "$revision:package.json" | sed -n 's/^  "version": "\(.*\)",/\1/p')" = 0.1.0-preview.7
