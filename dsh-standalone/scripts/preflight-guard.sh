#!/usr/bin/env bash
# Shared Pre-flight Guard for dsh-standalone entry scripts.
#
# Usage (after the entry script has set the frozen exports and computed paths):
#   source "$SCRIPT_DIR/preflight-guard.sh"
#   preflight_guard "$STANDALONE_DIR" "$WORKSPACE_ROOT" \
#     "$DSH_HOME" "$npm_config_cache" "$RUNTIME_DIR" "$LOGS_DIR"
#
# It refuses to run outside the frozen workspace, with a DSH_HOME that is not
# the isolated workspace .dsh-home, with a host ~/.dsh path, or with any write
# target outside the workspace. It never reads host DSH configuration.

guard_fail() {
  printf '[preflight-guard] ERROR: %s\n' "$*" >&2
  exit 1
}

preflight_guard() {
  local standalone_dir="${1:-}"
  local workspace_root="${2:-}"
  local dsh_home="${3:-}"
  local npm_cache="${4:-}"
  shift 4 || true

  # v72: derive the frozen workspace from this script's own location instead of
  # hardcoding a host path, so the guard is portable across checkouts.
  local script_dir expected_standalone expected_workspace expected_dsh_home expected_npm_cache
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  expected_standalone="$(cd "$script_dir/.." && pwd)"
  expected_workspace="$(cd "$expected_standalone/.." && pwd)"
  expected_dsh_home="$expected_standalone/.dsh-home"
  expected_npm_cache="$expected_standalone/.npm-cache"

  command -v realpath >/dev/null 2>&1 || guard_fail "需要 realpath（coreutils）"
  [ -n "$standalone_dir" ] || guard_fail "STANDALONE_DIR 未设置"
  [ -n "$workspace_root" ] || guard_fail "WORKSPACE_ROOT 未设置"
  [ -n "$dsh_home" ] || guard_fail "DSH_HOME 未设置"
  [ -n "$npm_cache" ] || guard_fail "npm_config_cache 未设置"

  local standalone_real workspace_real dsh_real npm_real
  standalone_real="$(realpath -m -- "$standalone_dir")" || guard_fail "无法解析 STANDALONE_DIR"
  workspace_real="$(realpath -m -- "$workspace_root")" || guard_fail "无法解析 WORKSPACE_ROOT"
  dsh_real="$(realpath -m -- "$dsh_home")" || guard_fail "无法解析 DSH_HOME"
  npm_real="$(realpath -m -- "$npm_cache")" || guard_fail "无法解析 npm_config_cache"

  [ "$standalone_real" = "$expected_standalone" ] || guard_fail "脚本必须位于冻结工作区 $expected_standalone（当前 $standalone_real）"
  [ "$workspace_real" = "$expected_workspace" ] || guard_fail "工作区必须是 $expected_workspace（当前 $workspace_real）"
  [ "$dsh_real" = "$expected_dsh_home" ] || guard_fail "DSH_HOME 必须固定为 $expected_dsh_home（当前 $dsh_real）"
  [ "$npm_real" = "$expected_npm_cache" ] || guard_fail "npm_config_cache 必须固定为 $expected_npm_cache（当前 $npm_real）"

  case "$dsh_real" in
    "$workspace_real"/*) ;;
    *) guard_fail "DSH_HOME 指向工作区外：$dsh_real" ;;
  esac
  [ "$dsh_real" != "/" ] || guard_fail "拒绝使用 / 作为 DSH_HOME"
  [ "${DSH_TELEMETRY_MODE:-}" = "DISABLED" ] || guard_fail "DSH_TELEMETRY_MODE 必须为 DISABLED"

  # Reject the host DSH config directory by path comparison only; do not read it.
  if [ -n "${HOME:-}" ]; then
    local home_norm="${HOME%/}"
    case "$dsh_real" in
      "$home_norm/.dsh"|"$home_norm/.dsh/"*) guard_fail "拒绝使用宿主 DSH 配置目录（~/.dsh）" ;;
    esac
    [ "$dsh_real" != "$home_norm" ] || guard_fail "DSH_HOME 不能等于 HOME"
  fi

  # Every write target must resolve inside the frozen workspace. realpath -m
  # resolves existing symlinks, so a .dsh-home symlink pointing at the host is
  # rejected above by the expected-path and host-path checks.
  local target target_real
  for target in "$dsh_home" "$npm_cache" "$@"; do
    [ -n "$target" ] || continue
    target_real="$(realpath -m -- "$target")" || guard_fail "无法解析目标路径：$target"
    case "$target_real" in
      "$workspace_real"/*) ;;
      *) guard_fail "拒绝写入工作区外：$target -> $target_real" ;;
    esac
  done

  export DSH_HOME="$expected_dsh_home"
  export DSH_TELEMETRY_MODE=DISABLED
  export npm_config_cache="$expected_npm_cache"
}
