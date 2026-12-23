#!/bin/sh
# PipoRouter Quick Install
set -eu

die() { printf 'PipoRouter: %s\n' "$*" >&2; exit 1; }

usage() {
    printf '%s\n' 'Usage: sh -s -- [--native | --help]' \
        'No arguments: install Docker Compose 0.1.0-preview.5.' \
        '--native: install Native Linux 0.1.0-preview.5.'
}

main() {
    case "$#:${1:-}" in
        0:)
            release=releases/0.1.0-preview.5/install.sh
            digest=5ed6cc9190653b5a2fa3866e0c48d884016c7728b79778d3f55e67e3ce94ec5e
            ;;
        1:--native)
            release=releases/0.1.0-preview.5/install-native.sh
            digest=abfa7df974313f8c17113b512ebb5e3675168307d03fa5fdb37e0e8f681ef752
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
