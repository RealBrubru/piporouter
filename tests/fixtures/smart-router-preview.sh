#!/usr/bin/env bash
set -euo pipefail
name=${1:-piporouter-budget-preview}
operation=${2:-refresh}
case "$name" in piporouter-budget-preview|piporouter-smart-router-validate) ;; *) exit 2 ;; esac
case "$operation" in refresh|fingerprint) ;; *) exit 2 ;; esac
test "$(docker inspect "$name" --format '{{.HostConfig.NetworkMode}} {{json .HostConfig.PortBindings}} {{.State.Running}}')" = 'none {} true'
docker exec -i "$name" node --no-warnings - "$operation" < "$(dirname "$0")/smart-router-preview.cjs"
