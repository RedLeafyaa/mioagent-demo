#!/usr/bin/env bash
# Docker for dockerdemo — workspace-only rootless helper.
#
# Strategy:
#   A) If a working system Docker Engine is reachable (system socket or $DOCKER_HOST),
#      report it and exit 0.  No sudo, no host changes by this script.
#   B) Otherwise start the workspace-local "static Docker" daemon pair
#      (containerd + dockerd) inside a user+mount namespace with:
#        - whole /run bind-mounted to .local-docker/run/fakerun (for /run/docker/plugins)
#        - vfs storage, host networking, iptables off (no slirp4netns/fuse-overlayfs needed)
#        - no newuidmap/getsubids needed (single UID map 0 -> host uid)
#
# Known limitation (measured in this WSL2 Ubuntu 26.04 environment):
#   `docker info` succeeds, but `docker run` fails at container start because
#   cgroup v2 is not delegated with writable cgroup.procs to the plain user
#   namespace (runc: "unable to apply cgroup configuration").  Use option A
#   (system Docker Engine) for actually running containers.
#
# Usage:
#   scripts/install-rootless-docker.sh [start|stop|status|check]

set -uo pipefail

BASE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL="$BASE/.local-docker"
BIN="$LOCAL/bin"
RUN="$LOCAL/run"
LOGS="$LOCAL/logs"
SOCK="$RUN/docker.sock"
CTD_SOCK="$RUN/containerd.sock"
PIDFILE="$RUN/dockerd.pid"
FAKERUN="$RUN/fakerun"

mkdir -p "$RUN" "$LOGS" "$LOCAL/data" "$LOCAL/exec"

log() { printf '[rootless-docker] %s\n' "$*"; }
die() { printf '[rootless-docker] ERROR: %s\n' "$*" >&2; exit 1; }

need_bins() {
  local missing=0
  for b in "$BIN/docker" "$BIN/dockerd" "$BIN/containerd" "$BIN/runc" "$LOCAL/docker/docker-proxy"; do
    [ -x "$b" ] || { log "missing binary: $b"; missing=1; }
  done
  command -v unshare >/dev/null 2>&1 || { log "missing: unshare"; missing=1; }
  return "$missing"
}

# ---------- A) system Docker detection ----------
system_docker() {
  local d="${DOCKER_HOST:-}"
  local -a args=()
  if [ -n "$d" ]; then
    args=(-H "$d")
  elif [ -S /var/run/docker.sock ] && [ -r /var/run/docker.sock ] && \
       docker -H unix:///var/run/docker.sock info >/dev/null 2>&1; then
    args=(-H unix:///var/run/docker.sock)
  elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    args=()
  else
    return 1
  fi
  if docker "${args[@]}" info >/dev/null 2>&1; then
    printf '%s\n' "${args[*]}"
    return 0
  fi
  return 1
}

# ---------- B) workspace rootless ----------
write_configs() {
  mkdir -p "$FAKERUN/docker/plugins" "$FAKERUN/containerd" "$FAKERUN/cdi"
  cat > "$LOCAL/daemon.json" <<EOF
{
  "data-root": "$LOCAL/data",
  "exec-root": "$LOCAL/exec",
  "pidfile": "$PIDFILE",
  "storage-driver": "vfs",
  "iptables": false,
  "ip6tables": false,
  "bridge": "none",
  "ip-forward": false,
  "ip-masq": false,
  "userland-proxy-path": "$LOCAL/docker/docker-proxy",
  "containerd": "$CTD_SOCK",
  "group": "root"
}
EOF
  cat > "$LOCAL/containerd.toml" <<EOF
version = 3
root = "$LOCAL/data/containerd"
state = "$RUN/containerd"
[grpc]
  address = "$CTD_SOCK"
[plugins."io.containerd.cri.v1.runtime"]
  [plugins."io.containerd.cri.v1.runtime".containerd]
    snapshotter = "native"
EOF
  cat > "$LOCAL/ns-launch.sh" <<EOF
#!/usr/bin/env bash
set -eu
mkdir -p "$FAKERUN/docker/plugins" "$FAKERUN/containerd" "$FAKERUN/cdi"
mount --bind "$FAKERUN" /run
mkdir -p /run/docker/plugins /run/containerd /run/cdi
export HOME="\${HOME:-/home/aoi}" XDG_RUNTIME_DIR="$RUN"
export PATH="$BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
"$BIN/containerd" --config "$LOCAL/containerd.toml" >"$LOGS/containerd.log" 2>&1 &
CTD=\$!
trap 'kill \$CTD 2>/dev/null || true' EXIT
sleep 4
exec "$BIN/dockerd" -H "unix://$SOCK" --config-file="$LOCAL/daemon.json" >"$LOGS/dockerd.log" 2>&1
EOF
  chmod +x "$LOCAL/ns-launch.sh"
}

is_alive() {
  [ -S "$SOCK" ] || return 1
  "$BIN/docker" -H "unix://$SOCK" info >/dev/null 2>&1
}

do_start() {
  if args="$(system_docker)"; then
    log "system Docker Engine is available (docker ${args}). Use it for docker run."
    log "Example: docker ${args} run --rm hello-world"
    exit 0
  fi
  need_bins || die "workspace Docker binaries or unshare are missing; see README"
  if is_alive; then log "workspace rootless daemon already running: $SOCK"; exit 0; fi
  write_configs
  rm -f "$SOCK" "$CTD_SOCK" "$PIDFILE" 2>/dev/null || true
  nohup unshare -Urmn --propagation private "$LOCAL/ns-launch.sh" >>"$LOGS/launcher.log" 2>&1 &
  local n=0
  while [ "$n" -lt 120 ]; do
    if is_alive; then
      log "workspace rootless daemon is up: $SOCK"
      log "docker info OK. NOTE: docker run is blocked by cgroup v2 delegation in this environment; see README."
      exit 0
    fi
    n=$((n + 1)); sleep 1
  done
  log "daemon failed to become ready; last dockerd log lines:"
  tail -20 "$LOGS/dockerd.log" >&2 2>/dev/null || true
  die "see $LOGS for details"
}

do_stop() {
  local pids
  pids="$(pgrep -f "$BIN/(dockerd|containerd)" 2>/dev/null || true)"
  if [ -n "$pids" ]; then
    log "stopping workspace daemons: $pids"
    kill $pids 2>/dev/null || true
    sleep 2
    kill -9 $pids 2>/dev/null || true
  else
    log "no workspace daemon processes running"
  fi
  rm -f "$SOCK" "$CTD_SOCK" "$PIDFILE" 2>/dev/null || true
  log "stopped"
}

do_status() {
  if args="$(system_docker)"; then
    log "system Docker Engine: AVAILABLE (docker ${args})"
    docker ${args} info --format '  version={{.ServerVersion}} driver={{.Driver}} root={{.DockerRootDir}}' 2>/dev/null || true
  else
    log "system Docker Engine: NOT available without sudo / docker group"
  fi
  if is_alive; then
    log "workspace rootless daemon: RUNNING ($SOCK)"
    "$BIN/docker" -H "unix://$SOCK" info --format '  version={{.ServerVersion}} driver={{.Driver}} root={{.DockerRootDir}}' 2>/dev/null || true
  else
    log "workspace rootless daemon: STOPPED"
  fi
}

do_check() {
  if is_alive; then
    "$BIN/docker" -H "unix://$SOCK" info >/dev/null && { log "rootless docker info: PASS"; exit 0; }
  fi
  log "rootless docker info: FAIL (daemon not running)"
  exit 1
}

case "${1:-status}" in
  start)  do_start  ;;
  stop)   do_stop   ;;
  status) do_status ;;
  check)  do_check  ;;
  *) die "usage: $0 [start|stop|status|check]" ;;
esac
