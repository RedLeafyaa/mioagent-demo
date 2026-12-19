#!/usr/bin/env bash
# dsh-standalone/scripts/install-dsh.sh
#
# Prepare an isolated DeepSeek Harness CLI for dsh-standalone.
#
# Isolation rules (frozen by CONTRACTS.md):
#   - DSH_HOME, telemetry and npm cache are forced to the workspace paths below.
#   - Reuse a dsh executable that actually supports `web` when possible.
#   - Otherwise install @deepseek-ai/dsh into the workspace-only .dsh-runtime
#     prefix with the workspace-only npm cache. Never install globally.
#   - Never read or write the host DSH config directory (~/.dsh).
#
# The script supports --mode preview|docker only as a hint for the next step;
# installation itself does not require Docker.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STANDALONE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
WORKSPACE_ROOT="$(cd "$STANDALONE_DIR/.." && pwd)"

# --- Frozen isolation environment: set and export before any dsh/npm call ---
# v72-dshupgrade: defaults are derived from this script's location instead of a
# hard-coded /home/aoi/... path; explicit env overrides are still honoured and
# then validated by the Pre-flight Guard (anything outside the frozen workspace
# is rejected). Existing usage with no env set is unchanged.
export DSH_HOME="${DSH_HOME:-$STANDALONE_DIR/.dsh-home}"
export DSH_TELEMETRY_MODE=DISABLED
export npm_config_cache="${npm_config_cache:-$STANDALONE_DIR/.npm-cache}"

RUNTIME_DIR="$STANDALONE_DIR/.dsh-runtime"
LOGS_DIR="$STANDALONE_DIR/logs"
NPM_SPEC="${DSH_NPM_SPEC:-@deepseek-ai/dsh@0.3.0-rc.3}"
MODE="preview"
SELECTED_DSH=""

usage() {
  cat <<'EOF'
用法: scripts/install-dsh.sh [--mode preview|docker] [--help]

行为:
  1. 优先复用支持 `dsh web` 的 DSH_BIN / 工作区 .dsh-runtime / PATH 中的 dsh；
  2. 都不支持时，只使用工作区 .npm-cache 和工作区 .dsh-runtime 前缀本地安装
     @deepseek-ai/dsh（默认 0.3.0-rc.3，可用 DSH_NPM_SPEC 指定版本），禁止全局安装；
  3. 强制 DSH_HOME=.dsh-home、DSH_TELEMETRY_MODE=DISABLED、npm_config_cache=.npm-cache；
  4. 不读取/写入宿主 ~/.dsh，不访问主项目。

环境变量:
  DSH_BIN         可选，指定一个支持 `dsh web` 的可执行文件
  DSH_NPM_SPEC    可选，默认 @deepseek-ai/dsh@0.3.0-rc.3（仅允许该包）
EOF
}

log() { printf '[install-dsh] %s\n' "$*"; }
warn() { printf '[install-dsh] WARN: %s\n' "$*" >&2; }
fail() { printf '[install-dsh] ERROR: %s\n' "$*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      [ "$#" -ge 2 ] || fail "--mode 需要一个参数（preview|docker）"
      MODE="$2"
      shift 2
      ;;
    --mode=*)
      MODE="${1#--mode=}"
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      fail "未知参数：$1（使用 --help 查看用法）"
      ;;
  esac
done

case "$MODE" in
  preview|docker|auto) ;;
  *) fail "--mode 只支持 preview 或 docker（收到 $MODE）" ;;
esac

case "$NPM_SPEC" in
  @deepseek-ai/dsh|@deepseek-ai/dsh@*) ;;
  *) fail "DSH_NPM_SPEC 只允许 @deepseek-ai/dsh 包（可带 @version）；收到 $NPM_SPEC" ;;
esac

# --- Pre-flight Guard -------------------------------------------------------
# shellcheck source=./preflight-guard.sh
. "$SCRIPT_DIR/preflight-guard.sh"
preflight_guard "$STANDALONE_DIR" "$WORKSPACE_ROOT" "$DSH_HOME" "$npm_config_cache" "$RUNTIME_DIR" "$LOGS_DIR"

command -v node >/dev/null 2>&1 || fail "需要 Node.js（建议 24.x；当前未找到 node）"
command -v timeout >/dev/null 2>&1 || fail "需要 coreutils timeout"
NODE_VERSION="$(node --version 2>/dev/null || true)"
NODE_MAJOR="${NODE_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
case "$NODE_MAJOR" in
  ''|*[!0-9]*) warn "无法识别 Node 版本：$NODE_VERSION" ;;
  *)
    if [ "$NODE_MAJOR" -lt 24 ]; then
      warn "当前 Node $NODE_VERSION 低于 @deepseek-ai/dsh 的推荐版本（24.x）；若 web 启动失败请升级 Node"
    fi
    ;;
esac

# A dsh executable is only accepted if `web --help` really works. This rejects
# the WSL desktop channel helper (it has no `web` command). Every probe runs
# with the isolated DSH_HOME and telemetry/cache environment.
dsh_supports_web() {
  local bin="$1"
  local output=""
  [ -x "$bin" ] || return 1
  output="$(timeout 20 env \
    DSH_HOME="$DSH_HOME" \
    DSH_TELEMETRY_MODE=DISABLED \
    npm_config_cache="$npm_config_cache" \
    "$bin" web --help 2>&1 || true)"
  case "$output" in
    *"--port"*) return 0 ;;
    *) return 1 ;;
  esac
}

try_candidate() {
  local bin="$1"
  local label="$2"
  if [ -n "$bin" ] && [ -x "$bin" ] && dsh_supports_web "$bin"; then
    SELECTED_DSH="$bin"
    log "复用支持 web 的 dsh（$label）：$bin"
    return 0
  fi
  return 1
}

# 1) Explicit DSH_BIN.
if [ -n "${DSH_BIN:-}" ]; then
  if [ ! -x "$DSH_BIN" ]; then
    warn "DSH_BIN 不可执行，已忽略：$DSH_BIN"
  elif ! try_candidate "$DSH_BIN" "DSH_BIN"; then
    warn "DSH_BIN 不支持 'dsh web'（可能只是桌面通道脚本），已忽略：$DSH_BIN"
  fi
fi

# 2) Workspace-local runtime (preferred over the host helper).
if [ -z "$SELECTED_DSH" ] && [ -x "$RUNTIME_DIR/node_modules/.bin/dsh" ]; then
  try_candidate "$RUNTIME_DIR/node_modules/.bin/dsh" "workspace .dsh-runtime" || true
fi

# 3) Existing dsh on PATH, only if it really supports web.
if [ -z "$SELECTED_DSH" ]; then
  SYSTEM_DSH="$(command -v dsh 2>/dev/null || true)"
  if [ -n "$SYSTEM_DSH" ]; then
    if ! try_candidate "$SYSTEM_DSH" "PATH"; then
      log "PATH 中的 dsh 不支持 'web'，不作为独立 DSH 运行时使用：$SYSTEM_DSH"
    fi
  fi
fi

mkdir -p "$DSH_HOME" "$npm_config_cache" "$RUNTIME_DIR" "$LOGS_DIR"
chmod 700 "$DSH_HOME" "$LOGS_DIR" 2>/dev/null || true

if [ -z "$SELECTED_DSH" ]; then
  command -v npm >/dev/null 2>&1 || fail "未找到支持 web 的 dsh，且 npm 不可用；无法本地安装 @deepseek-ai/dsh"

  # Isolate npm from every host config file. Both lower- and upper-case env
  # names are set because npm accepts both spellings.
  EMPTY_USER_NPMRC="$npm_config_cache/empty-user-npmrc"
  EMPTY_GLOBAL_NPMRC="$npm_config_cache/empty-global-npmrc"
  : > "$EMPTY_USER_NPMRC"
  : > "$EMPTY_GLOBAL_NPMRC"
  export npm_config_userconfig="$EMPTY_USER_NPMRC"
  export npm_config_globalconfig="$EMPTY_GLOBAL_NPMRC"
  export NPM_CONFIG_USERCONFIG="$EMPTY_USER_NPMRC"
  export NPM_CONFIG_GLOBALCONFIG="$EMPTY_GLOBAL_NPMRC"
  export npm_config_prefix="$RUNTIME_DIR"
  export NPM_CONFIG_PREFIX="$RUNTIME_DIR"
  export NPM_CONFIG_CACHE="$npm_config_cache"
  export npm_config_audit=false
  export NPM_CONFIG_AUDIT=false
  export npm_config_fund=false
  export NPM_CONFIG_FUND=false
  export npm_config_update_notifier=false
  export NPM_CONFIG_UPDATE_NOTIFIER=false
  export npm_config_progress=false
  export NPM_CONFIG_PROGRESS=false

  log "未找到支持 web 的 dsh；开始本地安装 $NPM_SPEC"
  log "安装前缀（仅工作区内）：$RUNTIME_DIR"
  log "npm 缓存（仅工作区内）：$npm_config_cache"
  log "npm user/global 配置已指向工作区空文件，不读取宿主 npm 配置"

  if ! npm install \
    --prefix "$RUNTIME_DIR" \
    --cache "$npm_config_cache" \
    --no-audit \
    --no-fund \
    --ignore-scripts \
    --save-exact \
    "$NPM_SPEC"; then
    fail "本地 npm 安装失败。请检查网络/registry 可用性；可重试本脚本，或设置 DSH_BIN 指向支持 'dsh web' 的可执行文件。未进行任何全局安装。"
  fi

  if [ ! -x "$RUNTIME_DIR/node_modules/.bin/dsh" ] || ! dsh_supports_web "$RUNTIME_DIR/node_modules/.bin/dsh"; then
    fail "安装结束但 $RUNTIME_DIR/node_modules/.bin/dsh 不可用或不支持 'dsh web'。请检查 Node 版本（@deepseek-ai/dsh 需要 Node ^24.22.3 或 >=26.13.1）与安装日志。"
  fi
  SELECTED_DSH="$RUNTIME_DIR/node_modules/.bin/dsh"
  log "本地安装完成：$SELECTED_DSH"
fi

[ -n "$SELECTED_DSH" ] || fail "未能定位 DSH 可执行文件"

log "DSH_HOME=$DSH_HOME（仅工作区独立目录；不读取宿主 ~/.dsh）"
log "DSH_TELEMETRY_MODE=$DSH_TELEMETRY_MODE"
log "npm_config_cache=$npm_config_cache"
log "DSH 可执行文件：$SELECTED_DSH"
log "Node：$NODE_VERSION"

if [ "$MODE" = "docker" ]; then
  if ! command -v docker >/dev/null 2>&1; then
    warn "当前未找到 docker 命令；start-dsh.sh --mode docker 会明确失败。可先使用 --mode preview。"
  elif ! docker info >/dev/null 2>&1; then
    warn "docker 命令存在但 daemon 不可用；start-dsh.sh --mode docker 会明确失败。可先使用 --mode preview。"
  fi
fi

log "完成。下一步：scripts/start-dsh.sh --mode preview"
log "注意：独立 Web 对话还需要在环境中设置 DEEPSEEK_API_KEY；启动/HTTP 探活不依赖模型密钥。"
