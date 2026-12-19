# mirror-gateway image (built with context ./mirror-gateway per docker-compose.yml).
# Zero npm dependencies: no npm install is needed. A new static docker CLI is
# bundled because Debian bookworm's docker.io 20.10 CLI cannot talk to Docker
# Engine 29 (API 1.44+): `docker info --format` fails with a nil pointer.
FROM node:24-bookworm-slim

COPY docker-cli /usr/local/bin/docker
RUN chmod 0755 /usr/local/bin/docker

# v68-portable: no /home/... paths are baked in. `node` is on PATH; the MCP
# browser patch gets its node path from MIRROR_NODE_BIN, which defaults to
# process.execPath (the same node running the gateway). The repo root inside
# the image is /app; gateway state and agent workspaces live under /data.
ENV NODE_ENV=production \
    MIRROR_ROOT=/app \
    MIRROR_DATA_DIR=/data \
    MIRROR_WORKSPACES_ROOT=/data/workspaces \
    MIRROR_HOST=0.0.0.0 \
    MIRROR_PORT=8790 \
    MIRROR_WEB_ROOT=/app/web \
    MIRROR_SERVE_WEB=1 \
    MIRROR_GATEWAY_IN_DOCKER=1

WORKDIR /app

# Build context is ./mirror-gateway. web/ is optional: compose may mount
# ./web:/app/web:ro; without it the API still starts (set MIRROR_SERVE_WEB=0).
COPY . /app/mirror-gateway/
RUN mkdir -p /app/web /data/workspaces

EXPOSE 8790

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.MIRROR_PORT || process.env.PORT || 8790) + '/api/mirror/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

STOPSIGNAL SIGTERM

# root is required to reach /var/run/docker.sock (mounted by compose).
CMD ["node", "mirror-gateway/server.js"]
