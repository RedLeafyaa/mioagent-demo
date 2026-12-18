#!/usr/bin/env bash
# 冻结种子 Chrome profile：对其中 SQLite 数据库执行 PRAGMA wal_checkpoint(TRUNCATE);
# 使用 chrome-node 镜像内的 sqlite3（不依赖宿主 sqlite）；仅在 docker 可用时执行。
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
WORKSPACE_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
IMAGE="${CHROME_NODE_IMAGE:-dockerdemo/chrome-node:latest}"
SEED_DIR="${SEED_PROFILE_HOST_DIR:-$WORKSPACE_ROOT/docker/chrome-node/seed-profile}"

usage() {
  cat <<'EOF'
用法: scripts/seed-profile.sh [--image IMAGE] [--seed-dir DIR] [--help]

对种子 Chrome profile 里的 SQLite 数据库执行
  PRAGMA wal_checkpoint(TRUNCATE);
把 WAL 内容写回主库并截断 WAL，便于只读挂载进容器。

选项:
  --image IMAGE     chrome-node 镜像名（默认 $CHROME_NODE_IMAGE 或 dockerdemo/chrome-node:latest）
  --seed-dir DIR    种子 profile 目录（必须在工作区内；默认 docker/chrome-node/seed-profile）
  -h, --help        显示本帮助

退出码:
  0  成功（或没有需要冻结的 SQLite 文件）
  1  数据库冻结失败
  2  未找到 docker 命令
  3  docker daemon 不可用
  4  镜像不存在
  5  种子目录不合法（不存在、位于工作区外或就是工作区根）
 64  用法错误
EOF
}

log() { printf '[seed-profile] %s\n' "$*" >&2; }
warn() { printf '[seed-profile] WARN: %s\n' "$*" >&2; }
err() { printf '[seed-profile] ERROR: %s\n' "$*" >&2; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --image)
      if [ "$#" -lt 2 ]; then
        err "选项 $1 需要一个镜像名"
        exit 64
      fi
      IMAGE="$2"
      shift 2
      ;;
    --seed-dir)
      if [ "$#" -lt 2 ]; then
        err "选项 $1 需要一个目录"
        exit 64
      fi
      SEED_DIR="$2"
      shift 2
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

# 契约要求：仅在 docker 可用时执行。
rc=0
"$SCRIPT_DIR/check-docker.sh" --quiet || rc=$?
if [ "$rc" -ne 0 ]; then
  err "Docker 不可用（scripts/check-docker.sh 退出码 $rc），不执行冻结。"
  exit "$rc"
fi

# 相对路径按工作区根解析，然后做工作区边界校验（含符号链接解析）。
case "$SEED_DIR" in
  /*) ;;
  *) SEED_DIR="$WORKSPACE_ROOT/$SEED_DIR" ;;
esac
if [ ! -d "$SEED_DIR" ]; then
  err "种子目录不存在: $SEED_DIR"
  exit 5
fi
SEED_DIR="$(cd -- "$SEED_DIR" && pwd -P)"
if [ "$SEED_DIR" = "$WORKSPACE_ROOT" ]; then
  err "种子目录不能是工作区根目录: $SEED_DIR"
  exit 5
fi
case "$SEED_DIR/" in
  "${WORKSPACE_ROOT}/"*) ;;
  *)
    err "种子目录必须位于工作区内: $SEED_DIR"
    exit 5
    ;;
esac

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  err "镜像不存在: $IMAGE"
  err "请先运行 scripts/build-chrome-node.sh 构建 chrome-node 镜像。"
  exit 4
fi

# 只挑 Chrome 常见 SQLite 文件名/扩展名，再用文件头确认，避免误处理 LevelDB/缓存文件。
mapfile -d '' -t candidates < <(
  find "$SEED_DIR" -type f \( \
      -name 'Cookies' -o -name 'History' -o -name 'Login Data' -o -name 'Web Data' \
      -o -name 'Favicons' -o -name 'Top Sites' -o -name 'Shortcuts' \
      -o -name 'Network Action Predictor' -o -name 'Visited Links' \
      -o -name '*.sqlite' -o -name '*.sqlite3' -o -name '*.db' \
    \) -print0 2>/dev/null | sort -z
)

sqlite_files=()
for f in "${candidates[@]}"; do
  if [ "$(head -c 15 -- "$f" 2>/dev/null || true)" = "SQLite format 3" ]; then
    sqlite_files+=("$f")
  fi
done

if [ "${#sqlite_files[@]}" -eq 0 ]; then
  log "未发现 SQLite 数据库，无需冻结: $SEED_DIR"
  exit 0
fi

for db in "${sqlite_files[@]}"; do
  rel="${db#"$SEED_DIR"/}"
  log "wal_checkpoint(TRUNCATE): $rel"
  out=""
  if ! out="$(docker run --rm \
      --network none \
      --cap-drop ALL \
      --security-opt no-new-privileges:true \
      --user "$(id -u):$(id -g)" \
      --entrypoint /usr/bin/sqlite3 \
      -v "$SEED_DIR:/seed:rw" \
      "$IMAGE" "/seed/$rel" "PRAGMA wal_checkpoint(TRUNCATE);" 2>&1)"; then
    err "checkpoint 失败: $rel"
    printf '%s\n' "$out" >&2
    exit 1
  fi
  printf '  %s\n' "$out"
  busy="${out%%|*}"
  if [ "$busy" != "0" ]; then
    err "checkpoint 未完成（busy=${busy}）: $rel"
    exit 1
  fi
done

# TRUNCATE 后 WAL 应为零长度；删除它，并删除已无对应 WAL 的 -shm。
find "$SEED_DIR" -type f -name '*-wal' -size 0 -delete 2>/dev/null || true

remaining_wal="$(find "$SEED_DIR" -type f -name '*-wal' -size +0c -print -quit 2>/dev/null || true)"
if [ -n "$remaining_wal" ]; then
  err "仍存在非空 WAL，未完全冻结: ${remaining_wal#"$SEED_DIR"/}"
  exit 1
fi

while IFS= read -r -d '' shm; do
  wal="${shm%-shm}-wal"
  if [ ! -e "$wal" ]; then
    rm -f -- "$shm"
  fi
done < <(find "$SEED_DIR" -type f -name '*-shm' -print0 2>/dev/null)

seed_uid="$(stat -c '%u' "$SEED_DIR")"
if [ "$seed_uid" != "1000" ]; then
  warn "种子目录属主 UID=${seed_uid}，容器内 chrome 用户为 UID 1000。"
  warn "请确保文件对 UID 1000 可读（例如 chmod -R a+rX \"$SEED_DIR\"），否则克隆后 Chrome 可能无法读取。"
fi

log "完成：已冻结 ${#sqlite_files[@]} 个 SQLite 数据库（$SEED_DIR）"
