#!/bin/sh
# Emit a self-contained installer using scripts from the pinned application commit.
set -eu
export GIT_NO_REPLACE_OBJECTS=1
revision=${1:-}
[ "$#" -eq 1 ] && [ "${#revision}" -eq 40 ] || exit 1
case "$revision" in *[!0-9a-f]*) exit 1 ;; esac
[ "$(git rev-parse --verify "$revision^{commit}")" = "$revision" ] || exit 1
source_dir=scripts/developer-preview
work=$(mktemp -d)
trap 'unlink "$work/installer"; unlink "$work/secrets"; rmdir "$work"' 0
git show "$revision:$source_dir/install-native.sh" > "$work/installer"
git show "$revision:$source_dir/init-env.sh" > "$work/secrets"

awk -v revision="$revision" -v secrets="$work/secrets" '
  $0 == "release_revision=" {
    print "release_revision=" revision
    pin++
    next
  }
  /^generate_secrets\(\) \{ / {
    print "generate_secrets() {"
    print "    sh -s -- \"$1\" <<\047PIPOROUTER_INIT_ENV\047"
    while ((getline line < secrets) > 0) {
      if (line == "PIPOROUTER_INIT_ENV") exit 1
      print line
    }
    close(secrets)
    print "PIPOROUTER_INIT_ENV"
    print "}"
    helper++
    next
  }
  { print }
  END { if (pin != 1 || helper != 1) exit 1 }
' "$work/installer"
