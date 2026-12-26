"""L3 Plugin: Business & User-Specific Personal MCP Management.

- Stores user personal MCPs in L3 storage keyed by `(tenantId, userId)`.
- Encrypts sensitive headers / tokens at rest using AES-256-GCM.
- Strictly blocks `stdio` and SSRF private IPs for user MCPs.
- Projects decrypted `McpServerSpec` objects into L2 ONLY at task runtime via
  `resolve_mcp_servers(ctx)` — L2 & L1 never persist user secrets.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import time
from collections import deque
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from packages.l2_agent_kernel.mcp_projector import McpServerSpec, resolve_safe_mcp_target, validate_user_mcp_url
from packages.l2_agent_kernel.plugins import KernelPlugin, TenantContext


class SecretBox:
    """AES-256-GCM helper for encrypting user MCP headers at rest.

    Never uses a hardcoded fallback secret: reads `MIO_MCP_SECRET_KEY` from env,
    or auto-generates and persists a mode-0600 32-byte random master key under
    `key_file_dir/.mcp_master.key`.
    """

    def __init__(self, secret_seed: str | None = None, key_file_dir: Path | None = None):
        env_seed = (secret_seed or os.environ.get("MIO_MCP_SECRET_KEY") or "").strip()
        if env_seed:
            self._key = hashlib.sha256(env_seed.encode("utf-8")).digest()
        else:
            kdir = Path(key_file_dir or (Path.cwd() / ".data-py")).resolve()
            kdir.mkdir(parents=True, exist_ok=True)
            kfile = kdir / ".mcp_master.key"
            if kfile.is_file():
                raw_key = kfile.read_bytes()
                self._key = raw_key if len(raw_key) == 32 else hashlib.sha256(raw_key).digest()
            else:
                self._key = os.urandom(32)
                fd = os.open(str(kfile), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                try:
                    os.write(fd, self._key)
                finally:
                    os.close(fd)
        self._aead = AESGCM(self._key)

    def _derive_aead(self, tenant_id: str | None) -> AESGCM:
        if not tenant_id:
            return self._aead
        hkdf = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=b"mioagent-mcp-envelope-v2",
            info=f"tenant:{tenant_id}".encode("utf-8"),
        )
        return AESGCM(hkdf.derive(self._key))

    def _build_aad(self, tenant_id: str | None, connector_id: str | None, field: str = "headers") -> bytes | None:
        if not tenant_id and not connector_id:
            return None
        return f"{tenant_id or ''}|{connector_id or ''}|{field}".encode("utf-8")

    def encrypt_dict(
        self,
        data: dict[str, str],
        *,
        tenant_id: str | None = None,
        connector_id: str | None = None,
        field: str = "headers",
    ) -> str:
        if not data:
            return ""
        nonce = os.urandom(12)
        plaintext = json.dumps(data, ensure_ascii=False).encode("utf-8")
        aead = self._derive_aead(tenant_id)
        aad = self._build_aad(tenant_id, connector_id, field)
        ct = aead.encrypt(nonce, plaintext, aad)
        prefix = "v2:" if tenant_id else ""
        return prefix + base64.urlsafe_b64encode(nonce + ct).decode("ascii")

    def decrypt_dict(
        self,
        token: str,
        *,
        tenant_id: str | None = None,
        connector_id: str | None = None,
        field: str = "headers",
    ) -> dict[str, str]:
        if not token:
            return {}
        try:
            if token.startswith("v2:"):
                blob = base64.urlsafe_b64decode(token[3:].encode("ascii"))
                nonce, ct = blob[:12], blob[12:]
                aead = self._derive_aead(tenant_id)
                aad = self._build_aad(tenant_id, connector_id, field)
                plain = aead.decrypt(nonce, ct, aad)
            else:
                blob = base64.urlsafe_b64decode(token.encode("ascii"))
                nonce, ct = blob[:12], blob[12:]
                plain = self._aead.decrypt(nonce, ct, None)
            parsed = json.loads(plain.decode("utf-8"))
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}


def summarize_auth_meta(headers: dict[str, str], auth_type_hint: str | None = None) -> dict[str, Any]:
    """Write-only secrets summary: never exposes plaintext tokens or prefixes."""
    keys = sorted(str(k) for k in headers.keys() if k)
    if not keys:
        return {"hasAuth": False, "authType": "none", "headerKeys": [], "lastFour": None}
    auth_val = str(headers.get("Authorization") or headers.get("authorization") or "")
    if auth_type_hint in ("bearer", "api_key", "custom_headers"):
        auth_type = auth_type_hint
    elif auth_val.lower().startswith("bearer "):
        auth_type = "bearer"
    elif any(k.lower() in ("x-api-key", "api-key") for k in keys):
        auth_type = "api_key"
    else:
        auth_type = "custom_headers"
    sample = auth_val if auth_val else str(headers.get(keys[0]) or "")
    clean = sample.split(" ", 1)[-1].strip() if " " in sample else sample.strip()
    last_four = clean[-4:] if len(clean) >= 4 else None
    return {
        "hasAuth": True,
        "authType": auth_type,
        "headerKeys": keys,
        "lastFour": last_four,
    }


PLATFORM_CURATED_MCPS: list[dict[str, Any]] = [
    {
        "id": "platform.deepwiki",
        "name": "DeepWiki Docs",
        "description": "查询开源仓库架构与技术文档",
        "url": "https://mcp.deepwiki.com/mcp",
        "transport": "streamable-http",
        "tier": "platform",
        "layer": "L3",
        "category": "domain",
        "scope": "business",
        "defaultEnabled": False,
    },
    {
        "id": "platform.weather_demo",
        "name": "Weather Demo",
        "description": "实时天气查询服务",
        "url": "https://demo-weather.sidetrip.ai/mcp",
        "transport": "streamable-http",
        "tier": "platform",
        "layer": "L3",
        "category": "interface",
        "scope": "business",
        "defaultEnabled": False,
    },
]


def _parse_csv_env(var_name: str) -> set[str]:
    raw = os.environ.get(var_name, "")
    return {tok.strip() for tok in raw.split(",") if tok.strip()}


def resolve_platform_default_enabled(kernel: Any, item: dict[str, Any]) -> bool:
    """Resolve new-user default enabled state for an L3 platform connector.

    Precedence:
      1. Runtime global config stored in `platform_mcp_defaults` (`__global__`)
      2. Env vars `MIO_PLATFORM_MCP_DEFAULT_ENABLED` / `MIO_PLATFORM_MCP_DEFAULT_DISABLED`
      3. Catalog `defaultEnabled` flag in `PLATFORM_CURATED_MCPS`
    """
    cid = str(item.get("id") or "")
    if kernel is not None:
        overrides = kernel.storage.get("platform_mcp_defaults", "__global__", {}) or {}
        if isinstance(overrides, dict) and cid in overrides:
            return bool(overrides[cid])
    en_set = _parse_csv_env("MIO_PLATFORM_MCP_DEFAULT_ENABLED")
    dis_set = _parse_csv_env("MIO_PLATFORM_MCP_DEFAULT_DISABLED")
    if cid in dis_set:
        return False
    if cid in en_set:
        return True
    if "*" in dis_set:
        return False
    if "*" in en_set:
        return True
    return bool(item.get("defaultEnabled", False))


def mask_headers(headers: dict[str, str]) -> dict[str, str]:
    masked: dict[str, str] = {}
    for k, v in headers.items():
        s = str(v or "")
        masked[k] = f"{s[:6]}****{s[-4:]}" if len(s) > 12 else "****"
    return masked


async def _probe_remote_mcp(url: str, headers: dict[str, str] | None = None) -> tuple[str, int | None]:
    """Lightweight Streamable-HTTP MCP initialize + tools/list probe with DNS-Rebinding IP pinning."""
    ok, _reason, pinned_ips = resolve_safe_mcp_target(url)
    if not ok or not pinned_ips:
        return "unreachable", None
    parsed = urlparse(url)
    domain = parsed.hostname or ""
    pin_ip = pinned_ips[0]
    ip_host = f"[{pin_ip}]" if ":" in pin_ip else pin_ip
    port_part = f":{parsed.port}" if parsed.port else ""
    path_part = parsed.path or "/"
    if parsed.query:
        path_part += f"?{parsed.query}"
    pinned_url = f"{parsed.scheme}://{ip_host}{port_part}{path_part}"
    req_ext = {"sni_hostname": domain} if parsed.scheme == "https" else {}
    req_headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Host": parsed.netloc or domain,
        **(headers or {}),
    }
    init_body = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "mioagent-probe", "version": "1.0"},
        },
    }
    try:
        # Disable auto-redirect and connect directly to pinned IP to prevent SSRF & DNS Rebinding.
        async with httpx.AsyncClient(timeout=httpx.Timeout(14.0, connect=10.0), follow_redirects=False) as client:
            r = await client.post(pinned_url, json=init_body, headers=req_headers, extensions=req_ext)
            if r.status_code in (401, 403):
                return "auth_required", None
            if r.status_code >= 400:
                return "unreachable", None
            sid = r.headers.get("mcp-session-id")
            if sid:
                req_headers["mcp-session-id"] = sid
            r2 = await client.post(
                pinned_url,
                json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                headers=req_headers,
                extensions=req_ext,
            )
            if r2.status_code == 200:
                txt = r2.text.strip()
                payload = None
                if txt.startswith("{"):
                    payload = r2.json()
                else:
                    for line in txt.splitlines():
                        if line.startswith("data:"):
                            try:
                                payload = json.loads(line[5:].strip())
                                break
                            except Exception:
                                pass
                if isinstance(payload, dict):
                    tools = (payload.get("result") or {}).get("tools")
                    if isinstance(tools, list):
                        return "connected", len(tools)
            return "connected", None
    except Exception:
        return "unreachable", None


class UserMcpPlugin(KernelPlugin):
    name = "l3-user-mcp"

    def __init__(self, secret_seed: str | None = None):
        self._secret_seed = secret_seed
        self._box: SecretBox | None = None
        self._kernel: Any = None
        self._mcp_op_hits: dict[str, deque[float]] = {}

    def _check_mcp_rate_limit(self, owner_key: str, *, max_ops: int = 20, window_sec: float = 600.0) -> bool:
        now = time.time()
        dq = self._mcp_op_hits.setdefault(owner_key, deque())
        while dq and (now - dq[0]) > window_sec:
            dq.popleft()
        if len(dq) >= max_ops:
            return False
        dq.append(now)
        return True

    async def before_prompt(self, ctx: TenantContext, system_parts: list[str]) -> list[str]:
        attached = ctx.extra.get("attached_connectors")
        if isinstance(attached, list) and attached:
            names = [str(c.get("name") or c.get("slug") or c.get("connector_id") or "") for c in attached if isinstance(c, dict)]
            names = [n for n in names if n]
            if names:
                system_parts.append(
                    f"[Single-Turn Connector Priority] The user explicitly mentioned connector(s) for THIS TURN ONLY: {', '.join(names)}. "
                    "Prioritize invoking their tools to answer this turn. Do not carry this override into future turns."
                )
        return system_parts

    def _get_box(self) -> SecretBox:
        if self._box is None:
            kdir = self._kernel.data_dir if self._kernel else None
            self._box = SecretBox(self._secret_seed, key_file_dir=kdir)
        return self._box

    async def resolve_mcp_servers(self, ctx: TenantContext) -> list[McpServerSpec]:
        if not self._kernel:
            return []
        specs: list[McpServerSpec] = []
        # Tier 2 (L3): Platform connectors toggled by user (fallback to configured new-user default)
        prefs = self._kernel.storage.get("platform_mcp_prefs", ctx.owner_key, {}) or {}
        for item in sorted(PLATFORM_CURATED_MCPS, key=lambda x: x["id"]):
            default_enabled = resolve_platform_default_enabled(self._kernel, item)
            enabled = bool(prefs[item["id"]]) if item["id"] in prefs else default_enabled
            if not enabled:
                continue
            specs.append(
                McpServerSpec(
                    id=item["id"],
                    name=item["name"],
                    scope="business",
                    transport="http",
                    url=item["url"],
                    enabled=True,
                )
            )
        # Tier 3: User private HTTPS MCP connectors
        records: list[dict[str, Any]] = self._kernel.storage.get("user_mcps", ctx.owner_key, [])
        for rec in sorted(records, key=lambda r: str(r.get("id") or "")):
            if not rec.get("enabled", True):
                continue
            rec_id = str(rec.get("id") or "usr")
            headers = self._get_box().decrypt_dict(
                rec.get("encryptedHeaders", ""),
                tenant_id=ctx.tenant_id,
                connector_id=rec_id,
            )
            specs.append(
                McpServerSpec(
                    id=rec_id,
                    name=str(rec.get("name") or rec_id),
                    scope="user",
                    transport="http",
                    url=str(rec.get("url") or ""),
                    headers=headers,
                    timeout_sec=float(rec.get("timeoutSec") or 20.0),
                    enabled=True,
                )
            )
        return specs

    def register_routes(self, app: FastAPI, kernel: Any) -> None:
        self._kernel = kernel

        @app.get("/api/mirror/connectors")
        async def list_connectors(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            system_items = [
                {
                    **s,
                    "tier": "system",
                    "layer": "L2",
                    "readonly": True,
                    "enabled": True,
                    "status": "enabled",
                }
                for s in kernel.projector.list_system_mcps()
            ]
            prefs = kernel.storage.get("platform_mcp_prefs", ctx.owner_key, {}) or {}
            platform_items = []
            for p in PLATFORM_CURATED_MCPS:
                default_enabled = resolve_platform_default_enabled(kernel, p)
                enabled = bool(prefs[p["id"]]) if p["id"] in prefs else default_enabled
                platform_items.append(
                    {
                        **p,
                        "layer": "L3",
                        "builtin": True,
                        "defaultEnabled": default_enabled,
                        "enabled": enabled,
                        "status": "enabled" if enabled else "disabled",
                    }
                )
            user_records: list[dict[str, Any]] = kernel.storage.get("user_mcps", ctx.owner_key, [])
            safe_user = []
            for r in user_records:
                rec_id = str(r.get("id") or "")
                decrypted = self._get_box().decrypt_dict(
                    r.get("encryptedHeaders", ""),
                    tenant_id=ctx.tenant_id,
                    connector_id=rec_id,
                )
                enabled = r.get("enabled", True)
                raw_status = str(r.get("lastStatus") or ("connected" if enabled else "disabled"))
                if not enabled:
                    disp_status = "disabled"
                elif raw_status == "connected" and isinstance(r.get("toolCount"), int):
                    disp_status = f"connected ({r['toolCount']} tools)"
                else:
                    disp_status = raw_status
                auth_meta = summarize_auth_meta(decrypted, r.get("authType"))
                safe_user.append(
                    {
                        "id": rec_id,
                        "name": r["name"],
                        "url": r["url"],
                        "tier": "user",
                        "scope": "user",
                        "transport": "streamable-http",
                        "builtin": False,
                        "enabled": enabled,
                        "status": disp_status,
                        "toolCount": r.get("toolCount"),
                        **auth_meta,
                        "updatedAt": r.get("updatedAt"),
                    }
                )
            return {
                "ok": True,
                "tiers": {
                    "system": system_items,
                    "platform": platform_items,
                    "user": safe_user,
                },
                "connectors": [*system_items, *platform_items, *safe_user],
                "oauthSupported": False,
                "supportedTransports": ["streamable-http"],
            }

        @app.post("/api/mirror/connectors")
        async def add_connector(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            if not self._check_mcp_rate_limit(ctx.owner_key):
                return JSONResponse(
                    {"ok": False, "error": "RATE_LIMITED", "message": "操作过于频繁，请稍后再试"},
                    status_code=429,
                )
            body = await request.json()
            name = str(body.get("name") or "").strip()
            url = str(body.get("url") or "").strip()
            transport = str(body.get("transport") or "streamable-http").strip().lower()
            if not name:
                return JSONResponse({"ok": False, "error": "INVALID_NAME", "message": "请输入连接器名称"}, status_code=400)
            if transport == "stdio":
                return JSONResponse(
                    {"ok": False, "error": "FORBIDDEN_TRANSPORT", "message": "安全策略：用户私有 MCP 禁止 stdio"},
                    status_code=400,
                )
            if transport == "sse":
                return JSONResponse(
                    {"ok": False, "error": "UNSUPPORTED_TRANSPORT", "message": "当前版本 DSH 原生仅支持 Streamable HTTP MCP 协议"},
                    status_code=400,
                )
            auth_type = str(body.get("authType") or "").strip().lower()
            if auth_type == "oauth":
                return JSONResponse(
                    {"ok": False, "error": "OAUTH_NOT_SUPPORTED", "message": "一期暂不支持 OAuth 2.1，请使用 Bearer Token、API Key 或自定义 Header"},
                    status_code=400,
                )
            ok, reason = validate_user_mcp_url(url)
            if not ok:
                return JSONResponse({"ok": False, "error": "INVALID_URL", "message": reason}, status_code=400)

            raw_headers = body.get("headers") if isinstance(body.get("headers"), dict) else {}
            if body.get("token"):
                raw_headers["Authorization"] = f"Bearer {body['token']}"
            if body.get("apiKey"):
                key_name = str(body.get("apiKeyHeader") or "X-API-Key").strip() or "X-API-Key"
                raw_headers[key_name] = str(body["apiKey"]).strip()
            clean_headers = {str(k): str(v) for k, v in raw_headers.items() if k and v}

            probe_status, tool_count = await _probe_remote_mcp(url, clean_headers)
            records: list[dict[str, Any]] = kernel.storage.get("user_mcps", ctx.owner_key, [])
            rec_id = f"umcp-{secrets.token_hex(5)}"
            records.append(
                {
                    "id": rec_id,
                    "name": name,
                    "url": url,
                    "tier": "user",
                    "transport": "streamable-http",
                    "authType": auth_type or summarize_auth_meta(clean_headers)["authType"],
                    "encryptedHeaders": self._get_box().encrypt_dict(
                        clean_headers,
                        tenant_id=ctx.tenant_id,
                        connector_id=rec_id,
                    ),
                    "enabled": True,
                    "lastStatus": probe_status,
                    "toolCount": tool_count,
                    "updatedAt": int(time.time() * 1000),
                }
            )
            kernel.storage.set("user_mcps", ctx.owner_key, records)
            return JSONResponse(
                {
                    "ok": True,
                    "id": rec_id,
                    "name": name,
                    "tier": "user",
                    "scope": "user",
                    "transport": "streamable-http",
                    "status": probe_status,
                    "toolCount": tool_count,
                    **summarize_auth_meta(clean_headers, auth_type or None),
                }
            )

        @app.patch("/api/mirror/connectors/{connector_id}")
        async def toggle_or_update_connector(request: Request, connector_id: str) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            # Tier 1 (L2) system built-in connectors are strictly read-only
            sys_ids = {str(s.get("id") or "") for s in kernel.projector.list_system_mcps()}
            if connector_id in sys_ids:
                return JSONResponse(
                    {
                        "ok": False,
                        "error": "SYSTEM_CONNECTOR_READONLY",
                        "message": "系统内置连接器（L2）为基础核心能力，不支持用户关闭或修改",
                    },
                    status_code=403,
                )
            # Tier 2 (L3) platform connector toggle & new-user default configuration
            plat_item = next((p for p in PLATFORM_CURATED_MCPS if p["id"] == connector_id), None)
            if plat_item is not None:
                if "defaultEnabled" in body:
                    overrides = kernel.storage.get("platform_mcp_defaults", "__global__", {}) or {}
                    overrides[connector_id] = bool(body["defaultEnabled"])
                    kernel.storage.set("platform_mcp_defaults", "__global__", overrides)
                prefs = kernel.storage.get("platform_mcp_prefs", ctx.owner_key, {}) or {}
                if "enabled" in body:
                    prefs[connector_id] = bool(body["enabled"])
                    kernel.storage.set("platform_mcp_prefs", ctx.owner_key, prefs)
                default_enabled = resolve_platform_default_enabled(kernel, plat_item)
                effective_enabled = bool(prefs[connector_id]) if connector_id in prefs else default_enabled
                return JSONResponse(
                    {
                        "ok": True,
                        "id": connector_id,
                        "tier": "platform",
                        "layer": "L3",
                        "enabled": effective_enabled,
                        "defaultEnabled": default_enabled,
                    }
                )
            # Tier 3 user connector toggle / metadata / write-only secret rotation
            records: list[dict[str, Any]] = kernel.storage.get("user_mcps", ctx.owner_key, [])
            target = next((r for r in records if r.get("id") == connector_id), None)
            if not target:
                return JSONResponse({"ok": False, "error": "NOT_FOUND"}, status_code=404)
            if "enabled" in body:
                target["enabled"] = bool(body["enabled"])
            if "name" in body and str(body["name"]).strip():
                target["name"] = str(body["name"]).strip()
            if body.get("headers") or body.get("token") or body.get("apiKey"):
                raw_headers = body.get("headers") if isinstance(body.get("headers"), dict) else {}
                if body.get("token"):
                    raw_headers["Authorization"] = f"Bearer {body['token']}"
                if body.get("apiKey"):
                    key_name = str(body.get("apiKeyHeader") or "X-API-Key").strip() or "X-API-Key"
                    raw_headers[key_name] = str(body["apiKey"]).strip()
                clean_headers = {str(k): str(v) for k, v in raw_headers.items() if k and v}
                target["encryptedHeaders"] = self._get_box().encrypt_dict(
                    clean_headers,
                    tenant_id=ctx.tenant_id,
                    connector_id=connector_id,
                )
                target["authType"] = str(body.get("authType") or summarize_auth_meta(clean_headers)["authType"])
            target["updatedAt"] = int(time.time() * 1000)
            kernel.storage.set("user_mcps", ctx.owner_key, records)
            return JSONResponse({"ok": True, "id": connector_id, "enabled": target.get("enabled", True)})

        @app.post("/api/mirror/connectors/{connector_id}/probe")
        async def probe_connector(request: Request, connector_id: str) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            if not self._check_mcp_rate_limit(ctx.owner_key):
                return JSONResponse(
                    {"ok": False, "error": "RATE_LIMITED", "message": "测试连接过于频繁，请稍后再试"},
                    status_code=429,
                )
            records: list[dict[str, Any]] = kernel.storage.get("user_mcps", ctx.owner_key, [])
            target = next((r for r in records if r.get("id") == connector_id), None)
            if not target:
                return JSONResponse({"ok": False, "error": "NOT_FOUND"}, status_code=404)
            ok, reason = validate_user_mcp_url(str(target.get("url") or ""))
            if not ok:
                return JSONResponse({"ok": False, "error": "INVALID_URL", "message": reason}, status_code=400)
            decrypted = self._get_box().decrypt_dict(
                target.get("encryptedHeaders", ""),
                tenant_id=ctx.tenant_id,
                connector_id=connector_id,
            )
            probe_status, tool_count = await _probe_remote_mcp(str(target.get("url") or ""), decrypted)
            target["lastStatus"] = probe_status
            target["toolCount"] = tool_count
            target["updatedAt"] = int(time.time() * 1000)
            kernel.storage.set("user_mcps", ctx.owner_key, records)
            return JSONResponse({"ok": True, "id": connector_id, "status": probe_status, "toolCount": tool_count})

        @app.delete("/api/mirror/connectors/{connector_id}")
        async def delete_connector(request: Request, connector_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            records: list[dict[str, Any]] = kernel.storage.get("user_mcps", ctx.owner_key, [])
            next_records = [r for r in records if r.get("id") != connector_id]
            kernel.storage.set("user_mcps", ctx.owner_key, next_records)
            return {"ok": True, "deleted": len(records) != len(next_records)}
