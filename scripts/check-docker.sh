#!/usr/bin/env bash
# 检测 Docker CLI 与 daemon 是否可用（只读探测；不安装、不启动任何服务）。
# 退出码：0 可用；2 未找到 docker 命令；3 daemon 不可用；4 需要 compose 但缺失；64 用法错误。
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
WORKSPACE_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

usage() {
  cat <<'EOF'
用法: scripts/check-docker.sh [--quiet] [--require-compose] [--help]

检测 docker CLI 与 Docker daemon 是否可用（只读探测，不安装/不启动服务）。

选项:
  -q, --quiet            只输出错误；成功时不打印信息
      --require-compose  额外要求 docker compose 插件（或 docker-compose）存在，否则退出 4
  -h, --help             显示本帮助

退出码:
  0  docker 可用（带 --require-compose 时 compose 也可用）
  2  未找到 docker 命令
  3  找到 docker 命令但无法连接 daemon（未启动/权限不足）
  4  需要 compose 但未找到
 64  参数错误
EOF
}

QUIET=0
REQUIRE_COMPOSE=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -q|--quiet) QUIET=1 ;;
    --require-compose) REQUIRE_COMPOSE=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf '未知参数: %s\n\n' "$1" >&2
      usage >&2
      exit 64
      ;;
  esac
  shift
done

say() { if [ "$QUIET" -eq 0 ]; then printf '%s\n' "$*"; fi; }
err() { printf '[check-docker] %s\n' "$*" >&2; }

if ! command -v docker >/dev/null 2>&1; then
  err "未找到 docker 命令：当前环境无法构建/运行容器。"
  err "请先安装 Docker Engine（或 Docker Desktop 并启用 WSL 集成），然后重试。"
  exit 2
fi

DOCKER_BIN="$(command -v docker)"
say "工作区: $WORKSPACE_ROOT"
say "docker CLI: $DOCKER_BIN"

if ! timeout 15 docker info >/dev/null 2>&1; then
  err "docker CLI 存在，但无法连接 Docker daemon（未启动、权限不足或 socket 不可用）。"
  err "WSL 可尝试: sudo service docker start；并将当前用户加入 docker 组后重新登录。"
  exit 3
fi

DOCKER_VERSION="$(docker version --format '{{.Server.Version}}' 2>/dev/null || true)"
say "docker daemon: 可用${DOCKER_VERSION:+（Server ${DOCKER_VERSION}）}"

if docker compose version >/dev/null 2>&1; then
  COMPOSE_VERSION="$(docker compose version --short 2>/dev/null || true)"
  say "docker compose: 可用${COMPOSE_VERSION:+（${COMPOSE_VERSION}）}"
elif command -v docker-compose >/dev/null 2>&1; then
  say "docker compose: 使用独立 docker-compose（建议安装 compose v2 插件）"
else
  if [ "$REQUIRE_COMPOSE" -eq 1 ]; then
    err "未找到 docker compose 插件或 docker-compose 命令。"
    exit 4
  fi
  say "docker compose: 未检测到（未加 --require-compose，不影响本次检查）"
fi

say "结论：Docker 可用。"
exit 0
