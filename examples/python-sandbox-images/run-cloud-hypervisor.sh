#!/usr/bin/env bash
set -euo pipefail
CONV_ID="${1:-conv_demo}"
SOCK_DIR="/tmp/mio-chv-${CONV_ID}"
mkdir -p "${SOCK_DIR}" "/tmp/mio-sessions/${CONV_ID}/files"
virtiofsd --socket-path="${SOCK_DIR}/fs.sock" --shared-dir="/tmp/mio-sessions/${CONV_ID}/files" --sandbox=none &
cloud-hypervisor \
  --kernel /var/lib/mio/hypervisor-fw \
  --disk path=/var/lib/mio/mio-py-rootfs.ext4,readonly=on \
  --cpus boot=1,max=2 \
  --memory size=512M,shared=on \
  --fs tag=workspace,socket="${SOCK_DIR}/fs.sock" \
  --vsock cid=3,socket="${SOCK_DIR}/vsock.sock"