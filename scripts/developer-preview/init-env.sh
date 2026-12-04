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
