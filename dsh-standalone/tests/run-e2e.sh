#!/usr/bin/env bash
# dsh-standalone/tests/run-e2e.sh — v2.0 dual-mode acceptance.
#
#   --mode preview  compatibility name for the local-chrome/docker real-machine
#                   path: runs scripts/smoke-test.sh (health/cases/session 201,
#                   real JPEG frames, navigate, control, DELETE cleanup,
#                   static assets) and prints a structured summary.
#   --mode docker   real Docker acceptance: runs scripts/check-docker.sh first.
#                   If Docker is unavailable (including permission denied), it
#                   prints "SKIP/FAIL: Docker unavailable" and exits non-zero;
#                   it never fake-passes. If Docker is available, it verifies
#                   gateway mode=docker and a real session/lease; real web
#                   results still require human/agent review.
#
# --mode preview never starts or kills a gateway it did not start; smoke-test
# reuses a healthy lead gateway. No DSH Web / bridge preview is started here.

set -euo pipefail

export DSH_HOME=/home/aoi/bishe/dockerdemo/dsh-standalone/.dsh-home
export DSH_TELEMETRY_MODE=DISABLED
export npm_config_cache=/home/aoi/bishe/dockerdemo/dsh-standalone/.npm-cache

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
WORKSPACE_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd -P)"

GATEWAY_HOST="127.0.0.1"
GATEWAY_PORT="8790"
BASE_URL="http://${GATEWAY_HOST}:${GATEWAY_PORT}"
CASES_FILE="$WORKSPACE_ROOT/dsh-standalone/tests/cases.json"
TMP_ROOT="$WORKSPACE_ROOT/dsh-standalone/tests/.tmp-e2e"

RUN_DIR=""
PASSES=0
FAILURES=0
MODE="preview"

usage() {
  cat <<'EOF'
用法: dsh-standalone/tests/run-e2e.sh --mode preview|docker [--help]

模式:
  preview  兼容名称；执行 v2.0 真机冒烟 scripts/smoke-test.sh：
           - health mode ∈ {local-chrome, docker}、browserAvailable=true
           - /api/cases 三案例与 cases.json 一致
           - POST /api/mirror/sessions 真实 201
           - WebSocket 真实 JPEG 帧（16B 头、SOI ffd8）
           - navigate / control(human->agent) / DELETE 真实进程与 Profile 清理
           - 静态页与资源 200
  docker   真实 Docker 验收：先跑 scripts/check-docker.sh；Docker 不可用时
           输出 "SKIP/FAIL: Docker unavailable" 并以非零退出（不假通过）；
           可用时校验 gateway mode=docker 与真实会话租约，网页结果由人工验收。

选项:
  --mode <preview|docker>   选择模式（默认 preview）
  --mode=<preview|docker>   同上
  -h, --help                显示本帮助

退出码: 0 通过；1 失败或 Docker 不可用；2 参数错误
EOF
}

log() { printf '[e2e] %s\n' "$*"; }
pass() {
  PASSES=$((PASSES + 1))
  printf '[e2e] PASS  %s\n' "$*"
}
fail() {
  FAILURES=$((FAILURES + 1))
  printf '[e2e] FAIL  %s\n' "$*" >&2
}

cleanup() {
  if [ -n "$RUN_DIR" ] && [ -d "$RUN_DIR" ]; then
    rm -rf -- "$RUN_DIR"
  fi
  RUN_DIR=""
  if [ -d "$TMP_ROOT" ]; then
    rmdir -- "$TMP_ROOT" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    if ss -ltn 2>/dev/null | awk 'NR > 1 { print $4 }' | grep -Eq "(^|[:.])${port}$"; then
      return 0
    fi
    return 1
  fi
  (exec 3<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null
}

run_preview() {
  log "模式: preview（v2.0 local-chrome/docker 真机路径）"
  log "步骤 1/2: 运行 scripts/smoke-test.sh（复用健康 gateway 或自启并清理）"
  local rc=0
  set +e
  bash "$WORKSPACE_ROOT/scripts/smoke-test.sh"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    fail "scripts/smoke-test.sh 失败（退出码 ${rc}）"
    return 1
  fi
  pass "scripts/smoke-test.sh 真机验收通过（真实 JPEG 帧/navigate/control/DELETE 清理）"

  log "步骤 2/2: 输出结构化摘要"
  printf '[e2e] COVERAGE mode=local-chrome|docker health/cases/session201/JPEG/navigate/control/DELETE/assets\n'
}

run_docker() {
  log "模式: docker（真实 Docker 验收）"
  log "步骤 1/4: 检查 Docker CLI 与 daemon"
  local rc=0
  set +e
  bash "$WORKSPACE_ROOT/scripts/check-docker.sh"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    printf '[e2e] SKIP/FAIL: Docker unavailable (scripts/check-docker.sh exit %s)\n' "$rc" >&2
    cat <<'EOF' >&2
[e2e] docker 模式未执行，退出码非零，不会假通过。
[e2e] 启用指引:
[e2e]   - 确认 `docker info` 当前用户可执行（WSL: sudo service docker start；将用户加入 docker 组后重新登录）；
[e2e]   - 若 Docker Hub 不可达，可使用可达镜像源拉取 chrome-node；
[e2e]   - 再执行: bash dsh-standalone/tests/run-e2e.sh --mode docker
EOF
    fail "Docker 不可用，docker 模式未执行"
    return 1
  fi
  pass "scripts/check-docker.sh 通过（Docker CLI/daemon 可用）"

  if port_in_use "$GATEWAY_PORT"; then
    local json mode
    json="$(curl -sS --max-time 5 "${BASE_URL}/api/mirror/health" 2>/dev/null || true)"
    mode="$(python3 -c 'import json,sys
try:
 d=json.load(sys.stdin); print(d.get("mode") if isinstance(d,dict) else "")
except Exception: print("")' <<<"$json")"
    if [ "$mode" != "docker" ]; then
      fail "端口 ${GATEWAY_PORT} 已有 gateway 但 health.mode=${mode:-unknown}（期望 docker）；不会终止他人进程"
      return 1
    fi
    pass "复用运行中 docker-mode gateway（${BASE_URL}）"
  else
    fail "端口 ${GATEWAY_PORT} 无 gateway；docker 模式需要由 lead/部署脚本先启动 docker-mode gateway（本脚本不越界替他人启动/关闭服务）"
    cat <<'EOF' >&2
[e2e] 请先以 docker 模式启动 gateway（例如由 docker-compose 或 lead 的启动脚本），
[e2e] 确认 GET /api/mirror/health 返回 mode=docker 后再运行本脚本。
EOF
    return 1
  fi

  mkdir -p "$TMP_ROOT"
  RUN_DIR="$(mktemp -d "$TMP_ROOT/run.XXXXXX")"

  log "步骤 2/4: 校验 health mode=docker 与三案例"
  if ! python3 - "$BASE_URL" <<'PY'
import json, sys, urllib.request
base = sys.argv[1].rstrip('/')
errors = []
try:
    with urllib.request.urlopen(base + '/api/mirror/health', timeout=10) as r:
        health = json.load(r)
    with urllib.request.urlopen(base + '/api/cases', timeout=10) as r:
        cases = json.load(r)
except Exception as exc:  # noqa: BLE001
    print(f'请求失败: {exc}')
    raise SystemExit(1)
if health.get('mode') != 'docker': errors.append(f"mode={health.get('mode')}")
if health.get('browserAvailable') is not True: errors.append('browserAvailable != true')
if health.get('dockerAvailable') is not True: errors.append('dockerAvailable != true')
ids = [c.get('id') for c in cases.get('cases', [])]
if ids != ['macau-avengers5', 'hk-kids-dining', 'ny-marriott-xmas']: errors.append(f'cases ids={ids}')
if errors:
    print('; '.join(errors)); raise SystemExit(1)
print('health mode=docker browserAvailable=true, cases=3')
PY
  then
    fail "docker-mode health/cases 校验失败"
    return 1
  fi
  pass "docker-mode health/cases 校验通过"

  log "步骤 3/4: 创建并清理真实 Docker 会话租约（POST/DELETE sessions）"
  local out
  if ! out="$(python3 - "$BASE_URL" <<'PY'
import json, sys, urllib.error, urllib.request
base = sys.argv[1].rstrip('/')

def request(method, path, token=None, body=None):
    headers = {'Accept': 'application/json'}
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    if token: headers['Authorization'] = 'Bearer ' + token
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read().decode('utf-8')
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode('utf-8', 'replace')
        try: body = json.loads(raw)
        except Exception: body = None
        return exc.code, body

status, data = request('POST', '/api/mirror/sessions', body={'viewport': {'width': 1280, 'height': 800}, 'quality': 'normal'})
if status != 201:
    print(f'POST sessions HTTP {status}: {data}'); raise SystemExit(1)
if not isinstance(data, dict) or data.get('runtime') != 'docker' or not data.get('sessionId') or not data.get('token'):
    print(f'bad session body: {data}'); raise SystemExit(1)
sid, token = data['sessionId'], data['token']
status, deleted = request('DELETE', f'/api/mirror/sessions/{sid}', token=token)
if status != 200:
    print(f'DELETE sessions HTTP {status}: {deleted}'); raise SystemExit(1)
print(json.dumps({'sessionId': sid, 'runtime': data.get('runtime'), 'createStatus': 201, 'deleteStatus': status}))
PY
)"; then
    fail "docker 会话租约创建/清理失败: ${out}"
    return 1
  fi
  pass "docker 会话租约创建并清理: ${out}"

  log "步骤 4/4: 真实网页结果验收说明"
  pass "docker 模式脚本级验收完成；真实票价/余票/房态由人工/agent 在隔离浏览器中确认，脚本不伪造"
}

main() {
  command -v python3 >/dev/null 2>&1 || { log "需要 python3 命令"; exit 1; }
  command -v curl >/dev/null 2>&1 || { log "需要 curl 命令"; exit 1; }
  if [ ! -f "$CASES_FILE" ]; then
    printf '[e2e] FAIL  缺少 %s\n' "$CASES_FILE" >&2
    exit 1
  fi

  local rc=0
  if [ "$MODE" = "preview" ]; then
    run_preview || rc=$?
  else
    run_docker || rc=$?
  fi

  cleanup
  printf '[e2e] SUMMARY mode=%s pass=%d fail=%d\n' "$MODE" "$PASSES" "$FAILURES"
  if [ "$rc" -ne 0 ] || [ "$FAILURES" -ne 0 ]; then
    printf '[e2e] RESULT: FAIL\n' >&2
    exit 1
  fi
  printf '[e2e] RESULT: PASS\n'
  exit 0
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      if [ "$#" -lt 2 ]; then printf '[e2e] --mode 需要参数\n' >&2; exit 2; fi
      MODE="$2"; shift 2 ;;
    --mode=*) MODE="${1#--mode=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) printf '[e2e] 未知参数: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$MODE" in
  preview|docker) ;;
  *) printf '[e2e] 不支持的 mode: %s（可选 preview/docker）\n' "$MODE" >&2; exit 2 ;;
esac

main "$@"
