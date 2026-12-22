"""L2: Portable Multi-Tenant Agent Kernel (Pure Backend API + WebSocket).

Zero HTML, zero CSS, zero UI cards. Exposes:
  - Multi-tenant identity extraction (`X-Tenant-Id`, `X-User-Id`, `X-Conversation-Id`)
  - Real-time Control WebSocket hub (`/ws/mirror/control/{conv_id}`)
  - Real-time Streaming Tasks (`POST /api/mirror/tasks`, `POST /api/mirror/agent/cancel`)
  - Model Registry with Thinking Capability Matrix (`GET /api/mirror/models`)
  - Sandbox & Approval State Machine (`GET/POST /api/mirror/sandbox/*`, `/api/mirror/approval-scopes`)
  - Task Traces & Observability (`GET /api/mirror/traces`, `/api/mirror/tasks/{id}/trace`)
  - PluginHost for L3 Business Shell integration
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import secrets
import time
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, StreamingResponse

from packages.l1_dsh_engine.daemon import DshDaemonClient
from packages.l1_dsh_engine.engine import DshEngine
from packages.l2_agent_kernel.browser_sandbox import BrowserSandboxManager
from packages.l2_agent_kernel.mcp_projector import McpProjector
from packages.l2_agent_kernel.models import ModelRegistry
from packages.l2_agent_kernel.plugins import KernelPlugin, PluginHost, TenantContext
from packages.l2_agent_kernel.storage import JsonFileStorage, StorageAdapter
from packages.l2_agent_kernel.streaming import run_streaming_task

_MIO_PT_RE = re.compile(r"<!--mio-pt:([A-Za-z0-9_-]+)-->\n?")

TOOL_INTENT_RE = re.compile(
    r"(https?://|瀏覽器|打开网页|打開網頁|搜索|搜尋|查一下|查詢|查询|抓取|網頁|网页|MCP|curl|檔案|文件|附件|訂票|票價|餐廳|房態"
    r"|\b(?:search|browse|fetch|scrape|website|webpage|price|ticket|tickets|flight|flights|hotel|hotels|restaurant|weather|news|url|file|upload|attachment|open\s+page|look\s+up)\b)",
    re.IGNORECASE,
)


def _normalize_lang(raw: str | None) -> str:
    s = (raw or "").strip().lower()
    if not s:
        return ""
    # Take primary tag if Accept-Language list
    primary = s.split(",")[0].split(";")[0].strip()
    if primary.startswith("en"):
        return "en"
    if primary in ("zh-cn", "zh-sg", "zh-hans") or "hans" in primary:
        return "zh-CN"
    if primary.startswith("zh"):
        return "zh-TW"
    return ""


class ControlWsHub:
    """Manages per-(owner_key, conv_id) Control WebSocket connections & short-lived tokens."""

    def __init__(self) -> None:
        self._tokens: dict[str, tuple[str, str, float]] = {}  # token -> (owner_key, conv_id, expires_at)
        self._sockets: dict[str, set[WebSocket]] = {}  # channel_key (owner_key:conv_id) -> sockets

    @staticmethod
    def channel_key(owner_key: str, conv_id: str) -> str:
        return f"{owner_key}:{conv_id}"

    def issue_token(self, owner_key: str, conv_id: str, ttl_sec: float = 300.0) -> str:
        tok = secrets.token_urlsafe(24)
        self._tokens[tok] = (owner_key, conv_id, time.time() + ttl_sec)
        # prune expired
        now = time.time()
        for k in [k for k, (_, _, exp) in self._tokens.items() if exp < now]:
            self._tokens.pop(k, None)
        return tok

    def verify_token(self, token: str, conv_id: str) -> str | None:
        """Verify token for conv_id and return bound channel_key, or None if invalid."""
        entry = self._tokens.get(token)
        if not entry:
            return None
        owner_key, bound_conv, exp = entry
        if bound_conv != conv_id or exp < time.time():
            return None
        return self.channel_key(owner_key, conv_id)

    def attach(self, channel_key: str, ws: WebSocket) -> None:
        self._sockets.setdefault(channel_key, set()).add(ws)

    def detach(self, channel_key: str, ws: WebSocket) -> None:
        bucket = self._sockets.get(channel_key)
        if bucket:
            bucket.discard(ws)
            if not bucket:
                self._sockets.pop(channel_key, None)

    async def broadcast(self, channel_key: str, event: dict[str, Any]) -> None:
        bucket = list(self._sockets.get(channel_key, ()))
        if not bucket:
            return
        dead: list[WebSocket] = []
        for ws in bucket:
            try:
                await ws.send_json(event)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.detach(channel_key, ws)


class AgentKernel:
    """L2 Core Runtime — boots L1 automatically and accepts L3 plugins."""

    def __init__(
        self,
        *,
        repo_root: Path | None = None,
        data_dir: Path | None = None,
        storage: StorageAdapter | None = None,
        engine: DshEngine | None = None,
        model_registry: ModelRegistry | None = None,
        curl_mcp_enabled: bool | None = None,
    ) -> None:
        self.engine = engine or DshEngine(repo_root=repo_root)
        self.data_dir = Path(data_dir or (self.engine.root / ".data-py")).resolve()
        self.storage: StorageAdapter = storage or JsonFileStorage(self.data_dir)
        self.models = model_registry or ModelRegistry()
        self.projector = McpProjector(
            self.engine,
            curl_mcp_enabled=curl_mcp_enabled,
            empty_sandbox_dir=self.data_dir / "empty-sandbox",
        )
        self.browser_sandbox = BrowserSandboxManager()
        self.daemon = DshDaemonClient(self.engine)
        self._daemon_proxy_secret = secrets.token_urlsafe(24)
        self._daemon_warmup_task: asyncio.Task[Any] | None = None
        self.plugins = PluginHost()
        self.ws_hub = ControlWsHub()

        # task_id -> (asyncio.Task, cancel_event, owner_key)
        self._active_tasks: dict[str, tuple[asyncio.Task[Any], asyncio.Event, str]] = {}
        self._pending_sandbox: dict[str, dict[str, Any]] = {}
        self._proxy_contexts: dict[str, dict[str, Any]] = {}
        self._l1_status: dict[str, Any] = {}
        self.app: FastAPI | None = None

    def get_client_ip(self, request: Request) -> str:
        peer = (request.client.host if request.client else "127.0.0.1") or "127.0.0.1"
        trust_proxy = peer in ("127.0.0.1", "::1", "localhost") or (os.environ.get("MIO_TRUST_PROXY") or "").strip() in (
            "1",
            "true",
            "yes",
        )
        if trust_proxy:
            xff = (request.headers.get("x-forwarded-for") or "").strip()
            if xff:
                return xff.split(",")[0].strip()
        return peer

    def issue_guest_session(self, ip: str, tenant_id: str = "default") -> dict[str, Any]:
        ip_hash = hashlib.sha256(f"mio-guest-ip:{ip}".encode("utf-8")).hexdigest()[:12]
        guest_uid = f"guest_{ip_hash}"
        token = secrets.token_urlsafe(32)
        sess = {
            "userId": guest_uid,
            "tenantId": tenant_id,
            "mode": "guest",
            "ipHash": ip_hash,
            "createdAt": int(time.time() * 1000),
        }
        self.storage.set("auth_sessions", token, sess)
        return {"token": token, **sess}

    def register_plugin(self, plugin: KernelPlugin) -> None:
        self.plugins.register(plugin)

    async def resolve_ctx(self, request: Request) -> TenantContext:
        auth_hdr = (request.headers.get("authorization") or "").strip()
        bearer = auth_hdr[7:].strip() if auth_hdr.lower().startswith("bearer ") else ""
        sess_tok = (request.headers.get("x-session-token") or bearer or "").strip()

        tenant_id = (request.headers.get("x-tenant-id") or "default").strip() or "default"
        claimed_user = (request.headers.get("x-user-id") or "anon").strip() or "anon"
        conv_id = (request.headers.get("x-conversation-id") or "conv-default").strip() or "conv-default"

        # If a valid server-issued session token is provided, trust ONLY the token's identity.
        # If an invalid/expired token is sent, NEVER fall back to trusting X-User-Id.
        authenticated = False
        if sess_tok:
            sess = self.storage.get("auth_sessions", sess_tok)
            if isinstance(sess, dict) and sess.get("userId"):
                tenant_id = str(sess.get("tenantId") or tenant_id)
                claimed_user = str(sess["userId"])
                authenticated = True
            else:
                sess_tok = ""
                claimed_user = "anon"

        if not authenticated and claimed_user != "anon":
            # Prevent unauthenticated header spoofing against registered accounts AND IP-bound guests
            if claimed_user.startswith("guest_") or self.storage.get("accounts", claimed_user):
                claimed_user = "anon"

        raw_lang = (request.headers.get("x-accept-language") or request.headers.get("accept-language") or "").strip()
        ctx = TenantContext(
            tenant_id=tenant_id,
            user_id=claimed_user,
            conversation_id=conv_id,
            session_token=sess_tok,
            lang=_normalize_lang(raw_lang),
        )
        return await self.plugins.run_resolve_identity(request, ctx)

    async def prewarm_daemon(self, listen_port: int | None = None) -> bool:
        """Proactively warm up the persistent L1 DSH daemon in the background."""
        if not self.engine.resolve_runtime().exists:
            return False
        port = int(listen_port or os.environ.get("MIRROR_PORT") or 8791)
        daemon_proxy_url = f"http://127.0.0.1:{port}/internal/llm/{self._daemon_proxy_secret}/v1"
        return await self.daemon.ensure_started(
            proxy_base_url=daemon_proxy_url,
            mcp_patch_factory=lambda: self.projector.project_ephemeral_patch(
                [],
                include_system=True,
                include_browser=False,
            ),
            curl_enabled=self.projector.curl_mcp_enabled,
        )

    def boot(self, app: FastAPI | None = None) -> FastAPI:
        """Cascade boot: L2 automatically prepares L1, then registers pure core routes."""
        self._l1_status = self.engine.prepare()
        fastapi_app = app or FastAPI(title="MioAgent L2 Kernel", version="2.0.0-py")
        self.app = fastapi_app
        self._mount_core_routes(fastapi_app)
        self.plugins.mount_all_routes(fastapi_app, self)

        @fastapi_app.on_event("startup")
        async def _on_startup() -> None:
            flag = (os.environ.get("MIO_PREWARM_DAEMON") or "1").strip().lower()
            if flag not in ("0", "false", "no", "off") and os.environ.get("MIRROR_PORT"):
                self._daemon_warmup_task = asyncio.create_task(self.prewarm_daemon())

        @fastapi_app.on_event("shutdown")
        async def _on_shutdown() -> None:
            await self.stop()

        return fastapi_app

    async def stop(self) -> None:
        for _, (_, cancel_ev, _) in list(self._active_tasks.items()):
            cancel_ev.set()
        if self._daemon_warmup_task and not self._daemon_warmup_task.done():
            self._daemon_warmup_task.cancel()
        await self.daemon.stop()
        await self.browser_sandbox.close_all()

    def _record_trace(self, ctx: TenantContext, task_id: str, prompt: str, result: dict[str, Any]) -> None:
        traces = self.storage.get("traces", ctx.owner_key, [])
        entry = {
            "taskId": task_id,
            "conversationId": ctx.conversation_id,
            "prompt": prompt[:200],
            "status": "done" if result.get("ok") else "error",
            "durationMs": result.get("durationMs", 0),
            "model": result.get("model", ""),
            "usage": result.get("usage", {}),
            "ts": int(time.time() * 1000),
            "spans": [
                {"name": "task.execute", "durationMs": result.get("durationMs", 0), "error": result.get("error")}
            ],
        }
        traces.insert(0, entry)
        self.storage.set("traces", ctx.owner_key, traces[:100])

    def _mount_core_routes(self, app: FastAPI) -> None:
        @app.get("/api/mirror/health")
        async def health() -> dict[str, Any]:
            rt = self.engine.resolve_runtime()
            return {
                "ok": True,
                "runtime": "python-fastapi",
                "mode": "python-l2-kernel",
                "dshVersion": rt.version,
                "dshRuntime": {"bin": rt.bin_path, "source": rt.source, "exists": rt.exists},
                "dshDaemonRunning": self.daemon.is_running,
                "browserAvailable": self.browser_sandbox.is_available(),
                "curlMcpEnabled": self.projector.curl_mcp_enabled,
                "streaming": True,
                "plugins": [p.name for p in self.plugins.plugins],
                "l1": self._l1_status,
            }

        @app.get("/api/mirror/system/config")
        async def get_system_config() -> dict[str, Any]:
            return {
                "ok": True,
                "curlMcpEnabled": self.projector.curl_mcp_enabled,
                "browserAvailable": self.browser_sandbox.is_available(),
                "emptySandboxDir": str(self.projector.empty_sandbox_dir),
            }

        @app.post("/api/mirror/system/config")
        async def update_system_config(request: Request) -> JSONResponse:
            peer = (request.client.host if request.client else "") or ""
            is_direct_loopback = (
                peer in ("127.0.0.1", "::1", "localhost", "testclient")
                and not request.headers.get("x-forwarded-for")
                and not request.headers.get("x-real-ip")
            )
            admin_secret = (os.environ.get("MIO_ADMIN_TOKEN") or "").strip()
            has_admin_token = bool(admin_secret and request.headers.get("x-admin-token") == admin_secret)
            if not (is_direct_loopback or has_admin_token):
                return JSONResponse({"ok": False, "error": "FORBIDDEN"}, status_code=403)
            body = await request.json()
            if "curlMcpEnabled" in body:
                self.projector.set_curl_mcp_enabled(bool(body["curlMcpEnabled"]))
                await self.daemon.stop()
            return JSONResponse(
                {
                    "ok": True,
                    "curlMcpEnabled": self.projector.curl_mcp_enabled,
                    "browserAvailable": self.browser_sandbox.is_available(),
                }
            )

        @app.get("/api/mirror/models")
        async def list_models() -> dict[str, Any]:
            return {"ok": True, "models": self.models.list_public()}

        @app.post("/api/mirror/sandbox/control")
        async def create_sandbox_control(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            token = self.ws_hub.issue_token(ctx.owner_key, ctx.conversation_id)
            return {
                "ok": True,
                "token": token,
                "conversationId": ctx.conversation_id,
                "wsPath": f"/ws/mirror/control/{ctx.conversation_id}",
            }

        @app.websocket("/ws/mirror/control/{conv_id}")
        async def control_ws(websocket: WebSocket, conv_id: str) -> None:
            # Verify bearer.<token> subprotocol per CONTRACTS
            raw_proto = websocket.headers.get("sec-websocket-protocol") or ""
            offered = [p.strip() for p in raw_proto.split(",") if p.strip()]
            chosen = ""
            token = ""
            for p in offered:
                if p.startswith("bearer."):
                    chosen = p
                    token = p[len("bearer.") :]
                    break
            channel_key = self.ws_hub.verify_token(token, conv_id) if token else None
            if not channel_key:
                await websocket.close(code=4401)
                return

            await websocket.accept(subprotocol=chosen)
            self.ws_hub.attach(channel_key, websocket)
            try:
                await websocket.send_json({"type": "hello", "channel": "sandbox.control", "conversationId": conv_id})
                while True:
                    msg = await websocket.receive_json()
                    if isinstance(msg, dict) and msg.get("type") == "ping":
                        await websocket.send_json({"type": "pong", "ts": msg.get("ts")})
            except WebSocketDisconnect:
                pass
            except Exception:
                pass
            finally:
                self.ws_hub.detach(channel_key, websocket)

        @app.post("/api/mirror/tasks")
        async def create_task(request: Request) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            body = await request.json()
            prompt = str(body.get("prompt") or "").strip()
            body_lang = _normalize_lang(body.get("lang"))
            if body_lang:
                ctx.lang = body_lang
            if not prompt:
                msg = "Prompt cannot be empty" if ctx.lang == "en" else "Prompt 不能為空"
                return JSONResponse({"ok": False, "error": "EMPTY_PROMPT", "message": msg}, status_code=400)

            conv_id = str(body.get("conversationId") or ctx.conversation_id)
            ctx.conversation_id = conv_id
            ctx.extra["prompt"] = prompt
            model_id = body.get("model")
            thinking_req = body.get("thinking")
            raw_use_dsh = body.get("useDsh")
            task_id = f"task-{secrets.token_hex(6)}"
            cancel_ev = asyncio.Event()

            # Run L3 Plugin Hooks (before_prompt + resolve_mcp_servers)
            system_parts = await self.plugins.run_before_prompt(ctx, [])
            l3_mcps = await self.plugins.run_resolve_mcp_servers(ctx)

            # Unified DSH-first routing: use L1 DSH by default whenever installed so
            # tools, memory, and streaming stay under one consistent engine.
            # Callers may still pass useDsh=False for direct SSE fallback.
            if raw_use_dsh is None:
                use_dsh = bool(self.engine.resolve_runtime().exists)
            else:
                use_dsh = bool(raw_use_dsh)

            # Load unified multi-turn conversation history for this owner + conversation
            conv_key = f"{ctx.owner_key}:{conv_id}"
            history_items = self.storage.get("conversations", conv_key, [])
            recent_history = history_items[-16:] if isinstance(history_items, list) else []

            # Prepare loopback ModelStreamProxy & browser MCP runtime env for DSH mode
            listen_port = int(os.environ.get("MIRROR_PORT") or (request.url.port or 8791))
            loopback_base = f"http://127.0.0.1:{listen_port}"
            proxy_tok = secrets.token_urlsafe(16)
            self._proxy_contexts[proxy_tok] = {
                "model_id": model_id,
                "thinking_req": thinking_req,
                "owner_key": ctx.owner_key,
                "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
            }
            proxy_base_url = f"{loopback_base}/internal/llm/{proxy_tok}/v1"
            daemon_proxy_base_url = f"{loopback_base}/internal/llm/{self._daemon_proxy_secret}/v1"
            runtime_env = {
                "MIO_L2_LOOPBACK_URL": loopback_base,
                "MUSE_TENANT_ID": ctx.tenant_id,
                "MUSE_USER_ID": ctx.user_id,
                "MUSE_CONVERSATION_ID": conv_id,
                "MUSE_SESSION_TOKEN": ctx.session_token,
                "MIO_LANG": ctx.lang or "zh-TW",
            }

            ws_channel = self.ws_hub.channel_key(ctx.owner_key, conv_id)

            async def emit(event: dict[str, Any]) -> None:
                await self.ws_hub.broadcast(ws_channel, event)
                await self.plugins.emit_task_event(ctx, event)

            async def runner() -> None:
                try:
                    result = await run_streaming_task(
                        engine=self.engine,
                        projector=self.projector,
                        registry=self.models,
                        ctx=ctx,
                        task_id=task_id,
                        prompt=prompt,
                        system_parts=system_parts,
                        history=recent_history,
                        model_id=model_id,
                        thinking_req=thinking_req,
                        l3_mcps=l3_mcps,
                        emit=emit,
                        cancel_event=cancel_ev,
                        use_dsh=use_dsh,
                        proxy_base_url=proxy_base_url,
                        proxy_tok=proxy_tok,
                        daemon=self.daemon,
                        daemon_proxy_base_url=daemon_proxy_base_url,
                        runtime_env=runtime_env,
                    )
                    pctx_now = self._proxy_contexts.get(proxy_tok) or {}
                    usage = result.get("usage") or pctx_now.get("usage") or {}
                    result["usage"] = usage
                    raw_tokens = int(usage.get("total_tokens") or usage.get("totalTokens") or 0)
                    resolved_model = result.get("model") or model_id
                    final_reply = str(result.get("finalText") or "").strip()
                    if result.get("ok") and final_reply:
                        cur_hist = self.storage.get("conversations", conv_key, [])
                        if not isinstance(cur_hist, list):
                            cur_hist = []
                        now_ms = int(time.time() * 1000)
                        cur_hist.append({"role": "user", "content": prompt, "ts": now_ms})
                        cur_hist.append({"role": "assistant", "content": final_reply, "ts": now_ms})
                        self.storage.set("conversations", conv_key, cur_hist[-40:])
                    self._record_trace(ctx, task_id, prompt, result)
                    # L2 is billing-agnostic: emit neutral raw token telemetry upward to L3 plugins.
                    await self.plugins.emit_task_event(
                        ctx,
                        {
                            "type": "task.completed",
                            "taskId": task_id,
                            "model": resolved_model,
                            "usage": usage,
                            "rawTokens": raw_tokens,
                            "result": result,
                        },
                    )
                finally:
                    self._active_tasks.pop(task_id, None)
                    self._proxy_contexts.pop(proxy_tok, None)

            bg = asyncio.create_task(runner())
            self._active_tasks[task_id] = (bg, cancel_ev, ctx.owner_key)
            return JSONResponse({"ok": True, "taskId": task_id, "conversationId": conv_id, "streaming": True, "useDsh": use_dsh})

        @app.post("/internal/llm/{proxy_tok}/v1/chat/completions")
        async def internal_llm_proxy(request: Request, proxy_tok: str) -> Any:
            """Loopback-only ModelStreamProxy so DSH inherits L2's 4-mode thinking matrix."""
            peer = (request.client.host if request.client else "") or ""
            if (
                peer not in ("127.0.0.1", "::1", "localhost")
                or request.headers.get("x-forwarded-for")
                or request.headers.get("x-real-ip")
            ):
                return JSONResponse({"ok": False, "error": "FORBIDDEN"}, status_code=403)
            body = await request.json()
            resolved_tok = proxy_tok
            if proxy_tok == self._daemon_proxy_secret:
                resolved_tok = ""
                msgs = body.get("messages")
                if isinstance(msgs, list):
                    for m in msgs:
                        if not isinstance(m, dict):
                            continue
                        content = m.get("content")
                        if isinstance(content, str):
                            match = _MIO_PT_RE.search(content)
                            if match:
                                if not resolved_tok:
                                    resolved_tok = match.group(1)
                                m["content"] = _MIO_PT_RE.sub("", content)
                        elif isinstance(content, list):
                            for part in content:
                                if isinstance(part, dict) and isinstance(part.get("text"), str):
                                    match = _MIO_PT_RE.search(part["text"])
                                    if match:
                                        if not resolved_tok:
                                            resolved_tok = match.group(1)
                                        part["text"] = _MIO_PT_RE.sub("", part["text"])
            pctx = self._proxy_contexts.get(resolved_tok)
            if not pctx:
                return JSONResponse({"ok": False, "error": "INVALID_PROXY_TOKEN"}, status_code=401)
            model_id = pctx.get("model_id") or body.get("model")
            adapted = self.models.apply_thinking_params(body, model_id, pctx.get("thinking_req"))
            model_vars = self.engine.load_model_env()
            base_url = (model_vars.get("DEEPSEEK_BASE_URL") or model_vars.get("OPENAI_BASE_URL") or "https://api.deepseek.com/v1").rstrip("/")
            api_key = model_vars.get("DEEPSEEK_API_KEY") or model_vars.get("OPENAI_API_KEY") or ""
            upstream = f"{base_url}/chat/completions" if not base_url.endswith("/chat/completions") else base_url
            headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

            if adapted.get("stream"):
                adapted.setdefault("stream_options", {"include_usage": True})

                async def _stream_gen():
                    buf = ""
                    async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=15.0)) as client:
                        async with client.stream("POST", upstream, json=adapted, headers=headers) as resp:
                            async for chunk in resp.aiter_bytes():
                                yield chunk
                                try:
                                    buf += chunk.decode("utf-8", errors="ignore")
                                    while "\n" in buf:
                                        line, buf = buf.split("\n", 1)
                                        line = line.strip()
                                        if line.startswith("data:") and line[5:].strip() not in ("", "[DONE]"):
                                            obj = json.loads(line[5:].strip())
                                            u = obj.get("usage")
                                            if isinstance(u, dict) and (u.get("total_tokens") or u.get("prompt_tokens")):
                                                acc = pctx.setdefault("usage", {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0})
                                                acc["prompt_tokens"] += int(u.get("prompt_tokens") or 0)
                                                acc["completion_tokens"] += int(u.get("completion_tokens") or 0)
                                                acc["total_tokens"] += int(u.get("total_tokens") or 0)
                                except Exception:
                                    pass

                return StreamingResponse(_stream_gen(), media_type="text/event-stream")

            async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=15.0)) as client:
                resp = await client.post(upstream, json=adapted, headers=headers)
                data = resp.json()
                u = data.get("usage") if isinstance(data, dict) else None
                if isinstance(u, dict) and (u.get("total_tokens") or u.get("prompt_tokens")):
                    acc = pctx.setdefault("usage", {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0})
                    acc["prompt_tokens"] += int(u.get("prompt_tokens") or 0)
                    acc["completion_tokens"] += int(u.get("completion_tokens") or 0)
                    acc["total_tokens"] += int(u.get("total_tokens") or 0)
                return JSONResponse(data, status_code=resp.status_code)

        @app.post("/internal/llm/{proxy_tok}/v1/messages")
        async def internal_anthropic_messages_proxy(request: Request, proxy_tok: str) -> Any:
            """Loopback-only Anthropic Messages API proxy for DSH `llm-deepseek`."""
            peer = (request.client.host if request.client else "") or ""
            if (
                peer not in ("127.0.0.1", "::1", "localhost")
                or request.headers.get("x-forwarded-for")
                or request.headers.get("x-real-ip")
            ):
                return JSONResponse({"ok": False, "error": "FORBIDDEN"}, status_code=403)
            body = await request.json()
            resolved_tok = proxy_tok
            if proxy_tok == self._daemon_proxy_secret:
                resolved_tok = ""
                msgs = body.get("messages")
                if isinstance(msgs, list):
                    for m in msgs:
                        if not isinstance(m, dict):
                            continue
                        content = m.get("content")
                        if isinstance(content, str):
                            match = _MIO_PT_RE.search(content)
                            if match:
                                if not resolved_tok:
                                    resolved_tok = match.group(1)
                                m["content"] = _MIO_PT_RE.sub("", content)
                        elif isinstance(content, list):
                            for part in content:
                                if isinstance(part, dict) and isinstance(part.get("text"), str):
                                    match = _MIO_PT_RE.search(part["text"])
                                    if match:
                                        if not resolved_tok:
                                            resolved_tok = match.group(1)
                                        part["text"] = _MIO_PT_RE.sub("", part["text"])
            pctx = self._proxy_contexts.get(resolved_tok)
            if not pctx:
                return JSONResponse({"ok": False, "error": "INVALID_PROXY_TOKEN"}, status_code=401)

            model_id = pctx.get("model_id") or body.get("model")
            spec = self.models.get(model_id)
            adapted = dict(body)
            if model_id:
                adapted["model"] = spec.upstream_model or spec.id

            treq = pctx.get("thinking_req")
            if isinstance(treq, dict) and spec.thinking.mode == "toggleable":
                if treq.get("enabled") is False:
                    adapted["thinking"] = {"type": "disabled"}
                elif treq.get("enabled") is True and "thinking" not in adapted:
                    adapted["thinking"] = {"type": "enabled", "budget_tokens": 4096}
            elif spec.thinking.mode == "none":
                adapted.pop("thinking", None)

            model_vars = self.engine.load_model_env()
            base_url = (
                model_vars.get("DEEPSEEK_BASE_URL")
                or model_vars.get("OPENAI_BASE_URL")
                or "https://api.deepseek.com/anthropic/v1"
            ).rstrip("/")
            api_key = model_vars.get("DEEPSEEK_API_KEY") or model_vars.get("OPENAI_API_KEY") or ""
            upstream = f"{base_url}/messages" if not base_url.endswith("/messages") else base_url

            headers: dict[str, str] = {"Content-Type": "application/json"}
            if api_key:
                headers["x-api-key"] = api_key
                headers["Authorization"] = f"Bearer {api_key}"
            for passthrough in ("anthropic-version", "anthropic-beta", "user-agent"):
                val = request.headers.get(passthrough)
                if val:
                    headers[passthrough] = val

            if adapted.get("stream"):
                async def _anthropic_stream_gen():
                    buf = ""
                    async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=15.0)) as client:
                        async with client.stream("POST", upstream, json=adapted, headers=headers) as resp:
                            async for chunk in resp.aiter_bytes():
                                yield chunk
                                try:
                                    buf += chunk.decode("utf-8", errors="ignore")
                                    while "\n" in buf:
                                        line, buf = buf.split("\n", 1)
                                        line = line.strip()
                                        if line.startswith("data:") and line[5:].strip() not in ("", "[DONE]"):
                                            obj = json.loads(line[5:].strip())
                                            u = None
                                            if isinstance(obj.get("usage"), dict):
                                                u = obj["usage"]
                                            elif isinstance(obj.get("message"), dict) and isinstance(obj["message"].get("usage"), dict):
                                                u = obj["message"]["usage"]
                                            if u:
                                                acc = pctx.setdefault("usage", {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0})
                                                inp = int(u.get("input_tokens") or 0)
                                                out = int(u.get("output_tokens") or 0)
                                                if inp:
                                                    acc["prompt_tokens"] += inp
                                                if out:
                                                    acc["completion_tokens"] += out
                                                acc["total_tokens"] = acc["prompt_tokens"] + acc["completion_tokens"]
                                except Exception:
                                    pass

                return StreamingResponse(_anthropic_stream_gen(), media_type="text/event-stream")

            async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=15.0)) as client:
                resp = await client.post(upstream, json=adapted, headers=headers)
                data = resp.json()
                u = data.get("usage") if isinstance(data, dict) else None
                if isinstance(u, dict):
                    acc = pctx.setdefault("usage", {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0})
                    acc["prompt_tokens"] += int(u.get("input_tokens") or 0)
                    acc["completion_tokens"] += int(u.get("output_tokens") or 0)
                    acc["total_tokens"] = acc["prompt_tokens"] + acc["completion_tokens"]
                return JSONResponse(data, status_code=resp.status_code)

        @app.get("/api/mirror/conversations/{conv_id}/history")
        async def get_conversation_history(request: Request, conv_id: str) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            items = self.storage.get("conversations", f"{ctx.owner_key}:{conv_id}", [])
            return {"ok": True, "conversationId": conv_id, "messages": items if isinstance(items, list) else []}

        @app.post("/api/mirror/agent/cancel")
        async def cancel_agent(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            body = await request.json() if await request.body() else {}
            task_id = body.get("taskId")
            cancelled = 0
            if task_id and task_id in self._active_tasks:
                _, ev, owner = self._active_tasks[task_id]
                if owner == ctx.owner_key:
                    ev.set()
                    cancelled = 1
            elif not task_id:
                for _, (_, ev, owner) in list(self._active_tasks.items()):
                    if owner == ctx.owner_key:
                        ev.set()
                        cancelled += 1
            return {"ok": True, "cancelled": cancelled}

        # ---- Native Python Browser Sandbox + Live CDP Screencast ----
        @app.post("/api/mirror/sandbox/acquire")
        async def acquire_sandbox(request: Request) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            body = await request.json() if await request.body() else {}
            initial_url = body.get("initialUrl") or body.get("url")
            conv_id = str(body.get("conversationId") or ctx.conversation_id)
            try:
                sess = await self.browser_sandbox.create_session(
                    owner_key=ctx.owner_key,
                    conversation_id=conv_id,
                    initial_url=str(initial_url) if initial_url else None,
                )
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": "INVALID_URL", "message": str(exc)}, status_code=400)
            except Exception as exc:
                return JSONResponse({"ok": False, "error": "BROWSER_UNAVAILABLE", "message": str(exc)}, status_code=503)

            payload = {
                "ok": True,
                "sessionId": sess.session_id,
                "token": sess.token,
                "wsPath": f"/ws/mirror/{sess.session_id}",
                "url": sess.current_url,
                "width": sess.width,
                "height": sess.height,
            }
            await self.ws_hub.broadcast(
                self.ws_hub.channel_key(ctx.owner_key, conv_id),
                {
                    "type": "sandbox.ready",
                    "sessionId": sess.session_id,
                    "token": sess.token,
                    "wsPath": f"/ws/mirror/{sess.session_id}",
                    "url": sess.current_url,
                    "ts": int(time.time() * 1000),
                },
            )
            return JSONResponse(payload)

        @app.get("/api/mirror/sessions")
        async def list_sessions(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            await self.browser_sandbox.reap_idle()
            return {"ok": True, "sessions": self.browser_sandbox.list_for_owner(ctx.owner_key)}

        @app.delete("/api/mirror/sessions/{session_id}")
        async def delete_session(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            await self.browser_sandbox.close_session(session_id)
            return JSONResponse({"ok": True, "sessionId": session_id, "closed": True})

        @app.post("/api/mirror/sandbox/{session_id}/navigate")
        async def sandbox_navigate(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json()
            try:
                res = await self.browser_sandbox.navigate(session_id, str(body.get("url") or ""))
                return JSONResponse(res)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": "INVALID_URL", "message": str(exc)}, status_code=400)

        @app.post("/api/mirror/sandbox/{session_id}/extract")
        async def sandbox_extract(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            res = await self.browser_sandbox.extract_page_text(session_id, int(body.get("maxChars") or 8000))
            return JSONResponse({"ok": True, **res})

        @app.websocket("/ws/mirror/{session_id}")
        async def screencast_ws(websocket: WebSocket, session_id: str) -> None:
            sess = self.browser_sandbox.get(session_id)
            if not sess:
                await websocket.close(code=4404)
                return
            raw_proto = websocket.headers.get("sec-websocket-protocol") or ""
            offered = [p.strip() for p in raw_proto.split(",") if p.strip()]
            chosen = ""
            token = ""
            for p in offered:
                if p.startswith("bearer."):
                    chosen = p
                    token = p[len("bearer.") :]
                    break
            if not token or token != sess.token:
                await websocket.close(code=4401)
                return

            await websocket.accept(subprotocol=chosen)
            sess.viewers.add(websocket)
            try:
                await websocket.send_json(
                    {
                        "type": "hello",
                        "channel": "sandbox.screencast",
                        "sessionId": session_id,
                        "width": sess.width,
                        "height": sess.height,
                        "url": sess.current_url,
                    }
                )
                if sess.last_frame:
                    await websocket.send_bytes(sess.last_frame)
                while True:
                    msg = await websocket.receive_json()
                    if isinstance(msg, dict):
                        if msg.get("type") == "ping":
                            await websocket.send_json({"type": "pong", "ts": msg.get("ts")})
                        else:
                            await self.browser_sandbox.handle_viewer_input(session_id, msg)
            except WebSocketDisconnect:
                pass
            except Exception:
                pass
            finally:
                sess.viewers.discard(websocket)

        @app.get("/api/mirror/sandbox/pending")
        async def list_pending_sandbox(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            items = [
                {k: v for k, v in r.items() if k != "future"}
                for r in self._pending_sandbox.values()
                if r.get("ownerKey") == ctx.owner_key and r.get("conversationId") == ctx.conversation_id
            ]
            return {"ok": True, "requests": items}

        @app.post("/api/mirror/sandbox/{request_id}/approve")
        async def approve_sandbox(request: Request, request_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            entry = self._pending_sandbox.get(request_id)
            if entry and entry.get("ownerKey") != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "FORBIDDEN"}, status_code=403)
            self._pending_sandbox.pop(request_id, None)
            if entry and isinstance(entry.get("future"), asyncio.Future) and not entry["future"].done():
                entry["future"].set_result(True)
            return JSONResponse({"ok": True, "requestId": request_id, "status": "approved"})

        @app.post("/api/mirror/sandbox/{request_id}/deny")
        async def deny_sandbox(request: Request, request_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            entry = self._pending_sandbox.get(request_id)
            if entry and entry.get("ownerKey") != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "FORBIDDEN"}, status_code=403)
            self._pending_sandbox.pop(request_id, None)
            if entry and isinstance(entry.get("future"), asyncio.Future) and not entry["future"].done():
                entry["future"].set_result(False)
            return JSONResponse({"ok": True, "requestId": request_id, "status": "denied"})

        @app.get("/api/mirror/approval-scopes")
        async def get_approval_scopes(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            return self.storage.get("approval_scopes", ctx.owner_key, {"auto": False, "sites": {}})

        @app.post("/api/mirror/approval-scopes/auto")
        async def set_approval_auto(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            body = await request.json()
            cur = self.storage.get("approval_scopes", ctx.owner_key, {"auto": False, "sites": {}})
            cur["auto"] = bool(body.get("on"))
            self.storage.set("approval_scopes", ctx.owner_key, cur)
            return {"ok": True, **cur}

        @app.get("/api/mirror/traces")
        async def list_traces(request: Request, limit: int = 20) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            items = self.storage.get("traces", ctx.owner_key, [])
            return {"ok": True, "traces": items[: max(1, min(limit, 100))]}

        @app.get("/api/mirror/traces/stats")
        async def trace_stats(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            items = self.storage.get("traces", ctx.owner_key, [])
            return {
                "ok": True,
                "total": len(items),
                "done": sum(1 for x in items if x.get("status") == "done"),
                "error": sum(1 for x in items if x.get("status") != "done"),
            }

        @app.get("/api/mirror/tasks/{task_id}/trace")
        async def get_task_trace(request: Request, task_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            items = self.storage.get("traces", ctx.owner_key, [])
            for tr in items:
                if tr.get("taskId") == task_id:
                    return JSONResponse({"ok": True, **tr})
            return JSONResponse({"ok": False, "error": "TRACE_NOT_FOUND"}, status_code=404)
