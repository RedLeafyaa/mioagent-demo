#!/usr/bin/env bash
# dsh-standalone/scripts/start-dsh.sh
#
# Start the isolated DeepSeek Harness Web UI:
#   dsh web --port 13080 --host 127.0.0.1 --no-open
#
# Modes:
#   preview (default): start even when Docker is unavailable; no isolated
#                      browser containers are claimed by this script.
#   docker:            require a working Docker CLI + daemon first; fail clearly
#                      with guidance if unavailable.
#   auto:              resolve to docker only when `docker info` succeeds.
#
# The first `dsh web` run initializes the isolated web profile inside the
# workspace DSH_HOME. stdout is written to dsh-standalone/logs/dsh-web.log
# (mode 600); the one-time auth URL is printed to the terminal but never
# copied into any other log. This script never reads the host DSH config.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STANDALONE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
WORKSPACE_ROOT="$(cd "$STANDALONE_DIR/.." && pwd)"

# --- Frozen isolation environment: set and export before any dsh call ---
export DSH_HOME="$STANDALONE_DIR/.dsh-home"
export DSH_TELEMETRY_MODE=DISABLED
export npm_config_cache="$STANDALONE_DIR/.npm-cache"

RUNTIME_DIR="$STANDALONE_DIR/.dsh-runtime"
LOGS_DIR="$STANDALONE_DIR/logs"
LOG_FILE="$LOGS_DIR/dsh-web.log"
WEB_HOST="127.0.0.1"
WEB_PORT="13080"
START_TIMEOUT="${DSH_WEB_START_TIMEOUT_SEC:-60}"
MODE="preview"
SELECTED_DSH=""
DSH_PID=""

usage() {
  cat <<'EOF'
用法: scripts/start-dsh.sh [--mode preview|docker|auto] [--help]

  preview  默认。无 Docker 也可启动独立 DSH Web；不启动隔离浏览器。
  docker   先检查 docker 命令与 daemon，不可用则明确失败并给出指引。
  auto     仅在 `docker info` 成功时按 docker 处理，否则按 preview 处理。

固定参数:
  DSH_HOME=/home/aoi/bishe/dockerdemo/dsh-standalone/.dsh-home
  DSH_TELEMETRY_MODE=DISABLED
  npm_config_cache=/home/aoi/bishe/dockerdemo/dsh-standalone/.npm-cache
  dsh web --port 13080 --host 127.0.0.1 --no-open

日志: dsh-standalone/logs/dsh-web.log（权限 600；包含一次性认证 URL）
模型: 启动前加载 config/model.env（chmod 600；密钥不打印）并确保
      $DSH_HOME/cordis.patch.yml 存在（默认模型 deepseek-v4.1-flash）。
认证: 首次启动日志会打印带 token 的根 URL；脚本会在终端提示该 URL。
      独立 Web 对话需要 DEEPSEEK_API_KEY（由 config/model.env 提供）；
      启动/HTTP 探活不需要模型密钥。
EOF
}

log() { printf '[start-dsh] %s\n' "$*"; }
warn() { printf '[start-dsh] WARN: %s\n' "$*" >&2; }
fail() { printf '[start-dsh] ERROR: %s\n' "$*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      [ "$#" -ge 2 ] || fail "--mode 需要一个参数（preview|docker|auto）"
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
  *) fail "--mode 只支持 preview、docker 或 auto（收到 $MODE）" ;;
esac

# --- Pre-flight Guard -------------------------------------------------------
# shellcheck source=./preflight-guard.sh
. "$SCRIPT_DIR/preflight-guard.sh"
preflight_guard "$STANDALONE_DIR" "$WORKSPACE_ROOT" "$DSH_HOME" "$npm_config_cache" "$RUNTIME_DIR" "$LOGS_DIR"

command -v node >/dev/null 2>&1 || fail "需要 Node.js"
command -v timeout >/dev/null 2>&1 || fail "需要 coreutils timeout"

# --- Model environment (demo credential; never print values) ----------------
MODEL_ENV_FILE="$STANDALONE_DIR/config/model.env"
if [ -f "$MODEL_ENV_FILE" ]; then
  MODEL_ENV_REAL="$(realpath -m -- "$MODEL_ENV_FILE")"
  case "$MODEL_ENV_REAL" in
    "$WORKSPACE_ROOT"/*) ;;
    *) fail "拒绝使用工作区外的模型环境文件：$MODEL_ENV_FILE" ;;
  esac
  # Only the two known assignments, comments and blank lines are accepted.
  # This prevents sourcing arbitrary shell code from the file.
  if grep -vEq '^[[:space:]]*(#|$|DEEPSEEK_API_KEY=|DEEPSEEK_BASE_URL=)' "$MODEL_ENV_FILE"; then
    fail "config/model.env 含未知行；只允许 DEEPSEEK_API_KEY= / DEEPSEEK_BASE_URL= / 注释 / 空行"
  fi
  set -a
  # shellcheck disable=SC1090
  . "$MODEL_ENV_FILE"
  set +a
  export DEEPSEEK_API_KEY DEEPSEEK_BASE_URL
  log "已加载模型环境：$MODEL_ENV_FILE（密钥不打印）"
  MODEL_ENV_MODE="$(stat -c '%a' "$MODEL_ENV_FILE" 2>/dev/null || true)"
  case "$MODEL_ENV_MODE" in
    600|400) ;;
    *) warn "config/model.env 权限为 ${MODEL_ENV_MODE:-unknown}，建议 chmod 600" ;;
  esac
else
  warn "未找到 $MODEL_ENV_FILE；DEEPSEEK_API_KEY/DEEPSEEK_BASE_URL 将沿用当前环境"
fi

# --- Mode resolution / Docker gate -----------------------------------------
docker_available() {
  command -v docker >/dev/null 2>&1 || return 1
  timeout 10 docker info >/dev/null 2>&1 || return 1
  return 0
}

if [ "$MODE" = "auto" ]; then
  if docker_available; then
    MODE="docker"
    log "auto 模式：Docker 可用，按 docker 模式处理"
  else
    MODE="preview"
    log "auto 模式：Docker 不可用，按 preview 模式处理"
  fi
fi

if [ "$MODE" = "docker" ]; then
  if ! command -v docker >/dev/null 2>&1; then
    fail "docker 模式需要 Docker，但当前未找到 docker 命令。
  请安装 Docker Engine（WSL 内）或 Docker Desktop 并启用 WSL 集成，确认 \`docker info\` 成功。
  当前无 Docker 时可使用：scripts/start-dsh.sh --mode preview"
  fi
  if ! timeout 10 docker info >/dev/null 2>&1; then
    fail "docker 模式需要可用的 Docker daemon，但 \`docker info\` 失败。
  请启动 Docker 并确认 WSL 集成/权限；当前可使用：scripts/start-dsh.sh --mode preview"
  fi
  CHROME_IMAGE_CHECK="${CHROME_IMAGE:-dockerdemo/chrome-node:latest}"
  if ! timeout 10 docker image inspect "$CHROME_IMAGE_CHECK" >/dev/null 2>&1; then
    warn "Docker 可用，但镜像 $CHROME_IMAGE_CHECK 尚不存在；独立 DSH Web 仍会启动，bridge 创建任务时会明确返回 CHROME_IMAGE_UNAVAILABLE。"
  fi
fi

# --- Locate a DSH executable that really supports `web` ---------------------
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
    log "使用支持 web 的 dsh（$label）：$bin"
    return 0
  fi
  return 1
}

if [ -n "${DSH_BIN:-}" ]; then
  if [ ! -x "$DSH_BIN" ]; then
    warn "DSH_BIN 不可执行，已忽略：$DSH_BIN"
  elif ! try_candidate "$DSH_BIN" "DSH_BIN"; then
    warn "DSH_BIN 不支持 'dsh web'，已忽略：$DSH_BIN"
  fi
fi

# v72: prefer the active version pointer (written by scripts/update-dsh.mjs),
# then fall back to the legacy .dsh-runtime prefix.
if [ -z "$SELECTED_DSH" ] && [ -f "$STANDALONE_DIR/.dsh-runtime.json" ]; then
  POINTER_BIN="$(node -e "try{const fs=require('fs');const p=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));process.stdout.write(String(p.bin||''));}catch(e){}" "$STANDALONE_DIR/.dsh-runtime.json" 2>/dev/null || true)"
  if [ -n "$POINTER_BIN" ] && [ -x "$WORKSPACE_ROOT/$POINTER_BIN" ]; then
    try_candidate "$WORKSPACE_ROOT/$POINTER_BIN" "pointer runtime" || true
  fi
fi

if [ -z "$SELECTED_DSH" ] && [ -x "$RUNTIME_DIR/node_modules/.bin/dsh" ]; then
  try_candidate "$RUNTIME_DIR/node_modules/.bin/dsh" "workspace .dsh-runtime" || true
fi

if [ -z "$SELECTED_DSH" ]; then
  SYSTEM_DSH="$(command -v dsh 2>/dev/null || true)"
  if [ -n "$SYSTEM_DSH" ]; then
    if ! try_candidate "$SYSTEM_DSH" "PATH"; then
      warn "PATH 中的 dsh 不支持 'web'（可能是桌面通道脚本），已忽略：$SYSTEM_DSH"
    fi
  fi
fi

if [ -z "$SELECTED_DSH" ]; then
  fail "未找到支持 'dsh web' 的 DSH 运行时。
  请先运行 scripts/install-dsh.sh：它会优先复用，必要时仅在工作区 .dsh-runtime 本地安装 @deepseek-ai/dsh。
  也可以设置 DSH_BIN 指向支持 web 的可执行文件。"
fi

# --- Workspace-only runtime dirs / log -------------------------------------
mkdir -p "$DSH_HOME" "$npm_config_cache" "$LOGS_DIR"
chmod 700 "$DSH_HOME" "$LOGS_DIR" 2>/dev/null || true
: > "$LOG_FILE"
chmod 600 "$LOG_FILE" 2>/dev/null || true
umask 077

# --- Home-level model patch ------------------------------------------------
# The patch adds the demo model catalog entry and makes deepseek-v4.1-flash the
# default model. It is home-level, not a host DSH configuration file.
MODEL_PATCH_FILE="$DSH_HOME/cordis.patch.yml"
MODEL_PATCH_EXAMPLE="$STANDALONE_DIR/config/cordis.patch.example.yml"
if [ ! -f "$MODEL_PATCH_FILE" ]; then
  if [ -f "$MODEL_PATCH_EXAMPLE" ]; then
    install -m 600 "$MODEL_PATCH_EXAMPLE" "$MODEL_PATCH_FILE"
    log "已从 config/cordis.patch.example.yml 初始化 home 级 cordis.patch.yml"
  else
    warn "未找到 $MODEL_PATCH_FILE 与 $MODEL_PATCH_EXAMPLE；默认模型可能仍为 deepseek-flash"
  fi
else
  log "home 级模型 patch：$MODEL_PATCH_FILE"
fi
if [ -f "$MODEL_PATCH_FILE" ] && ! grep -q 'deepseek-v4.1-flash' "$MODEL_PATCH_FILE"; then
  warn "$MODEL_PATCH_FILE 未包含 deepseek-v4.1-flash；请检查模型 patch"
fi

# Refuse to touch whatever is already listening on the frozen port. Never kill
# an unknown process: it may belong to the host or another agent.
port_in_use() {
  local host="$1"
  local port="$2"
  if (exec 3<>"/dev/tcp/$host/$port") 2>/dev/null; then
    return 0
  fi
  return 1
}

if port_in_use "$WEB_HOST" "$WEB_PORT"; then
  fail "端口 $WEB_HOST:$WEB_PORT 已被占用。为避免影响宿主或其他服务，不会自动结束占用进程；请先释放该端口。"
fi

if [ -z "${DEEPSEEK_API_KEY:-}" ]; then
  warn "未设置 DEEPSEEK_API_KEY：Web 界面可启动，但对话需要模型密钥；本脚本不会伪造模型可用性。"
fi

# --- Start dsh web, capture logs, wait for readiness ------------------------
log "启动独立 DSH Web：$SELECTED_DSH web --port $WEB_PORT --host $WEB_HOST --no-open"
log "模式：$MODE；DSH_HOME=$DSH_HOME；日志：$LOG_FILE"

(
  umask 077
  exec env \
    DSH_HOME="$DSH_HOME" \
    DSH_TELEMETRY_MODE=DISABLED \
    npm_config_cache="$npm_config_cache" \
    "$SELECTED_DSH" web --port "$WEB_PORT" --host "$WEB_HOST" --no-open
) >>"$LOG_FILE" 2>&1 &
DSH_PID=$!

cleanup() {
  local exit_code=$?
  trap - EXIT INT TERM
  if [ -n "${DSH_PID:-}" ] && kill -0 "$DSH_PID" 2>/dev/null; then
    kill -TERM "$DSH_PID" 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 "$DSH_PID" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$DSH_PID" 2>/dev/null; then
      kill -KILL "$DSH_PID" 2>/dev/null || true
    fi
  fi
  exit "$exit_code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

http_probe() {
  if command -v curl >/dev/null 2>&1; then
    local code=""
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "http://$WEB_HOST:$WEB_PORT/" 2>/dev/null || true)"
    [ -n "$code" ] && [ "$code" != "000" ]
  else
    node -e 'fetch("http://127.0.0.1:13080/",{redirect:"manual"}).then(r=>process.exit(r.status>0?0:1)).catch(()=>process.exit(1))' >/dev/null 2>&1
  fi
}

extract_auth_url() {
  grep -aoE 'http://127\.0\.0\.1:13080/\?token=[^[:space:]]+' "$LOG_FILE" 2>/dev/null | head -n 1 || true
}

redacted_log_tail() {
  sed -E 's/token=[^[:space:]]+/token=<redacted>/g' "$LOG_FILE" 2>/dev/null | tail -n 30 || true
}

READY=0
AUTH_URL=""
for _ in $(seq 1 $((START_TIMEOUT * 2))); do
  if ! kill -0 "$DSH_PID" 2>/dev/null; then
    set +e
    wait "$DSH_PID"
    EXIT_CODE=$?
    set -e
    printf '[start-dsh] ERROR: DSH Web 提前退出（exit=%s）。日志尾部（已脱敏）：\n' "$EXIT_CODE" >&2
    redacted_log_tail >&2
    exit 1
  fi
  if http_probe; then
    READY=1
    break
  fi
  if [ -z "$AUTH_URL" ]; then
    AUTH_URL="$(extract_auth_url)"
  fi
  sleep 0.5
done

if [ "$READY" -ne 1 ]; then
  printf '[start-dsh] ERROR: DSH Web 在 %s 秒内没有监听 %s:%s。日志尾部（已脱敏）：\n' "$START_TIMEOUT" "$WEB_HOST" "$WEB_PORT" >&2
  redacted_log_tail >&2
  exit 1
fi

if [ -z "$AUTH_URL" ]; then
  # The HTTP listener can become ready a moment before the CLI prints its
  # one-time auth URL. Wait briefly for the log line instead of claiming it is
  # absent.
  for _ in $(seq 1 40); do
    AUTH_URL="$(extract_auth_url)"
    [ -n "$AUTH_URL" ] && break
    sleep 0.25
  done
fi

log "独立 DSH Web 已监听 http://$WEB_HOST:$WEB_PORT（PID $DSH_PID）"
log "模式：$MODE；DSH_HOME=$DSH_HOME"
log "日志文件（权限 600，包含一次性认证 URL）：$LOG_FILE"
if [ -n "$AUTH_URL" ]; then
  printf '[start-dsh] 首次访问认证 URL（一次性 token，仅本次启动；请勿分享或写入共享日志）：\n'
  printf '%s\n' "$AUTH_URL"
else
  log "已监听，但日志中暂未找到带 token 的认证 URL；请查看 $LOG_FILE（权限 600）。"
fi
if [ -z "${DEEPSEEK_API_KEY:-}" ]; then
  warn "DEEPSEEK_API_KEY 未设置：界面可打开，但对话需要模型密钥。"
fi

set +e
wait "$DSH_PID"
EXIT_CODE=$?
set -e
log "DSH Web 已退出（exit=$EXIT_CODE）"
exit "$EXIT_CODE"
