# mirror-gateway image (built with context ./mirror-gateway per docker-compose.yml).
# Zero npm dependencies: no npm install is needed. A new static docker CLI is
# bundled because Debian bookworm's docker.io 20.10 CLI cannot talk to Docker
# Engine 29 (API 1.44+): `docker info --format` fails with a nil pointer.
FROM node:24-bookworm-slim

COPY docker-cli /usr/local/bin/docker
RUN chmod 0755 /usr/local/bin/docker

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8790 \
    WEB_ROOT=/app/web \
    MIRROR_GATEWAY_IN_DOCKER=1

WORKDIR /app

# Build context is ./mirror-gateway. web/ is mounted at /app/web by compose.
COPY . /app/mirror-gateway/
RUN mkdir -p /app/web

EXPOSE 8790

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8790) + '/api/mirror/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

STOPSIGNAL SIGTERM

# root is required to reach /var/run/docker.sock (mounted by compose).
CMD ["node", "mirror-gateway/server.js"]
