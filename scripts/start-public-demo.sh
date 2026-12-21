#!/usr/bin/env bash
# Start the public demo: gateway on 127.0.0.1:8790 + Cloudflare tunnel
# ingress agentdemo.mioai.cloud -> http://127.0.0.1:8790.
# Tunnel config lives outside the repo: ~/.cloudflared/config.yml
set -u
cd "$(dirname "$0")/.."

PORT="${MIRROR_PORT:-8790}"
ROOT="$(pwd)"
LOG="$ROOT/mirror-gateway/.tmp/v3-gateway.log"

if ss -ltn 2>/dev/null | grep -q ":${PORT} "; then
  echo "gateway already listening on :${PORT}"
else
  mkdir -p "$(dirname "$LOG")"
  (cd mirror-gateway && setsid nohup env \
    MIRROR_PORT="$PORT" MIRROR_HOST=127.0.0.1 BRIDGE_URL=off \
    MIRROR_FORCE_RUNTIME=local-chrome \
    MIRROR_TOKEN_SECRET="${MIRROR_TOKEN_SECRET:-dockerdemo-fixed-secret-2026}" \
    CHROME_PATH="${CHROME_PATH:-/home/aoi/chrome-install/opt/google/chrome/chrome}" \
    node server.js >> "$LOG" 2>&1 < /dev/null &)
  sleep 5
  echo "gateway started on :${PORT}"
fi

CF="${HOME}/.local/bin/cloudflared"
if pgrep -f "cloudflared tunnel" >/dev/null 2>&1; then
  echo "cloudflared tunnel already running"
else
  if [ ! -x "$CF" ]; then echo "cloudflared not found at $CF"; exit 1; fi
  (setsid nohup "$CF" tunnel --config "${HOME}/.cloudflared/config.yml" run \
    >> "${HOME}/.cloudflared/tunnel.log" 2>&1 < /dev/null &)
  sleep 8
  echo "cloudflared tunnel started"
fi

curl -sS --max-time 8 -o /dev/null -w "local health: %{http_code}\n" "http://127.0.0.1:${PORT}/api/mirror/health" || true
echo "public URL: https://agentdemo.mioai.cloud"
