#!/bin/sh
# PipoRouter Quick Install
set -eu

die() { printf 'PipoRouter: %s\n' "$*" >&2; exit 1; }

usage() {
    printf '%s\n' 'Usage: sh -s -- [--native | --help]' \
        'No arguments: install Docker Compose 0.1.0-preview.6.' \
        '--native: install Native Linux 0.1.0-preview.6.'
}

main() {
    case "$#:${1:-}" in
        0:)
            release=releases/0.1.0-preview.6/install.sh
            digest=bbdef01f16a70deefea2acdfcdd011b47319b5277ea3fc0cf9cc32b9ed2ecb71
            ;;
        1:--native)
            release=releases/0.1.0-preview.6/install-native.sh
            digest=aeccbb01a59fe2d4b8a542adb63f818bb3a802e5f5fec025685852f93bea0c19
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
