#!/usr/bin/env bash
# 构建 chrome-node 镜像（docker/chrome-node/Dockerfile）。
# 无 docker / daemon 不可用时真实报错并非零退出；本脚本不安装 docker、不联网安装依赖。
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
WORKSPACE_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
DOCKERFILE="$WORKSPACE_ROOT/docker/chrome-node/Dockerfile"
CONTEXT_DIR="$WORKSPACE_ROOT/docker/chrome-node"
IMAGE="${CHROME_NODE_IMAGE:-dockerdemo/chrome-node:latest}"
PLATFORM=""
NO_CACHE=0

usage() {
  cat <<'EOF'
用法: scripts/build-chrome-node.sh [--image IMAGE] [--platform PLATFORM] [--no-cache] [--help]

构建 chrome-node 镜像（上下文 docker/chrome-node）。

选项:
  -t, --image IMAGE        镜像名:标签（默认 $CHROME_NODE_IMAGE 或 dockerdemo/chrome-node:latest）
      --platform PLATFORM  传给 docker build --platform（默认按宿主架构；amd64 才装原生 Chrome）
      --no-cache           不使用构建缓存
  -h, --help               显示本帮助

退出码:
  0  构建成功
  2  未找到 docker 命令
  3  docker daemon 不可用
 64  用法错误
  其他 docker build 的失败码
EOF
}

log() { printf '[build-chrome-node] %s\n' "$*" >&2; }
err() { printf '[build-chrome-node] %s\n' "$*" >&2; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    -t|--image)
      if [ "$#" -lt 2 ]; then
        err "选项 $1 需要一个镜像名"
        exit 64
      fi
      IMAGE="$2"
      shift 2
      ;;
    --platform)
      if [ "$#" -lt 2 ]; then
        err "选项 $1 需要一个平台（如 linux/amd64）"
        exit 64
      fi
      PLATFORM="$2"
      shift 2
      ;;
    --no-cache)
      NO_CACHE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      err "未知参数: $1"
      usage >&2
      exit 64
      ;;
  esac
done

if [ -z "$IMAGE" ]; then
  err "镜像名不能为空"
  exit 64
fi
if [ ! -f "$DOCKERFILE" ]; then
  err "未找到 Dockerfile: $DOCKERFILE"
  exit 1
fi
if [ ! -d "$CONTEXT_DIR" ]; then
  err "未找到构建上下文目录: $CONTEXT_DIR"
  exit 1
fi

# 复用 check-docker.sh 的探测与退出码；--quiet 时它只在失败时输出。
rc=0
"$SCRIPT_DIR/check-docker.sh" --quiet || rc=$?
if [ "$rc" -ne 0 ]; then
  err "Docker 不可用（scripts/check-docker.sh 退出码 $rc），无法构建镜像。"
  err "本脚本不会安装或启动 Docker；请先安装 Docker Engine / Docker Desktop（WSL 集成）。"
  exit "$rc"
fi

cd "$WORKSPACE_ROOT"
build_cmd=(docker build -f "$DOCKERFILE" -t "$IMAGE")
if [ -n "$PLATFORM" ]; then
  build_cmd+=(--platform "$PLATFORM")
fi
if [ "$NO_CACHE" -eq 1 ]; then
  build_cmd+=(--no-cache)
fi
build_cmd+=("$CONTEXT_DIR")

log "执行: ${build_cmd[*]}"
"${build_cmd[@]}"

IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$IMAGE" 2>/dev/null || true)"
if [ -z "$IMAGE_ID" ]; then
  err "docker build 返回成功，但未能找到镜像 $IMAGE"
  exit 1
fi

log "构建完成: $IMAGE ($IMAGE_ID)"
