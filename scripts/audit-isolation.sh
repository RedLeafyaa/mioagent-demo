#!/usr/bin/env bash
# scripts/audit-isolation.sh
#
# Static and runtime isolation audit for the dockerdemo workspace.
# It only reads workspace files (never the host DSH directory), never starts or
# stops services, and never kills processes. Any failure is reported and the
# script exits non-zero; it is safe to run after the smoke/e2e tests.

set -euo pipefail

export DSH_HOME=/home/aoi/bishe/dockerdemo/dsh-standalone/.dsh-home
export DSH_TELEMETRY_MODE=DISABLED
export npm_config_cache=/home/aoi/bishe/dockerdemo/dsh-standalone/.npm-cache

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
WORKSPACE_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
EXPECTED_WORKSPACE="/home/aoi/bishe/dockerdemo"

PASSES=0
FAILURES=0

pass() {
  PASSES=$((PASSES + 1))
  printf '[audit] PASS  %s\n' "$*"
}
fail() {
  FAILURES=$((FAILURES + 1))
  printf '[audit] FAIL  %s\n' "$*" >&2
}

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

residual_procs() {
  local pattern='dsh-standalone/bridge/bridge\.js|dsh-standalone/scripts/start-(dsh|bridge)\.sh|dsh-standalone/tests/run-e2e\.sh|scripts/smoke-test\.sh|dsh-standalone/\.dsh-runtime/.*dsh.*web|--port 13080'
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -af "$pattern" 2>/dev/null | awk -v self="$$" -v ppid="$PPID" '$1 != self && $1 != ppid' || true
  else
    ps -eo pid=,args= 2>/dev/null | awk -v self="$$" -v ppid="$PPID" '$1 != self && $1 != ppid' \
      | grep -E "$pattern" | grep -v 'grep -E' || true
  fi
}


# A live gateway on 8790 is acceptable only when it answers with a real
# local-chrome/docker runtime. Unknown occupants are reported, never killed.
gateway_ok() {
  local json mode browser
  json="$(curl -sS --max-time 5 http://127.0.0.1:8790/api/mirror/health 2>/dev/null || true)"
  [ -n "$json" ] || return 1
  mode="$(python3 -c 'import json,sys
try:
 d=json.load(sys.stdin); print(d.get("mode","") if isinstance(d,dict) else "")
except Exception: print("")' <<<"$json")"
  browser="$(python3 -c 'import json,sys
try:
 d=json.load(sys.stdin); print("true" if isinstance(d,dict) and d.get("browserAvailable") is True else "")
except Exception: print("")' <<<"$json")"
  [ -n "$mode" ] && [ "$mode" != local-fallback ] && [ "$browser" = "true" ]
}

main() {
  if [ "$WORKSPACE_ROOT" != "$EXPECTED_WORKSPACE" ]; then
    fail "脚本不在冻结工作区 ${EXPECTED_WORKSPACE}（当前 ${WORKSPACE_ROOT}）"
  else
    pass "脚本位于冻结工作区 ${EXPECTED_WORKSPACE}"
  fi

  # ------------------------------------------------------------------
  # Static file checks (Python only reads workspace text files; credential
  # files and runtime directories are skipped by name).
  # ------------------------------------------------------------------
  local static_output static_rc
  set +e
  static_output="$(python3 - "$WORKSPACE_ROOT" <<'PY'
import json
import os
import re
import stat
import sys

root = os.path.abspath(sys.argv[1])
workspace_prefix = "/home/aoi/" + "bishe/"
workspace_name = "dockerdemo"
expected_workspace = "/home/aoi/bishe/dockerdemo"
expected_dsh_home = expected_workspace + "/dsh-standalone/.dsh-home"
expected_npm_cache = expected_workspace + "/dsh-standalone/.npm-cache"
secret_prefix = "wb" + "k_"
host_display = "~/" + ".dsh"

base_skip_dirs = {
    ".git",
    "node_modules",
    ".npm-cache",
    ".dsh-runtime",
    ".dsh-home",
    ".lead-dsh-home",
    ".tmp-smoke",
    ".tmp-e2e",
    "__pycache__",
}
secret_files = {"model.env", ".lead-model-test.env"}


def is_secret(name):
    return name in secret_files or (name.endswith(".env") and not name.endswith(".env.example"))


def walk_files(include_logs=False, include_secrets=False):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [
            name
            for name in dirnames
            if name not in base_skip_dirs and (include_logs or name != "logs")
        ]
        for name in filenames:
            if not include_secrets and is_secret(name):
                continue
            yield os.path.join(dirpath, name)


def read_text(path):
    try:
        if os.path.getsize(path) > 2 * 1024 * 1024:
            return None
        with open(path, "rb") as handle:
            data = handle.read()
        if b"\x00" in data[:4096]:
            return None
        return data.decode("utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        return None


def rel(path):
    return os.path.relpath(path, root).replace(os.sep, "/")


def report(ok, message):
    print(("PASS|" if ok else "FAIL|") + message)


# 1. No reference to the main project or any sibling outside the workspace.
path_re = re.compile(re.escape(workspace_prefix) + r"([^/\s\"'`<>),;。，；：、）】」』]+)")
path_violations = []
path_scanned = 0
for path in walk_files():
    text = read_text(path)
    if text is None:
        continue
    path_scanned += 1
    for lineno, line in enumerate(text.splitlines(), 1):
        for match in path_re.finditer(line):
            segment = match.group(1).rstrip(".,;:。，；：、）】」』")
            if segment != workspace_name:
                path_violations.append(f"{rel(path)}:{lineno} -> {match.group(0)}")
report(
    not path_violations,
    "未发现工作区外/主项目路径引用"
    if not path_violations
    else "发现工作区外/主项目路径引用: " + "; ".join(path_violations[:20]),
)
if not path_violations:
    print(f"INFO|路径扫描覆盖 {path_scanned} 个文本文件")

# 2. No statements that write the host DSH directory. Comments and explicit
#    refusal checks/messages are allowed; this audit never reads that directory.
host_tokens = [
    "~/" + ".dsh",
    "$HOME/" + ".dsh",
    "${HOME}/" + ".dsh",
    "$home_norm/" + ".dsh",
]
write_verbs = re.compile(
    r"\b(?:mkdir|rm|cp|mv|touch|chmod|chown|ln|tee|install|sed\s+-i)\b|(?:^|[^0-9])>>?(?!&)"
)
host_write_violations = []
for path in walk_files():
    if not path.endswith(".sh"):
        continue
    text = read_text(path)
    if text is None:
        continue
    for lineno, line in enumerate(text.splitlines(), 1):
        stripped = line.lstrip()
        if stripped.startswith("#"):
            continue
        if not any(token in line for token in host_tokens):
            continue
        if any(word in line for word in ("guard_fail", "拒绝", "reject", "refuse")):
            continue
        if write_verbs.search(line) or re.match(
            r"^\s*(?:export\s+|local\s+)?DSH_HOME=", line
        ):
            host_write_violations.append(f"{rel(path)}:{lineno}")
report(
    not host_write_violations,
    f"未发现写宿主 {host_display} 的语句（仅允许拒绝检查/注释）"
    if not host_write_violations
    else f"发现疑似写宿主 {host_display} 的语句: " + "; ".join(host_write_violations[:20]),
)

# 3. DSH_HOME / DSH_TELEMETRY_MODE / npm_config_cache assignments are frozen.
assign_re = re.compile(
    r"^\s*(?:export\s+|local\s+)?(DSH_HOME|DSH_TELEMETRY_MODE|npm_config_cache)=([^\s#]+)"
)
env_violations = []
env_assignments = 0
for path in walk_files():
    if not path.endswith(".sh"):
        continue
    text = read_text(path)
    if text is None:
        continue
    for lineno, line in enumerate(text.splitlines(), 1):
        match = assign_re.match(line)
        if not match:
            continue
        env_assignments += 1
        name = match.group(1)
        value = match.group(2).strip().strip("\"'")
        if name == "DSH_TELEMETRY_MODE":
            if value != "DISABLED":
                env_violations.append(f"{rel(path)}:{lineno} {name}={value}")
        elif name == "DSH_HOME":
            if value == expected_dsh_home:
                continue
            # preflight-guard.sh computes the frozen path from variables and
            # enforces it with realpath before exporting; it is the shared guard.
            if value.startswith("$") and (
                expected_dsh_home in text or os.path.basename(path) == "preflight-guard.sh"
            ):
                continue
            env_violations.append(f"{rel(path)}:{lineno} {name}={value}")
        elif name == "npm_config_cache":
            if value == expected_npm_cache:
                continue
            if value.startswith("$") and (
                expected_npm_cache in text or os.path.basename(path) == "preflight-guard.sh"
            ):
                continue
            env_violations.append(f"{rel(path)}:{lineno} {name}={value}")
report(
    not env_violations,
    f"脚本隔离环境赋值固定正确（共 {env_assignments} 处赋值）"
    if not env_violations
    else "脚本隔离环境赋值不合规: " + "; ".join(env_violations[:20]),
)

# 4. Every entry script that uses DSH_HOME carries the three frozen exports.
#    preflight-guard.sh is the shared guard and enforces them at runtime.
frozen_lines = [
    "export DSH_HOME=" + expected_dsh_home,
    "export DSH_TELEMETRY_MODE=DISABLED",
    "export npm_config_cache=" + expected_npm_cache,
]
frozen_violations = []
frozen_checked = 0
for path in walk_files():
    if not path.endswith(".sh"):
        continue
    if os.path.basename(path) == "preflight-guard.sh":
        continue
    text = read_text(path)
    if text is None or "DSH_HOME" not in text:
        continue
    frozen_checked += 1
    missing = [line for line in frozen_lines if line not in text]
    if missing:
        frozen_violations.append(f"{rel(path)} 缺少: " + "; ".join(missing))
report(
    not frozen_violations,
    f"使用 DSH_HOME 的脚本均包含三条冻结 export（检查 {frozen_checked} 个脚本，preflight-guard 除外）"
    if not frozen_violations
    else "冻结 export 缺失: " + "; ".join(frozen_violations[:20]),
)

# 4b. The shared preflight guard must itself pin the frozen workspace paths.
guard_path = os.path.join(root, "dsh-standalone", "scripts", "preflight-guard.sh")
guard_text = read_text(guard_path) or ""
guard_expected = [
    'local expected_workspace="/home/aoi/bishe/dockerdemo"',
    'local expected_standalone="$expected_workspace/dsh-standalone"',
    'local expected_dsh_home="$expected_standalone/.dsh-home"',
    'local expected_npm_cache="$expected_standalone/.npm-cache"',
    'export DSH_HOME="$expected_dsh_home"',
    'export DSH_TELEMETRY_MODE=DISABLED',
    'export npm_config_cache="$expected_npm_cache"',
]
guard_missing = [item for item in guard_expected if item not in guard_text]
report(
    not guard_missing,
    "preflight-guard.sh 的冻结路径定义与导出正确"
    if not guard_missing
    else "preflight-guard.sh 缺少冻结路径定义: " + "; ".join(guard_missing),
)

# 5. No global npm install / global npm config writes in scripts.
npm_global_re = re.compile(
    r"\bnpm\s+(?:install|i|ci|config\s+set)\b[^\n]*(?:--global|\s-g(?:\s|$))"
)
npm_violations = []
for path in walk_files():
    if not path.endswith(".sh"):
        continue
    text = read_text(path)
    if text is None:
        continue
    for lineno, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith("#"):
            continue
        if npm_global_re.search(line):
            npm_violations.append(f"{rel(path)}:{lineno}")
report(
    not npm_violations,
    "脚本未使用 npm 全局安装/全局配置写入"
    if not npm_violations
    else "发现 npm 全局操作: " + "; ".join(npm_violations[:20]),
)

# 6. model.env exists with mode 600 (contents are never read or printed).
model_env = os.path.join(root, "dsh-standalone", "config", "model.env")
if not os.path.isfile(model_env):
    report(False, "dsh-standalone/config/model.env 不存在")
else:
    mode = stat.S_IMODE(os.stat(model_env).st_mode)
    report(mode == 0o600, f"dsh-standalone/config/model.env 权限为 {oct(mode)[2:]}（期望 600）")

# 7. model.env is ignored by .gitignore.
gitignore = os.path.join(root, "dsh-standalone", "config", ".gitignore")
ignored = False
if os.path.isfile(gitignore):
    with open(gitignore, encoding="utf-8") as handle:
        for line in handle:
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if stripped in ("model.env", "/model.env", "config/model.env"):
                ignored = True
                break
report(ignored, "model.env 已被 dsh-standalone/config/.gitignore 忽略")

# 8. The real key prefix must not appear in README/logs/other non-credential files.
secret_violations = []
secret_scanned = 0
for path in walk_files(include_logs=True):
    text = read_text(path)
    if text is None:
        continue
    secret_scanned += 1
    for lineno, line in enumerate(text.splitlines(), 1):
        if secret_prefix in line:
            secret_violations.append(f"{rel(path)}:{lineno}")
report(
    not secret_violations,
    f"未发现密钥前缀（扫描 {secret_scanned} 个非凭据文本文件，含 logs）"
    if not secret_violations
    else "发现密钥前缀（仅报告位置，不输出内容）: " + "; ".join(secret_violations[:20]),
)

# 9. The test case spec remains parseable and still has the three frozen ids.
cases_path = os.path.join(root, "dsh-standalone", "tests", "cases.json")
try:
    with open(cases_path, encoding="utf-8") as handle:
        cases = json.load(handle)
    ids = [item["id"] for item in cases["cases"]]
    ok = ids == ["macau-avengers5", "hk-kids-dining", "ny-marriott-xmas"]
    report(ok, "cases.json 可解析且包含三个冻结案例" if ok else f"cases.json 案例 id 不符合冻结列表: {ids}")
except Exception as exc:  # noqa: BLE001
    report(False, f"cases.json 解析失败: {exc}")
PY
)"
  static_rc=$?
  set -e

  if [ -z "$static_output" ]; then
    fail "静态审计没有输出（python3 rc=${static_rc}）"
  else
    local line status message
    while IFS='|' read -r status message; do
      case "$status" in
        PASS) pass "$message" ;;
        FAIL) fail "$message" ;;
        INFO) printf '[audit] INFO  %s\n' "$message" ;;
        "") ;;
        *) fail "无法解析的静态审计输出: ${status}|${message}" ;;
      esac
    done <<< "$static_output"
  fi
  if [ "$static_rc" -ne 0 ] && [ "$FAILURES" -eq 0 ]; then
    fail "静态审计脚本异常退出（rc=${static_rc}）"
  fi

  # ------------------------------------------------------------------
  # Shell syntax check.
  # ------------------------------------------------------------------
  local syntax_fail=0 syntax_count=0 file
  while IFS= read -r file; do
    syntax_count=$((syntax_count + 1))
    if ! bash -n "$file" 2>/dev/null; then
      fail "bash -n 失败: ${file#"$WORKSPACE_ROOT"/}"
      syntax_fail=1
    fi
  done < <(
    find "$WORKSPACE_ROOT" \
      \( -name .git -o -name node_modules -o -name .npm-cache -o -name .dsh-runtime -o -name .dsh-home -o -name .lead-dsh-home \) -prune -o \
      -type f -name '*.sh' -print
  )
  if [ "$syntax_fail" -eq 0 ]; then
    pass "所有 .sh 通过 bash -n（${syntax_count} 个）"
  fi

  # ------------------------------------------------------------------
  # Ports and residual project processes. Never kill anything here.
  # ------------------------------------------------------------------
  local port
  for port in 8790 18791 13080; do
    if port_in_use "$port"; then
      if [ "$port" = "8790" ] && gateway_ok; then
        pass "端口 8790 由健康的 local-chrome/docker gateway 占用（允许运行，不终止）"
      else
        fail "端口 ${port} 被未知进程占用（本审计不会终止任何进程，请人工确认占用者）"
      fi
    else
      pass "端口 ${port} 空闲"
    fi
  done

  local procs
  procs="$(residual_procs)"
  if [ -n "$procs" ]; then
    fail "发现本项目残留后台进程（未终止）: $(printf '%s' "$procs" | tr '\n' ';')"
  else
    pass "未发现本项目残留后台进程"
  fi

  printf '[audit] SUMMARY pass=%d fail=%d\n' "$PASSES" "$FAILURES"
  if [ "$FAILURES" -ne 0 ]; then
    printf '[audit] RESULT: FAIL\n' >&2
    exit 1
  fi
  printf '[audit] RESULT: PASS\n'
  exit 0
}

main "$@"
