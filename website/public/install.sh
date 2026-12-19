#!/bin/sh
# PipoRouter Quick Install
set -eu

die() { printf 'PipoRouter: %s\n' "$*" >&2; exit 1; }

usage() {
    printf '%s\n' 'Usage: sh -s -- [--native | --help]' \
        'No arguments: install Docker Compose 0.1.0-preview.4.' \
        '--native: install Native Linux 0.1.0-preview.4.'
}

main() {
    case "$#:${1:-}" in
        0:)
            release=releases/0.1.0-preview.4/install.sh
            digest=d512f96a89f6a5af519f5eae3793a73e055f793a841fff1237cdd5afe3d635d6
            ;;
        1:--native)
            release=releases/0.1.0-preview.4/install-native.sh
            digest=e0d93325ff21e4928796657ffb3add24417b6fdd2f649aea3830fa52be36bccf
            ;;
        1:--help) usage; return ;;
        *) usage >&2; printf '%s\n' 'PipoRouter: invalid arguments.' >&2; exit 2 ;;
    esac

    umask 077
    for tool in curl sha256sum mktemp; do
        command -v "$tool" >/dev/null || die "Missing prerequisite: $tool"
    done
    temp=$(mktemp -d "${TMPDIR:-/tmp}/piporouter-install.XXXXXX") || die "Could not create a private temporary directory."
    payload="$temp/installer.sh"
    trap 'rm -f "$payload"; rmdir "$temp"' 0
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM

    curl --proto '=https' --tlsv1.2 -fsSL "https://piporouter.com/$release" -o "$payload" ||
        die "Could not download the versioned installer."
    printf '%s  %s\n' "$digest" "$payload" | sha256sum -c - >/dev/null ||
        die "Installer checksum mismatch."

    if [ "${1:-}" = --native ] && [ "$(id -u)" -ne 0 ]; then
        command -v sudo >/dev/null || die "The native installer requires sudo or a root shell."
        # sudo reads credentials from the controlling terminal, independent of this pipeline.
        sudo -- /bin/sh "$payload" </dev/null
    else
        sh "$payload" </dev/null
    fi
}

main "$@"
