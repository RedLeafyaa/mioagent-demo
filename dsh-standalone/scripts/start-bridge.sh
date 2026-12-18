#!/usr/bin/env bash
# dsh-standalone/scripts/start-bridge.sh
#
# Convenience wrapper for the loopback-only bridge. All arguments are passed
# through to bridge.js (for example: --mode preview, --mode docker, --port 18791).
# The bridge itself does not read DSH configuration; the frozen exports below
# keep the wrapper consistent with the other dsh-standalone entry scripts.

set -euo pipefail

export DSH_HOME=/home/aoi/bishe/dockerdemo/dsh-standalone/.dsh-home
export DSH_TELEMETRY_MODE=DISABLED
export npm_config_cache=/home/aoi/bishe/dockerdemo/dsh-standalone/.npm-cache

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STANDALONE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
WORKSPACE_ROOT="$(cd "$STANDALONE_DIR/.." && pwd)"
RUNTIME_DIR="$STANDALONE_DIR/.dsh-runtime"
LOGS_DIR="$STANDALONE_DIR/logs"

# shellcheck source=./preflight-guard.sh
. "$SCRIPT_DIR/preflight-guard.sh"
preflight_guard "$STANDALONE_DIR" "$WORKSPACE_ROOT" "$DSH_HOME" "$npm_config_cache" "$RUNTIME_DIR" "$LOGS_DIR"

command -v node >/dev/null 2>&1 || { printf '[start-bridge] ERROR: 需要 Node.js\n' >&2; exit 1; }

if [ "$#" -eq 0 ]; then
  set -- --mode auto
fi

exec node "$STANDALONE_DIR/bridge/bridge.js" "$@"
