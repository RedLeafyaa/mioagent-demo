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
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from packages.l2_agent_kernel.mcp_projector import McpServerSpec, validate_user_mcp_url
from packages.l2_agent_kernel.plugins import KernelPlugin, TenantContext


class SecretBox:
    """AES-256-GCM helper for encrypting user MCP headers at rest."""

    def __init__(self, secret_seed: str | None = None):
        raw = (secret_seed or os.environ.get("MIO_MCP_SECRET_KEY") or "mio-dev-local-mcp-key").encode("utf-8")
        self._key = hashlib.sha256(raw).digest()
        self._aead = AESGCM(self._key)

    def encrypt_dict(self, data: dict[str, str]) -> str:
        if not data:
            return ""
        nonce = os.urandom(12)
        plaintext = json.dumps(data, ensure_ascii=False).encode("utf-8")
        ct = self._aead.encrypt(nonce, plaintext, None)
        return base64.urlsafe_b64encode(nonce + ct).decode("ascii")

    def decrypt_dict(self, token: str) -> dict[str, str]:
        if not token:
            return {}
        try:
            blob = base64.urlsafe_b64decode(token.encode("ascii"))
            nonce, ct = blob[:12], blob[12:]
            plain = self._aead.decrypt(nonce, ct, None)
            parsed = json.loads(plain.decode("utf-8"))
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}


def mask_headers(headers: dict[str, str]) -> dict[str, str]:
    masked: dict[str, str] = {}
    for k, v in headers.items():
        s = str(v or "")
        masked[k] = f"{s[:6]}****{s[-4:]}" if len(s) > 12 else "****"
    return masked


class UserMcpPlugin(KernelPlugin):
    name = "l3-user-mcp"

    def __init__(self, secret_seed: str | None = None):
        self._box = SecretBox(secret_seed)
        self._kernel: Any = None

    async def resolve_mcp_servers(self, ctx: TenantContext) -> list[McpServerSpec]:
        if not self._kernel:
            return []
        records: list[dict[str, Any]] = self._kernel.storage.get("user_mcps", ctx.owner_key, [])
        specs: list[McpServerSpec] = []
        for rec in records:
            if not rec.get("enabled", True):
                continue
            headers = self._box.decrypt_dict(rec.get("encryptedHeaders", ""))
            specs.append(
                McpServerSpec(
                    id=str(rec.get("id") or "usr"),
                    name=str(rec.get("name") or rec.get("id") or "User MCP"),
                    scope="user",
                    transport="sse" if rec.get("transport") == "sse" else "http",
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
            system_items = kernel.projector.list_system_mcps()
            user_records: list[dict[str, Any]] = kernel.storage.get("user_mcps", ctx.owner_key, [])
            safe_user = []
            for r in user_records:
                decrypted = self._box.decrypt_dict(r.get("encryptedHeaders", ""))
                safe_user.append(
                    {
                        "id": r["id"],
                        "name": r["name"],
                        "url": r["url"],
                        "scope": "user",
                        "transport": r.get("transport", "http"),
                        "builtin": False,
                        "enabled": r.get("enabled", True),
                        "status": "connected" if r.get("enabled", True) else "disabled",
                        "headers": mask_headers(decrypted),
                        "updatedAt": r.get("updatedAt"),
                    }
                )
            return {"ok": True, "connectors": [*system_items, *safe_user]}

        @app.post("/api/mirror/connectors")
        async def add_connector(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            name = str(body.get("name") or "").strip()
            url = str(body.get("url") or "").strip()
            transport = str(body.get("transport") or "http").strip().lower()
            if not name:
                return JSONResponse({"ok": False, "error": "INVALID_NAME", "message": "請輸入連接器名稱"}, status_code=400)
            if transport == "stdio":
                return JSONResponse(
                    {"ok": False, "error": "FORBIDDEN_TRANSPORT", "message": "安全策略：使用者專屬 MCP 僅支援遠端 HTTP / SSE，禁止 stdio"},
                    status_code=400,
                )
            ok, reason = validate_user_mcp_url(url)
            if not ok:
                return JSONResponse({"ok": False, "error": "INVALID_URL", "message": reason}, status_code=400)

            raw_headers = body.get("headers") if isinstance(body.get("headers"), dict) else {}
            if body.get("token"):
                raw_headers["Authorization"] = f"Bearer {body['token']}"
            clean_headers = {str(k): str(v) for k, v in raw_headers.items() if k and v}

            records: list[dict[str, Any]] = kernel.storage.get("user_mcps", ctx.owner_key, [])
            rec_id = f"umcp-{secrets.token_hex(5)}"
            records.append(
                {
                    "id": rec_id,
                    "name": name,
                    "url": url,
                    "transport": "sse" if transport == "sse" else "http",
                    "encryptedHeaders": self._box.encrypt_dict(clean_headers),
                    "enabled": True,
                    "updatedAt": int(time.time() * 1000),
                }
            )
            kernel.storage.set("user_mcps", ctx.owner_key, records)
            return JSONResponse({"ok": True, "id": rec_id, "name": name, "scope": "user"})

        @app.delete("/api/mirror/connectors/{connector_id}")
        async def delete_connector(request: Request, connector_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            records: list[dict[str, Any]] = kernel.storage.get("user_mcps", ctx.owner_key, [])
            next_records = [r for r in records if r.get("id") != connector_id]
            kernel.storage.set("user_mcps", ctx.owner_key, next_records)
            return {"ok": True, "deleted": len(records) != len(next_records)}
