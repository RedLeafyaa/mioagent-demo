"""L2: Single Resident Shared Public Curl Docker Sandbox (`mio-curl-sandbox`).

Architecture:
  - Runs ONE single resident, stateless, read-only, unprivileged Docker container
    shared by ALL users (never cloned per user or per request).
  - Zero host files mounted; zero user cookies/state; `--cap-drop=ALL`,
    `--security-opt=no-new-privileges:true`, `--read-only`, `--user 65534:65534`.
  - Listens ONLY on `127.0.0.1:<port>` and requires `X-Curl-Sandbox-Secret`.
  - Performs SSRF private/loopback/metadata IP blocking inside the container as
    defense-in-depth alongside `mcp_curl_server.py`.
"""

from __future__ import annotations

import asyncio
import os
import secrets
import shutil
from typing import Any

import httpx

_NODE_WORKER_JS = r"""
const http = require('node:http');
const dns = require('node:dns').promises;
const net = require('node:net');

const PORT = parseInt(process.env.PORT || '18799', 10);
const SECRET = process.env.CURL_SANDBOX_SECRET || '';
const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;

function isPrivateIp(ip) {
  if (!ip) return true;
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  const low = ip.toLowerCase();
  if (low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80:')) return true;
  return false;
}

async function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return [false, 'INVALID_URL']; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return [false, 'FORBIDDEN_SCHEME'];
  const host = (u.hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === 'metadata.google.internal') {
    return [false, 'BLOCKED_HOST'];
  }
  if (net.isIP(host)) {
    return isPrivateIp(host) ? [false, 'BLOCKED_IP'] : [true, ''];
  }
  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length) return [false, 'DNS_FAILED'];
    for (const a of addrs) {
      if (isPrivateIp(a.address)) return [false, `BLOCKED_RESOLVED_IP:${a.address}`];
    }
    return [true, ''];
  } catch {
    return [false, 'DNS_FAILED'];
  }
}

async function handleFetch(body) {
  let current = String(body.url || '').trim();
  const method = String(body.method || 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';
  const timeoutMs = Math.max(1000, Math.min(Number(body.timeoutMs || 10000), 15000));
  const headers = Object.assign({
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  }, (body.headers && typeof body.headers === 'object') ? body.headers : {});

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const [ok, reason] = await validateUrl(current);
    if (!ok) return { ok: false, error: hop === 0 ? 'URL_BLOCKED' : 'REDIRECT_BLOCKED', message: reason };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const resp = await fetch(current, { method, headers, redirect: 'manual', signal: ac.signal });
      clearTimeout(timer);
      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        const loc = resp.headers.get('location');
        if (!loc) return { ok: false, status: resp.status, url: current, contentType: '', text: '' };
        current = new URL(loc, current).toString();
        continue;
      }
      const ctype = resp.headers.get('content-type') || '';
      const buf = Buffer.from(await resp.arrayBuffer());
      const truncated = buf.length > MAX_BYTES;
      const slice = buf.subarray(0, MAX_BYTES);
      return {
        ok: resp.status < 400,
        status: resp.status,
        url: current,
        contentType: ctype,
        truncated,
        text: slice.toString('utf8'),
      };
    } catch (err) {
      clearTimeout(timer);
      return { ok: false, error: err && err.name === 'AbortError' ? 'FETCH_TIMEOUT' : 'FETCH_ERROR', message: String(err && err.message || err) };
    }
  }
  return { ok: false, error: 'TOO_MANY_REDIRECTS', message: 'Too many redirects' };
}

const srv = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true,"sandbox":"mio-curl-sandbox"}');
    return;
  }
  if (SECRET && req.headers['x-curl-sandbox-secret'] !== SECRET) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end('{"ok":false,"error":"FORBIDDEN"}');
    return;
  }
  if (req.method === 'POST' && req.url === '/fetch') {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 65536) req.destroy(); });
    req.on('end', async () => {
      try {
        const data = JSON.parse(raw || '{}');
        const out = await handleFetch(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'BAD_REQUEST', message: String(e) }));
      }
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(PORT, '0.0.0.0', () => console.log('CURL_SANDBOX_READY:' + PORT));
"""


class PublicCurlSandbox:
    """Manages the single resident shared public curl Docker container."""

    def __init__(
        self,
        *,
        container_name: str = "mio-curl-sandbox",
        port: int = 18799,
        image: str = "node:24-bookworm-slim",
        network: str = "mio-sandbox-net",
    ) -> None:
        self.docker_bin = shutil.which("docker")
        self.container_name = container_name
        self.port = int(os.environ.get("MIO_CURL_SANDBOX_PORT") or port)
        self.image = (os.environ.get("MIO_CURL_SANDBOX_IMAGE") or image).strip()
        self.network = network
        self.secret = secrets.token_urlsafe(24)
        self._started = False
        self._lock = asyncio.Lock()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def is_available(self) -> bool:
        flag = (os.environ.get("MIO_DOCKER_SANDBOX") or "1").strip().lower()
        return bool(self.docker_bin) and flag not in ("0", "false", "no", "off")

    async def _run_docker(self, *args: str, timeout: float = 15.0) -> tuple[int, str, str]:
        assert self.docker_bin is not None
        proc = await asyncio.create_subprocess_exec(
            self.docker_bin,
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
            return int(proc.returncode or 0), out.decode("utf-8", errors="replace"), err.decode("utf-8", errors="replace")
        except asyncio.TimeoutError:
            try:
                proc.kill()
            except Exception:
                pass
            return -1, "", "TIMEOUT"

    async def ensure_started(self) -> bool:
        if not self.is_available():
            return False
        async with self._lock:
            if self._started:
                try:
                    async with httpx.AsyncClient(timeout=1.5) as c:
                        r = await c.get(f"{self.base_url}/health")
                        if r.status_code == 200:
                            return True
                except Exception:
                    self._started = False

            rc_net, _, _ = await self._run_docker("network", "inspect", self.network, timeout=5.0)
            if rc_net != 0:
                await self._run_docker(
                    "network", "create", "--driver", "bridge",
                    "-o", "com.docker.network.bridge.enable_icc=false",
                    self.network,
                    timeout=10.0,
                )

            await self._run_docker("rm", "-f", self.container_name, timeout=8.0)
            rc, _out, _err = await self._run_docker(
                "run", "-d", "--rm",
                "--name", self.container_name,
                "--network", self.network,
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges:true",
                "--user", "65534:65534",
                "--memory=256m",
                "--cpus=1.0",
                "--pids-limit=64",
                "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
                "-p", f"127.0.0.1:{self.port}:{self.port}",
                "-e", f"PORT={self.port}",
                "-e", f"CURL_SANDBOX_SECRET={self.secret}",
                "--entrypoint", "node",
                self.image,
                "-e", _NODE_WORKER_JS,
                timeout=15.0,
            )
            if rc != 0:
                return False

            for _ in range(20):
                try:
                    async with httpx.AsyncClient(timeout=1.0) as c:
                        r = await c.get(f"{self.base_url}/health")
                        if r.status_code == 200:
                            self._started = True
                            return True
                except Exception:
                    pass
                await asyncio.sleep(0.25)
            return False

    async def stop(self) -> None:
        async with self._lock:
            self._started = False
            if self.docker_bin:
                await self._run_docker("rm", "-f", self.container_name, timeout=8.0)
