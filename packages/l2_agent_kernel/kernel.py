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
import contextlib
import hashlib
import hmac
import json
import httpx

SESSION_TTL_MS = 7 * 24 * 3600 * 1000
import os
import re
import secrets
import time
from collections import deque
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response, StreamingResponse

from packages.l1_dsh_engine.daemon import DshDaemonClient
from packages.l1_dsh_engine.engine import DshEngine
from packages.l2_agent_kernel.browser_sandbox import BrowserSandboxManager, BrowserSessionConflictError
from packages.l2_agent_kernel.public_curl_sandbox import PublicCurlSandbox
from packages.l2_agent_kernel.script_sandbox import ScriptSandboxManager
from packages.l2_agent_kernel.user_files import UserFileStore
from packages.l2_agent_kernel.llm_proxy import mount_llm_proxy_routes
from packages.l2_agent_kernel.mcp_projector import McpProjector
from packages.l2_agent_kernel.models import ModelRegistry
from packages.l2_agent_kernel.plugins import KernelPlugin, PluginHost, TenantContext
from packages.l2_agent_kernel.storage import JsonFileStorage, StorageAdapter
from packages.l2_agent_kernel.streaming import run_streaming_task


def _normalize_lang(raw: str | None) -> str:
    s = (raw or "").strip().lower()
    if not s:
        return ""
    # Take primary tag if Accept-Language list
    primary = s.split(",")[0].split(";")[0].strip()
    if primary.startswith("en"):
        return "en"
    if primary.startswith("zh"):
        return "zh-CN"
    return ""


class ControlWsHub:
    """Manages per-(owner_key, conv_id) Control WS/SSE and per-owner global multiplexed SSE."""

    def __init__(self) -> None:
        self._tokens: dict[str, tuple[str, str, float]] = {}  # token -> (owner_key, conv_id, expires_at)
        self._sockets: dict[str, set[WebSocket]] = {}  # channel_key (owner_key:conv_id) -> sockets
        self._sse_queues: dict[str, set[asyncio.Queue[dict[str, Any]]]] = {}
        # Single-user global multiplexed SSE (bypasses HTTP/1.1 6-connection limit)
        self._owner_sse_queues: dict[str, set[asyncio.Queue[dict[str, Any]]]] = {}
        self._owner_seq: dict[str, int] = {}
        self._owner_ring: dict[str, deque[tuple[int, dict[str, Any]]]] = {}

    @staticmethod
    def channel_key(owner_key: str, conv_id: str) -> str:
        return f"{owner_key}:{conv_id}"

    def attach_owner_sse(self, owner_key: str, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._owner_sse_queues.setdefault(owner_key, set()).add(q)

    def detach_owner_sse(self, owner_key: str, q: asyncio.Queue[dict[str, Any]]) -> None:
        bucket = self._owner_sse_queues.get(owner_key)
        if bucket:
            bucket.discard(q)
            if not bucket:
                self._owner_sse_queues.pop(owner_key, None)

    def replay_owner(self, owner_key: str, after_seq: int) -> list[dict[str, Any]]:
        ring = self._owner_ring.get(owner_key)
        if not ring or after_seq < 0:
            return []
        return [ev for seq, ev in ring if seq > after_seq]

    async def broadcast_owner(self, owner_key: str, event: dict[str, Any]) -> None:
        seq = self._owner_seq.get(owner_key, 0) + 1
        self._owner_seq[owner_key] = seq
        stamped = {**event, "seq": seq}
        ring = self._owner_ring.setdefault(owner_key, deque(maxlen=250))
        ring.append((seq, stamped))
        bucket = list(self._owner_sse_queues.get(owner_key, ()))
        for q in bucket:
            try:
                q.put_nowait(stamped)
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait(stamped)
                except Exception:
                    pass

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

    def attach_sse(self, channel_key: str, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._sse_queues.setdefault(channel_key, set()).add(q)

    def detach_sse(self, channel_key: str, q: asyncio.Queue[dict[str, Any]]) -> None:
        bucket = self._sse_queues.get(channel_key)
        if bucket:
            bucket.discard(q)
            if not bucket:
                self._sse_queues.pop(channel_key, None)

    async def broadcast(self, channel_key: str, event: dict[str, Any]) -> None:
        bucket = list(self._sockets.get(channel_key, ()))
        dead: list[WebSocket] = []
        for ws in bucket:
            try:
                await ws.send_json(event)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.detach(channel_key, ws)

        sse_bucket = list(self._sse_queues.get(channel_key, ()))
        for q in sse_bucket:
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass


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
        self.file_store = UserFileStore(self.data_dir, storage=self.storage)
        self.models = model_registry or ModelRegistry()
        self.projector = McpProjector(
            self.engine,
            curl_mcp_enabled=curl_mcp_enabled,
            empty_sandbox_dir=self.data_dir / "empty-sandbox",
        )
        self.browser_sandbox = BrowserSandboxManager()
        self._v4_browser_url = os.environ.get("SANDBOX_BROWSER_URL", "http://127.0.0.1:8902").rstrip("/")
        self._v4_sessions: dict[str, dict[str, Any]] = {}
        self.script_sandbox = ScriptSandboxManager()
        self._sandbox_reaper_task: asyncio.Task[None] | None = None
        self._wakeup_buffers: dict[str, dict[str, Any]] = {}
        self.public_curl_sandbox = PublicCurlSandbox()
        self.daemon = DshDaemonClient(self.engine)
        self._daemon_proxy_secret = secrets.token_urlsafe(24)
        self._daemon_warmup_task: asyncio.Task[Any] | None = None
        self.plugins = PluginHost()
        self.ws_hub = ControlWsHub()

        # task_id -> (asyncio.Task, cancel_event, owner_key, conversation_id)
        self._active_tasks: dict[str, tuple[asyncio.Task[Any], asyncio.Event, str, str]] = {}
        self._session_locks: dict[str, asyncio.Lock] = {}
        self._live_terminal_runs: dict[str, dict[str, dict[str, Any]]] = {}
        self._guest_rate_hits: dict[str, deque[float]] = {}
        self._pending_sandbox: dict[str, dict[str, Any]] = {}
        self._proxy_contexts: dict[str, dict[str, Any]] = {}
        self._wakeup_proxy_contexts: dict[str, tuple[dict[str, Any], float]] = {}
        self._l1_status: dict[str, Any] = {}
        self.app: FastAPI | None = None

    def _get_session_lock(self, conv_key: str) -> asyncio.Lock:
        lock = self._session_locks.get(conv_key)
        if lock is None:
            lock = asyncio.Lock()
            self._session_locks[conv_key] = lock
            if len(self._session_locks) > 500:
                for k, lk in list(self._session_locks.items()):
                    if not lk.locked() and k != conv_key:
                        self._session_locks.pop(k, None)
                        if len(self._session_locks) <= 300:
                            break
        return lock

    @staticmethod
    def _is_secure_request(request: Request) -> bool:
        xf_proto = (request.headers.get("x-forwarded-proto") or "").strip().lower()
        return request.url.scheme == "https" or xf_proto == "https"

    def get_session_token_from_request(self, request: Request) -> str:
        cookie_tok = (request.cookies.get("__Host-sid") or request.cookies.get("mio_sid") or "").strip()
        if cookie_tok:
            return cookie_tok
        auth_hdr = (request.headers.get("authorization") or "").strip()
        bearer = auth_hdr[7:].strip() if auth_hdr.lower().startswith("bearer ") else ""
        return (request.headers.get("x-session-token") or bearer or "").strip()

    def set_session_cookie(self, response: Response, request: Request, token: str) -> None:
        secure = self._is_secure_request(request)
        name = "__Host-sid" if secure else "mio_sid"
        response.set_cookie(
            key=name,
            value=token,
            path="/",
            max_age=7 * 24 * 3600,
            httponly=True,
            secure=secure,
            samesite="lax",
        )

    def clear_session_cookie(self, response: Response, request: Request) -> None:
        secure = self._is_secure_request(request)
        response.delete_cookie(key="__Host-sid", path="/", secure=True, httponly=True, samesite="lax")
        response.delete_cookie(key="mio_sid", path="/", secure=secure, httponly=True, samesite="lax")

    def check_guest_rate_limit(self, ip: str, *, max_per_hour: int = 20) -> bool:
        """Sliding-window guest creation limiter (generous burst for shared Wi-Fi)."""
        now = time.time()
        if len(self._guest_rate_hits) > 2000:
            stale_ips = [k for k, dq in self._guest_rate_hits.items() if not dq or (now - dq[-1]) > 3600.0]
            for k in stale_ips:
                self._guest_rate_hits.pop(k, None)
        bucket = self._guest_rate_hits.setdefault(ip, deque())
        while bucket and (now - bucket[0]) > 3600.0:
            bucket.popleft()
        if len(bucket) >= max_per_hour:
            return False
        bucket.append(now)
        return True

    def get_client_ip(self, request: Request) -> str:
        peer = (request.client.host if request.client else "127.0.0.1") or "127.0.0.1"
        trust_proxy = peer in ("127.0.0.1", "::1", "localhost") or (os.environ.get("MIO_TRUST_PROXY") or "").strip() in (
            "1",
            "true",
            "yes",
        )
        if trust_proxy:
            cf_ip = (request.headers.get("cf-connecting-ip") or "").strip()
            if cf_ip:
                return cf_ip
        # Ignore X-Forwarded-For to prevent client IP spoofing against guest rate limits.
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
        sess_tok = self.get_session_token_from_request(request)

        tenant_id = (request.headers.get("x-tenant-id") or "default").strip() or "default"
        claimed_user = (request.headers.get("x-user-id") or "anon").strip() or "anon"
        conv_id = (request.headers.get("x-conversation-id") or "conv-default").strip() or "conv-default"

        # Enforce server-side session TTL and never trust unauthenticated X-User-Id / X-Tenant-Id headers.
        authenticated = False
        if sess_tok:
            sess = self.storage.get("auth_sessions", sess_tok)
            created_at = int(sess.get("createdAt") or 0) if isinstance(sess, dict) else 0
            expired = bool(created_at and (int(time.time() * 1000) - created_at) > SESSION_TTL_MS)
            if isinstance(sess, dict) and sess.get("userId") and not expired:
                tenant_id = str(sess.get("tenantId") or "default")
                claimed_user = str(sess["userId"])
                authenticated = True
            else:
                if expired:
                    self.storage.delete("auth_sessions", sess_tok)
                sess_tok = ""
                claimed_user = "anon"
                tenant_id = "default"

        if not authenticated:
            peer = (request.client.host if request.client else "") or ""
            internal_hdr = (request.headers.get("x-internal-secret") or "").strip()
            is_internal = (
                peer in ("127.0.0.1", "::1", "localhost")
                and not request.headers.get("cf-connecting-ip")
                and bool(internal_hdr)
                and hmac.compare_digest(internal_hdr, self._daemon_proxy_secret)
            )
            if not is_internal:
                claimed_user = "anon"
                tenant_id = "default"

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
                include_script=False,
                include_docs=False,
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

        prev_lifespan = fastapi_app.router.lifespan_context

        @contextlib.asynccontextmanager
        async def _kernel_lifespan(app_instance: FastAPI):
            async with prev_lifespan(app_instance):
                if await self.public_curl_sandbox.ensure_started():
                    self.projector.set_curl_sandbox_env(
                        self.public_curl_sandbox.base_url,
                        self.public_curl_sandbox.secret,
                    )
                listen_port = int(os.environ.get("MIRROR_PORT") or 8791)
                self.daemon.set_wakeup_callback(self._handle_dsh_wakeup_event)
                self.daemon.set_extra_env(
                    {
                        "MIO_L2_LOOPBACK_URL": f"http://127.0.0.1:{listen_port}",
                        "MIO_INTERNAL_SECRET": self._daemon_proxy_secret,
                    }
                )
                self._sandbox_reaper_task = asyncio.create_task(self._sandbox_reaper_loop())
                flag = (os.environ.get("MIO_PREWARM_DAEMON") or "1").strip().lower()
                if flag not in ("0", "false", "no", "off") and os.environ.get("MIRROR_PORT"):
                    self._daemon_warmup_task = asyncio.create_task(self.prewarm_daemon())
                await self.plugins.run_startup(self)
                try:
                    yield
                finally:
                    await self.stop()

        fastapi_app.router.lifespan_context = _kernel_lifespan
        return fastapi_app

    async def stop(self) -> None:
        await self.plugins.run_shutdown()
        for _, (_, cancel_ev, _, *_) in list(self._active_tasks.items()):
            cancel_ev.set()
        if self._sandbox_reaper_task and not self._sandbox_reaper_task.done():
            self._sandbox_reaper_task.cancel()
        if self._daemon_warmup_task and not self._daemon_warmup_task.done():
            self._daemon_warmup_task.cancel()
        await self.daemon.stop()
        await self.browser_sandbox.close_all()
        await self.script_sandbox.close_all()
        await self.public_curl_sandbox.stop()

    async def _sandbox_reaper_loop(self) -> None:
        """Sweep idle browser & script sandboxes every 60s (enforcing their 10-min / 600s TTL)."""
        try:
            while True:
                await asyncio.sleep(60.0)
                try:
                    await self.browser_sandbox.reap_idle()
                except Exception:
                    pass
                try:
                    await self.script_sandbox.reap_idle()
                except Exception:
                    pass
                try:
                    self.file_store.reap_expired_temp_files()
                except Exception:
                    pass
        except asyncio.CancelledError:
            return

    async def _handle_dsh_wakeup_event(self, ev: dict[str, Any]) -> None:
        """Bridge native DSH tool-jobs wakeup turns back to the conversation WS & history."""
        owner_key = str(ev.get("ownerKey") or "").strip()
        conv_id = str(ev.get("conversationId") or "").strip()
        wake_id = str(ev.get("wakeupId") or "wake")
        if not owner_key or not conv_id:
            return
        ws_channel = self.ws_hub.channel_key(owner_key, conv_id)
        buf = self._wakeup_buffers.setdefault(
            wake_id,
            {"messageId": f"msg-wake-{wake_id}", "text": ""},
        )
        etype = str(ev.get("type") or "")
        now_ms = int(time.time() * 1000)

        if etype == "text" and ev.get("delta") is True:
            delta = str(ev.get("text") or "")
            buf["text"] += delta
            payload = {
                "type": "chat.message",
                "role": "agent",
                "wakeup": True,
                "taskId": wake_id,
                "messageId": buf["messageId"],
                "conversationId": conv_id,
                "text": delta,
                "stream": "delta",
                "ts": now_ms,
            }
            await self.ws_hub.broadcast(ws_channel, payload)
            await self.ws_hub.broadcast_owner(owner_key, payload)
        elif etype in ("tool_call", "tool_result"):
            payload = {
                "type": f"agent.{etype}",
                "wakeup": True,
                "taskId": wake_id,
                "conversationId": conv_id,
                **{k: v for k, v in ev.items() if k not in ("type", "wakeup")},
                "ts": now_ms,
            }
            await self.ws_hub.broadcast(ws_channel, payload)
            await self.ws_hub.broadcast_owner(owner_key, payload)
        elif etype == "final":
            self._wakeup_buffers.pop(wake_id, None)
            final_text = str(ev.get("text") or buf.get("text") or "").strip()
            if not final_text:
                return
            payload = {
                "type": "chat.message",
                "role": "agent",
                "wakeup": True,
                "taskId": wake_id,
                "messageId": buf["messageId"],
                "conversationId": conv_id,
                "text": final_text,
                "stream": "snapshot",
                "ts": now_ms,
            }
            await self.ws_hub.broadcast(ws_channel, payload)
            await self.ws_hub.broadcast_owner(owner_key, payload)
            try:
                ctx = TenantContext(
                    tenant_id=str(ev.get("tenantId") or "default"),
                    user_id=str(ev.get("userId") or "anon"),
                    conversation_id=conv_id,
                    owner_key=owner_key,
                )
                await self.plugins.emit_task_event(ctx, payload)
            except Exception:
                pass

    async def run_background_prompt(
        self,
        ctx: TenantContext,
        prompt: str,
        *,
        model_id: str | None = None,
    ) -> dict[str, Any]:
        """Run a prompt headlessly (used by L3 scheduled tasks & automated triggers)."""
        task_id = f"schtask-{secrets.token_hex(6)}"
        conv_id = ctx.conversation_id or f"conv-sch-{secrets.token_hex(4)}"
        ctx.extra["prompt"] = prompt
        system_parts = await self.plugins.run_before_prompt(ctx, [])
        l3_mcps = await self.plugins.run_resolve_mcp_servers(ctx)
        use_dsh = bool(self.engine.resolve_runtime().exists)
        listen_port = int(os.environ.get("MIRROR_PORT") or 8791)
        loopback_base = f"http://127.0.0.1:{listen_port}"
        proxy_tok = secrets.token_urlsafe(16)
        self._proxy_contexts[proxy_tok] = {
            "model_id": model_id,
            "thinking_req": {"enabled": False},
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
            "MIO_INTERNAL_SECRET": self._daemon_proxy_secret,
            "MIO_LANG": ctx.lang or "zh-CN",
        }
        cancel_ev = asyncio.Event()

        async def emit(event: dict[str, Any]) -> None:
            await self.plugins.emit_task_event(ctx, event)

        try:
            result = await run_streaming_task(
                engine=self.engine,
                projector=self.projector,
                registry=self.models,
                ctx=ctx,
                task_id=task_id,
                prompt=prompt,
                system_parts=system_parts,
                history=[],
                model_id=model_id,
                thinking_req={"enabled": False},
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
            self._record_trace(ctx, task_id, prompt, result)
            await self.plugins.emit_task_event(
                ctx,
                {
                    "type": "task.completed",
                    "taskId": task_id,
                    "model": result.get("model") or model_id or "",
                    "usage": usage,
                    "rawTokens": int(usage.get("total_tokens") or usage.get("totalTokens") or 0),
                    "result": result,
                },
            )
            return result
        finally:
            _popped = self._proxy_contexts.pop(proxy_tok, None)
            if _popped is not None:
                _now = time.time()
                self._wakeup_proxy_contexts[proxy_tok] = (_popped, _now + 600.0)
                for _k in [k for k, (_, exp) in self._wakeup_proxy_contexts.items() if exp <= _now]:
                    self._wakeup_proxy_contexts.pop(_k, None)

    def _append_script_log(
        self,
        owner_key: str,
        session_id: str,
        *,
        cmd: str,
        output: str,
        language: str = "bash",
        ok: bool = True,
        duration_ms: int = 0,
        call_id: str = "",
    ) -> None:
        clean_cmd = str(cmd or "").strip()[:8000]
        clean_out = str(output or "")[:12000]
        if not clean_cmd and not clean_out:
            return
        if re.search(r'"jobId"\s*:\s*"', clean_out) and re.search(r'"status"\s*:\s*"running"', clean_out):
            return
        logs = self.storage.get("script_sandbox_logs", owner_key, [])
        if not isinstance(logs, list):
            logs = []
        now_ms = int(time.time() * 1000)
        if call_id and any(str(x.get("id") or "") == call_id for x in logs[-20:] if isinstance(x, dict)):
            return
        is_raw_err = bool(re.search(r"McpToolError|MCP_TOOL_ERROR", clean_out, flags=re.I))
        for prev in reversed(logs[-12:]):
            if not isinstance(prev, dict):
                continue
            if (
                str(prev.get("sessionId") or "") == session_id
                and str(prev.get("cmd") or "").strip() == clean_cmd
                and (now_ms - int(prev.get("ts") or 0)) < 120000
            ):
                prev_out = str(prev.get("output") or "")
                prev_raw_err = bool(re.search(r"McpToolError|MCP_TOOL_ERROR", prev_out, flags=re.I))
                if (not prev_out or prev_raw_err) and clean_out and not is_raw_err:
                    prev["output"] = clean_out
                    prev["ok"] = bool(ok)
                    self.storage.set("script_sandbox_logs", owner_key, logs[-80:])
                return
        logs.append(
            {
                "id": call_id or f"run-{secrets.token_hex(4)}",
                "sessionId": session_id,
                "language": str(language or "bash")[:24],
                "cmd": clean_cmd,
                "output": clean_out,
                "ok": bool(ok),
                "durationMs": int(duration_ms or 0),
                "ts": now_ms,
            }
        )
        self.storage.set("script_sandbox_logs", owner_key, logs[-80:])

    def get_live_terminal_runs(self, owner_key: str, session_id: str = "") -> list[dict[str, Any]]:
        bucket = self._live_terminal_runs.get(owner_key) or {}
        out: list[dict[str, Any]] = []
        for r in bucket.values():
            if session_id and str(r.get("sessionId") or "") != session_id:
                continue
            out.append(
                {
                    "id": r["id"],
                    "sessionId": r["sessionId"],
                    "language": r["language"],
                    "cmd": r["cmd"],
                    "output": r.get("output", ""),
                    "chunks": list(r.get("chunks") or []),
                    "lastChunkSeq": int(r.get("lastChunkSeq") or 0),
                    "status": "running",
                    "ts": int(r.get("ts") or 0),
                }
            )
        out.sort(key=lambda x: x["ts"])
        return out

    def _record_trace(self, ctx: TenantContext, task_id: str, prompt: str, result: dict[str, Any]) -> None:
        traces = self.storage.get("traces", ctx.owner_key, [])
        child_spans = result.get("spans") if isinstance(result.get("spans"), list) else []
        for sl in (result.get("scriptLogs") or []):
            if isinstance(sl, dict):
                self._append_script_log(
                    ctx.owner_key,
                    ctx.conversation_id,
                    cmd=str(sl.get("cmd") or ""),
                    output=str(sl.get("output") or ""),
                    language=str(sl.get("language") or "bash"),
                    ok=bool(sl.get("ok", True)),
                    duration_ms=int(sl.get("durationMs") or 0),
                    call_id=str(sl.get("callId") or ""),
                )
        ok = bool(result.get("ok"))
        raw_title = " ".join(str(prompt or "").strip().split())
        raw_title = re.sub(r"^(?:请帮我|麻烦帮我|帮我|麻烦|请问)\s*", "", raw_title)
        raw_title = re.sub(r"[。？?！!]+$", "", raw_title).strip()
        clean_title = raw_title[:26] or "对话任务"
        source_text = str(result.get("lastTurnText") or result.get("finalText") or "").strip()
        summary = ""
        if ok:
            if source_text:
                narration_re = re.compile(
                    r"^(?:已检索|搜索结果被|改用|马上去抓|正在查询|换一组关键词|目前搜尋|目前搜索)"
                )
                paragraphs = [p.strip() for p in re.split(r"\n\s*\n", source_text) if p.strip()]
                for para in paragraphs:
                    first_line = next((ln.strip() for ln in para.splitlines() if ln.strip()), "")
                    first_line = re.sub(r"[#*`_>~]+", "", first_line).strip()
                    if not first_line or narration_re.search(first_line):
                        continue
                    summary = first_line[:80]
                    break
            if not summary:
                summary = f"已完成 · 共执行 {len(child_spans)} 个步骤" if child_spans else "已完成回复"
        else:
            summary = (str(result.get("finalText") or "").strip() or "本次任务未能完成")[:80]
        merged_images: list[dict[str, str]] = []
        seen_img_urls: set[str] = set()
        def _add_trace_img(url_raw: str, alt_raw: str = "") -> None:
            u = str(url_raw or "").strip()
            if not u or u in seen_img_urls or len(merged_images) >= 12:
                return
            if not (u.startswith("/api/mirror/files/raw?") or u.startswith("https://") or u.startswith("http://")):
                return
            seen_img_urls.add(u)
            merged_images.append({"url": u, "alt": str(alt_raw or "").strip()[:120]})
        full_reply_text = str(result.get("finalText") or "")
        for alt_m, url_m in re.findall(r"!\[([^\]\n]{0,120})\]\(([^)\s]+)\)", full_reply_text):
            _add_trace_img(url_m, alt_m)
        res_imgs = result.get("images") if isinstance(result.get("images"), list) else []
        for im in res_imgs:
            if isinstance(im, dict):
                _add_trace_img(str(im.get("url") or ""), str(im.get("alt") or ""))
            elif isinstance(im, str):
                _add_trace_img(im, "")
        entry = {
            "taskId": task_id,
            "conversationId": ctx.conversation_id,
            "title": clean_title,
            "summary": summary,
            "prompt": prompt[:200],
            "status": "done" if ok else "error",
            "durationMs": result.get("durationMs", 0),
            "model": result.get("model", ""),
            "usage": result.get("usage", {}),
            "ts": int(time.time() * 1000),
            "images": merged_images,
            "spans": [
                {"name": "task.execute", "kind": "root", "durationMs": result.get("durationMs", 0), "error": result.get("error")},
                *child_spans,
            ],
        }
        traces.insert(0, entry)
        self.storage.set("traces", ctx.owner_key, traces[:100])

    def _mount_core_routes(self, app: FastAPI) -> None:
        self._mount_system_routes(app)
        self._mount_control_and_task_routes(app)
        mount_llm_proxy_routes(app, self)

    def _mount_system_routes(self, app: FastAPI) -> None:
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

    def _mount_control_and_task_routes(self, app: FastAPI) -> None:
        @app.post("/api/mirror/sandbox/control")
        async def create_sandbox_control(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            token = self.ws_hub.issue_token(ctx.owner_key, ctx.conversation_id)
            return {
                "ok": True,
                "token": token,
                "conversationId": ctx.conversation_id,
                "wsPath": f"/ws/mirror/control/{ctx.conversation_id}",
                "ssePath": f"/api/mirror/control/events?conversationId={ctx.conversation_id}&token={token}",
            }

        @app.get("/api/events/stream")
        async def global_owner_sse(request: Request, after: int = 0) -> Any:
            """Single-user global multiplexed SSE stream carrying all sessions & notifications."""
            ctx = await self.resolve_ctx(request)
            last_hdr = (request.headers.get("last-event-id") or "").strip()
            try:
                after_seq = int(last_hdr) if last_hdr else int(after or 0)
            except ValueError:
                after_seq = 0
            q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=512)
            self.ws_hub.attach_owner_sse(ctx.owner_key, q)

            async def event_gen():
                try:
                    hello = {"type": "hello", "channel": "global.events", "ownerKey": ctx.owner_key}
                    yield f"data: {json.dumps(hello, ensure_ascii=False)}\n\n"
                    if after_seq > 0:
                        for missed in self.ws_hub.replay_owner(ctx.owner_key, after_seq):
                            seq = missed.get("seq", "")
                            yield f"id: {seq}\ndata: {json.dumps(missed, ensure_ascii=False)}\n\n"
                    while True:
                        if await request.is_disconnected():
                            break
                        try:
                            ev = await asyncio.wait_for(q.get(), timeout=15.0)
                            seq = ev.get("seq", "")
                            yield f"id: {seq}\ndata: {json.dumps(ev, ensure_ascii=False)}\n\n"
                        except asyncio.TimeoutError:
                            yield ": ping\n\n"
                finally:
                    self.ws_hub.detach_owner_sse(ctx.owner_key, q)

            return StreamingResponse(
                event_gen(),
                media_type="text/event-stream",
                headers={
                    "Cache-Control": "no-cache, no-transform",
                    "Connection": "keep-alive",
                    "X-Accel-Buffering": "no",
                },
            )

        @app.get("/api/mirror/control/events")
        async def control_sse(request: Request, conversationId: str = "", token: str = "") -> Any:
            channel_key = self.ws_hub.verify_token(token, conversationId) if (token and conversationId) else None
            if not channel_key:
                return JSONResponse({"ok": False, "error": "UNAUTHORIZED"}, status_code=401)
            q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=256)
            self.ws_hub.attach_sse(channel_key, q)

            async def event_gen():
                try:
                    hello = {"type": "hello", "channel": "sandbox.control", "conversationId": conversationId}
                    yield f"data: {json.dumps(hello, ensure_ascii=False)}\n\n"
                    while True:
                        if await request.is_disconnected():
                            break
                        try:
                            ev = await asyncio.wait_for(q.get(), timeout=15.0)
                            yield f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"
                        except asyncio.TimeoutError:
                            yield ": keepalive\n\n"
                finally:
                    self.ws_hub.detach_sse(channel_key, q)

            return StreamingResponse(
                event_gen(),
                media_type="text/event-stream",
                headers={
                    "Cache-Control": "no-cache, no-transform",
                    "Connection": "keep-alive",
                    "X-Accel-Buffering": "no",
                },
            )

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

            sess_rec = self.storage.get("auth_sessions", ctx.session_token) if ctx.session_token else None
            quota_mode = str((sess_rec or {}).get("mode") or ("guest" if ctx.user_id.startswith("guest_") or ctx.user_id == "anon" else "account"))
            for plg in getattr(self.plugins, "_plugins", []):
                checker = getattr(plg, "check_quota_allowed", None)
                if callable(checker):
                    q_ok, q_reason = checker(ctx.owner_key, mode=quota_mode)
                    if not q_ok:
                        return JSONResponse({"ok": False, "error": "QUOTA_EXCEEDED", "message": q_reason}, status_code=429)

            # P1-03: Idempotency key deduplication (60s TTL)
            idem_key = (request.headers.get("idempotency-key") or str(body.get("idempotencyKey") or "")).strip()
            if not hasattr(self, "_idempotency_cache"):
                self._idempotency_cache: dict[str, tuple[float, dict[str, Any]]] = {}
            now_ts = time.time()
            if idem_key:
                full_idem = f"{ctx.owner_key}:{conv_id}:{idem_key}"
                cached_idem = self._idempotency_cache.get(full_idem)
                if cached_idem and (now_ts - cached_idem[0]) < 60.0:
                    return JSONResponse(cached_idem[1], status_code=202)
                if len(self._idempotency_cache) > 512:
                    self._idempotency_cache = {k: v for k, v in self._idempotency_cache.items() if (now_ts - v[0]) < 60.0}

            # P2-07: @connector structured routing (single-turn override + disabled check)
            raw_attached = body.get("attached_connectors") or body.get("attachedConnectors") or []
            if isinstance(raw_attached, list) and raw_attached:
                prefs = self.storage.get("platform_mcp_prefs", ctx.owner_key, {}) or {}
                user_mcps = self.storage.get("user_mcps", ctx.owner_key, []) or []
                resolved_attached = []
                for ref in raw_attached[:8]:
                    if not isinstance(ref, dict):
                        continue
                    cid = str(ref.get("connector_id") or ref.get("id") or "").strip()
                    slug = str(ref.get("slug") or ref.get("name") or cid).strip()
                    if not cid:
                        continue
                    u_rec = next((r for r in user_mcps if str(r.get("id")) == cid), None)
                    if u_rec is not None:
                        if not u_rec.get("enabled", True):
                            return JSONResponse(
                                {
                                    "ok": False,
                                    "error": "CONNECTOR_DISABLED",
                                    "connectorId": cid,
                                    "name": u_rec.get("name") or slug,
                                    "message": f"连接器「{u_rec.get('name') or slug}」当前未启用，是否先启用后继续？",
                                },
                                status_code=409,
                            )
                        resolved_attached.append({"connector_id": cid, "slug": slug, "name": u_rec.get("name") or slug})
                    elif cid.startswith("platform."):
                        if not bool(prefs.get(cid, False)):
                            return JSONResponse(
                                {
                                    "ok": False,
                                    "error": "CONNECTOR_DISABLED",
                                    "connectorId": cid,
                                    "name": slug,
                                    "message": f"连接器「{slug}」当前未启用，是否先启用后继续？",
                                },
                                status_code=409,
                            )
                        resolved_attached.append({"connector_id": cid, "slug": slug, "name": slug})
                    else:
                        resolved_attached.append({"connector_id": cid, "slug": slug, "name": slug})
                if resolved_attached:
                    ctx.extra["attached_connectors"] = resolved_attached

            ctx.extra["readGlobalMemory"] = bool(body.get("readGlobalMemory", True))
            model_id = body.get("model")
            thinking_req = body.get("thinking")
            raw_use_dsh = body.get("useDsh")
            task_id = f"task-{secrets.token_hex(6)}"
            cancel_ev = asyncio.Event()

            # Run L3 Plugin Hooks (before_prompt + resolve_mcp_servers)
            system_parts = await self.plugins.run_before_prompt(ctx, [])
            system_parts.append(
                "【工具使用准则】\n"
                "1. 联网检索优先使用 `web_search_public`（找海报/图片直链用 `web_image_search_public`）与 `curl_fetch`；\n"
                "2. **任务节奏与进度告知**：单轮检索/抓取/搜图建议先按保守预算（4–6 次）执行；如果中途遇到反爬/超时或决定继续核实，**先用一句话告诉用户“还在查找中”**再继续；如果判断确实找不到，直接正常回复已查到的内容与失败原因，不要硬拖；\n"
                "3. 若某网站连续返回 403/超时，立即换源或使用 `browser_session_open`，严禁死循环重试；\n"
                "4. 若用户明确要求「用可视化云端浏览器/浏览器沙盒打开」某网址，必须直接调用 `browser_session_open`；\n"
                "5. 面向用户回复时使用清晰自然语言和规范 Markdown（表格/分级标题/加粗），不要输出底层函数名、MCP 报错码或内部安全标记。"
            )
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
                "prompt": prompt,
                "budget": ctx.extra.get("task_budget") if isinstance(ctx.extra, dict) else None,
                "checkpoints_fired": [],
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
                "MIO_INTERNAL_SECRET": self._daemon_proxy_secret,
                "MIO_LANG": ctx.lang or "zh-TW",
            }

            ws_channel = self.ws_hub.channel_key(ctx.owner_key, conv_id)

            if not hasattr(self, "_active_runs"):
                self._active_runs: dict[str, dict[str, Any]] = {}
            run_snapshot: dict[str, Any] = {
                "taskId": task_id,
                "conversationId": conv_id,
                "prompt": prompt,
                "status": "running",
                "startedAt": int(time.time() * 1000),
                "partialText": "",
                "partialThinking": "",
                "steps": [],
            }
            self._active_runs[conv_key] = run_snapshot

            async def emit(event: dict[str, Any]) -> None:
                enriched = event if "conversationId" in event else {**event, "conversationId": conv_id}
                et = enriched.get("type")
                if et == "chat.delta":
                    run_snapshot["partialText"] += str(enriched.get("delta") or "")
                elif et == "chat.message":
                    run_snapshot["partialText"] = str(enriched.get("text") or run_snapshot["partialText"])
                elif et == "thinking.delta":
                    run_snapshot["partialThinking"] += str(enriched.get("delta") or "")
                elif et == "task.step":
                    sid_step = str(enriched.get("stepId") or "")
                    step_rec = {
                        "stepId": sid_step,
                        "taskId": task_id,
                        "title": str(enriched.get("title") or ""),
                        "status": str(enriched.get("status") or "running"),
                        "detail": str(enriched.get("detail") or "")[:1200],
                        "ts": int(enriched.get("ts") or time.time() * 1000),
                    }
                    if enriched.get("scriptCmd"):
                        step_rec["scriptCmd"] = str(enriched.get("scriptCmd") or "")[:8000]
                        step_rec["scriptLang"] = str(enriched.get("scriptLang") or "bash")[:24]
                        step_rec["scriptOutput"] = str(enriched.get("scriptOutput") or "")[:12000]
                        if step_rec["status"] in ("done", "error"):
                            self._append_script_log(
                                ctx.owner_key,
                                conv_id,
                                cmd=step_rec["scriptCmd"],
                                output=step_rec["scriptOutput"],
                                language=step_rec["scriptLang"],
                                ok=(step_rec["status"] == "done"),
                                duration_ms=int(enriched.get("durationMs") or 0),
                                call_id=sid_step,
                            )
                    updated = False
                    for i, ex in enumerate(run_snapshot["steps"]):
                        if sid_step and ex.get("stepId") == sid_step:
                            run_snapshot["steps"][i] = {**ex, **step_rec}
                            updated = True
                            break
                    if not updated:
                        run_snapshot["steps"].append(step_rec)
                    # Persist conversation activity log for restart/session-switch durability
                    persisted = self.storage.get("conv_activity", conv_key, [])
                    if not isinstance(persisted, list):
                        persisted = []
                    p_found = False
                    for i, ex in enumerate(persisted):
                        if sid_step and ex.get("stepId") == sid_step and ex.get("taskId") == task_id:
                            persisted[i] = {**ex, **step_rec}
                            p_found = True
                            break
                    if not p_found:
                        persisted.append(step_rec)
                    self.storage.set("conv_activity", conv_key, persisted[-80:])
                await self.ws_hub.broadcast(ws_channel, enriched)
                await self.ws_hub.broadcast_owner(ctx.owner_key, enriched)
                await self.plugins.emit_task_event(ctx, enriched)

            session_lock = self._get_session_lock(conv_key)

            async def runner() -> None:
                try:
                    async with session_lock:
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
                            cur_hist.append({
                                "role": "assistant",
                                "content": final_reply,
                                "thinking": str(result.get("thinkingText") or run_snapshot.get("partialThinking") or "")[:6000],
                                "steps": list(run_snapshot.get("steps") or [])[-30:],
                                "durationMs": int(result.get("durationMs") or 0),
                                "ts": now_ms,
                            })
                            self.storage.set("conversations", conv_key, cur_hist[-40:])
                        self._record_trace(ctx, task_id, prompt, result)
                        # L2 is billing-agnostic: emit neutral raw token telemetry upward to L3 plugins.
                        await self.plugins.emit_task_event(
                            ctx,
                            {
                                "type": "task.completed",
                                "taskId": task_id,
                                "conversationId": conv_id,
                                "model": resolved_model,
                                "usage": usage,
                                "rawTokens": raw_tokens,
                                "result": result,
                            },
                        )
                finally:
                    self._active_tasks.pop(task_id, None)
                    _popped = self._proxy_contexts.pop(proxy_tok, None)
                    if _popped is not None:
                        _now = time.time()
                        self._wakeup_proxy_contexts[proxy_tok] = (_popped, _now + 600.0)
                        for _k in [k for k, (_, exp) in self._wakeup_proxy_contexts.items() if exp <= _now]:
                            self._wakeup_proxy_contexts.pop(_k, None)
                    if hasattr(self, "_active_runs") and self._active_runs.get(conv_key, {}).get("taskId") == task_id:
                        self._active_runs.pop(conv_key, None)

            bg = asyncio.create_task(runner())
            self._active_tasks[task_id] = (bg, cancel_ev, ctx.owner_key, conv_id)
            resp_payload = {
                "ok": True,
                "taskId": task_id,
                "run_id": task_id,
                "conversationId": conv_id,
                "streaming": True,
                "useDsh": use_dsh,
            }
            if idem_key:
                self._idempotency_cache[f"{ctx.owner_key}:{conv_id}:{idem_key}"] = (time.time(), resp_payload)
            return JSONResponse(resp_payload, status_code=202)

        @app.get("/api/mirror/conversations/{conv_id}/history")
        async def get_conversation_history(request: Request, conv_id: str) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            conv_key = f"{ctx.owner_key}:{conv_id}"
            items = self.storage.get("conversations", conv_key, [])
            active_run = self._active_runs.get(conv_key) if hasattr(self, "_active_runs") else None
            return {
                "ok": True,
                "conversationId": conv_id,
                "messages": items if isinstance(items, list) else [],
                "activeRun": active_run,
            }

        @app.get("/api/mirror/conversations/{conv_id}/activity")
        async def get_conversation_activity(request: Request, conv_id: str) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            conv_key = f"{ctx.owner_key}:{conv_id}"
            steps = self.storage.get("conv_activity", conv_key, [])
            active_run = self._active_runs.get(conv_key) if hasattr(self, "_active_runs") else None
            return {
                "ok": True,
                "conversationId": conv_id,
                "steps": steps if isinstance(steps, list) else [],
                "activeRun": active_run,
            }

        @app.post("/api/mirror/agent/cancel")
        async def cancel_agent(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            body = await request.json() if await request.body() else {}
            task_id = body.get("taskId")
            cancelled = 0
            if task_id and task_id in self._active_tasks:
                _, ev, owner, *_ = self._active_tasks[task_id]
                if owner == ctx.owner_key:
                    ev.set()
                    cancelled = 1
            elif not task_id:
                for _, (_, ev, owner, *_) in list(self._active_tasks.items()):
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
            force_replace = bool(body.get("forceReplace"))
            v4_hdrs = {"x-mio-tenant-id": str(ctx.tenant_id or "default"), "x-mio-owner-key": str(ctx.owner_key)}
            try:
                existing_sid = next((s for s, m in list(self._v4_sessions.items()) if m.get("ownerKey") == ctx.owner_key and m.get("conversationId") == conv_id), None)
                if not existing_sid:
                    existing_sid = next((s for s, m in list(self._v4_sessions.items()) if m.get("ownerKey") == ctx.owner_key), None)
                v4_data = None
                async with httpx.AsyncClient(timeout=35.0) as _vc:
                    if existing_sid:
                        chk = await _vc.get(f"{self._v4_browser_url}/v1/browser/sessions/{existing_sid}/viewer")
                        if chk.status_code == 200:
                            if initial_url:
                                nr = await _vc.post(f"{self._v4_browser_url}/v1/browser/sessions/{existing_sid}/navigate", json={"url": str(initial_url)}, headers=v4_hdrs)
                                nd = nr.json() if nr.status_code < 400 else {}
                                self._v4_sessions[existing_sid]["url"] = nd.get("url") or str(initial_url)
                            v4_data = {"sessionId": existing_sid, "currentUrl": self._v4_sessions[existing_sid].get("url") or "https://example.com", "owner": "agent", "width": 1280, "height": 800}
                        else:
                            self._v4_sessions.pop(existing_sid, None)
                    if not v4_data:
                        r4 = await _vc.post(f"{self._v4_browser_url}/v1/browser/sessions", json={"url": str(initial_url) if initial_url else "https://example.com"}, headers=v4_hdrs)
                        if r4.status_code in (200, 201):
                            v4_data = r4.json()
                if isinstance(v4_data, dict) and v4_data.get("sessionId"):
                    sid = str(v4_data["sessionId"])
                    cur_url = str(v4_data.get("currentUrl") or initial_url or "https://example.com")
                    self._v4_sessions[sid] = {"ownerKey": ctx.owner_key, "tenantId": ctx.tenant_id or "default", "conversationId": conv_id, "url": cur_url}
                    payload = {
                        "ok": True, "sessionId": sid, "token": "", "wsPath": f"/ws/browser/sessions/{sid}",
                        "viewerPath": f"/api/v4/browser/sessions/{sid}/viewer", "vncWsPath": "",
                        "streamMode": "v4-desktop", "url": cur_url, "owner": str(v4_data.get("owner") or "agent"),
                        "activeTargetId": "", "tabs": [], "width": int(v4_data.get("width") or 1280), "height": int(v4_data.get("height") or 800),
                    }
                    ready_ev = {**payload, "type": "sandbox.ready", "conversationId": conv_id, "ts": int(time.time() * 1000)}
                    await self.ws_hub.broadcast(self.ws_hub.channel_key(ctx.owner_key, conv_id), ready_ev)
                    await self.ws_hub.broadcast_owner(ctx.owner_key, ready_ev)
                    return JSONResponse(payload)
            except Exception:
                pass
            try:
                sess = await self.browser_sandbox.create_session(
                    owner_key=ctx.owner_key,
                    conversation_id=conv_id,
                    initial_url=str(initial_url) if initial_url else None,
                    force_replace=force_replace,
                )
            except BrowserSessionConflictError as exc:
                ex = exc.existing
                return JSONResponse(
                    {
                        "ok": False,
                        "error": "BROWSER_SESSION_CONFLICT",
                        "message": (
                            f"你在另一个会话（{ex.conversation_id}）已有运行中的浏览器沙盒（{ex.current_url}）。"
                            "请先征求用户确认是否关闭旧会话浏览器；用户同意后再以 forceReplace=true 重新开启。"
                        ),
                        "existing": {
                            "sessionId": ex.session_id,
                            "conversationId": ex.conversation_id,
                            "url": ex.current_url,
                            "title": ex.title,
                            "owner": ex.owner,
                        },
                    },
                    status_code=409,
                )
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": "INVALID_URL", "message": str(exc)}, status_code=400)
            except RuntimeError as exc:
                if "SANDBOX_CAPACITY_FULL" in str(exc):
                    return JSONResponse({"ok": False, "error": "SANDBOX_CAPACITY_FULL", "message": "云端浏览器并发已满，请稍后再试。"}, status_code=429)
                return JSONResponse({"ok": False, "error": "BROWSER_UNAVAILABLE", "message": str(exc)}, status_code=503)
            except Exception as exc:
                return JSONResponse({"ok": False, "error": "BROWSER_UNAVAILABLE", "message": str(exc)}, status_code=503)

            payload = {
                "ok": True,
                "sessionId": sess.session_id,
                "token": sess.token,
                "wsPath": f"/ws/mirror/{sess.session_id}",
                "vncWsPath": f"/ws/vnc/{sess.session_id}" if sess.vnc_port else "",
                "streamMode": sess.stream_mode,
                "url": sess.current_url,
                "owner": sess.owner,
                "activeTargetId": sess.active_target_id,
                "tabs": sess.tabs,
                "width": sess.width,
                "height": sess.height,
            }
            ready_ev = {
                "type": "sandbox.ready",
                "conversationId": conv_id,
                "sessionId": sess.session_id,
                "token": sess.token,
                "wsPath": f"/ws/mirror/{sess.session_id}",
                "vncWsPath": f"/ws/vnc/{sess.session_id}" if sess.vnc_port else "",
                "streamMode": sess.stream_mode,
                "url": sess.current_url,
                "owner": sess.owner,
                "activeTargetId": sess.active_target_id,
                "tabs": sess.tabs,
                "ts": int(time.time() * 1000),
            }
            await self.ws_hub.broadcast(self.ws_hub.channel_key(ctx.owner_key, conv_id), ready_ev)
            await self.ws_hub.broadcast_owner(ctx.owner_key, ready_ev)
            return JSONResponse(payload)

        @app.get("/api/mirror/sessions")
        async def list_sessions(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            await self.browser_sandbox.reap_idle()
            return {"ok": True, "sessions": self.browser_sandbox.list_for_owner(ctx.owner_key)}

        @app.post("/api/mirror/sessions")
        async def create_session_alias(request: Request) -> JSONResponse:
            return await acquire_sandbox(request)

        @app.delete("/api/mirror/sessions/{session_id}")
        async def delete_session(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            v4m = self._v4_sessions.get(session_id)
            if v4m:
                if v4m.get("ownerKey") != ctx.owner_key:
                    return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
                self._v4_sessions.pop(session_id, None)
                try:
                    async with httpx.AsyncClient(timeout=15.0) as _vc:
                        await _vc.delete(f"{self._v4_browser_url}/v1/browser/sessions/{session_id}", headers={"x-mio-tenant-id": v4m["tenantId"], "x-mio-owner-key": v4m["ownerKey"]})
                except Exception:
                    pass
                return JSONResponse({"ok": True, "sessionId": session_id, "closed": True})
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            await self.browser_sandbox.close_session(session_id)
            return JSONResponse({"ok": True, "sessionId": session_id, "closed": True})

        @app.post("/api/mirror/sessions/{session_id}/navigate")
        @app.post("/api/mirror/sandbox/{session_id}/navigate")
        async def sandbox_navigate(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            v4m = self._v4_sessions.get(session_id)
            if v4m:
                if v4m.get("ownerKey") != ctx.owner_key:
                    return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
                body = await request.json() if await request.body() else {}
                async with httpx.AsyncClient(timeout=25.0) as _vc:
                    r4 = await _vc.post(f"{self._v4_browser_url}/v1/browser/sessions/{session_id}/navigate", json=body, headers={"x-mio-tenant-id": v4m["tenantId"], "x-mio-owner-key": v4m["ownerKey"]})
                d4 = r4.json()
                if r4.status_code == 200 and d4.get("url"):
                    v4m["url"] = d4["url"]
                    url_ev = {"type": "sandbox.url", "sessionId": session_id, "url": d4["url"], "conversationId": v4m.get("conversationId") or ctx.conversation_id, "ts": int(time.time() * 1000)}
                    await self.ws_hub.broadcast(self.ws_hub.channel_key(ctx.owner_key, str(v4m.get("conversationId") or ctx.conversation_id)), url_ev)
                    await self.ws_hub.broadcast_owner(ctx.owner_key, url_ev)
                return JSONResponse(d4, status_code=r4.status_code)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json()
            try:
                from_human = bool(body.get("fromHuman"))
                res = await self.browser_sandbox.navigate(session_id, str(body.get("url") or ""), from_human=from_human)
                tabs = await self.browser_sandbox.sync_tabs(session_id, auto_switch_new=False)
                return JSONResponse({**res, "tabs": tabs, "activeTargetId": sess.active_target_id})
            except PermissionError:
                return JSONResponse({"ok": False, "error": "HUMAN_CONTROL_ACTIVE", "message": "用户正在接管浏览器，Agent 操作已暂停锁定。"}, status_code=423)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": "INVALID_URL", "message": str(exc)}, status_code=400)

        @app.get("/api/mirror/sessions/{session_id}/state")
        async def sandbox_state(request: Request, session_id: str, token: str = "") -> JSONResponse:
            sess = self.browser_sandbox.get(session_id)
            if not sess:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            tok = token or request.headers.get("x-mirror-token", "")
            if not (tok and hmac.compare_digest(tok, sess.token)):
                ctx = await self.resolve_ctx(request)
                if sess.owner_key != ctx.owner_key:
                    return JSONResponse({"ok": False, "error": "UNAUTHORIZED"}, status_code=401)
            tabs = await self.browser_sandbox.sync_tabs(session_id, auto_switch_new=True)
            return JSONResponse(
                {
                    "ok": True,
                    "sessionId": sess.session_id,
                    "url": sess.current_url,
                    "title": sess.title,
                    "owner": sess.owner,
                    "activeTargetId": sess.active_target_id,
                    "tabs": tabs,
                    "width": sess.width,
                    "height": sess.height,
                }
            )

        @app.get("/api/mirror/sessions/{session_id}/tabs")
        async def sandbox_list_tabs(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            tabs = await self.browser_sandbox.list_tabs(session_id)
            return JSONResponse({"ok": True, "activeTargetId": sess.active_target_id, "tabs": tabs})

        @app.post("/api/mirror/sessions/{session_id}/tabs")
        async def sandbox_create_tab(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            try:
                res = await self.browser_sandbox.create_tab(session_id, str(body.get("url") or "about:blank"))
                return JSONResponse(res)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": "INVALID_URL", "message": str(exc)}, status_code=400)

        @app.post("/api/mirror/sessions/{session_id}/tabs/activate")
        async def sandbox_activate_tab(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            try:
                res = await self.browser_sandbox.activate_tab(session_id, str(body.get("targetId") or ""))
                return JSONResponse(res)
            except KeyError:
                return JSONResponse({"ok": False, "error": "TAB_NOT_FOUND"}, status_code=404)

        @app.delete("/api/mirror/sessions/{session_id}/tabs/{target_id}")
        async def sandbox_close_tab(request: Request, session_id: str, target_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            res = await self.browser_sandbox.close_tab(session_id, target_id)
            return JSONResponse(res)

        @app.post("/api/mirror/sessions/{session_id}/nav")
        async def sandbox_history_nav(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            try:
                res = await self.browser_sandbox.history_nav(session_id, str(body.get("action") or ""))
                return JSONResponse(res)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": "INVALID_ACTION", "message": str(exc)}, status_code=400)

        @app.post("/api/mirror/sessions/{session_id}/control")
        async def sandbox_set_control(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            action = str(body.get("action") or "").strip().lower()
            if action == "stop":
                for _, (_, ev, owner, *rest) in list(self._active_tasks.items()):
                    task_conv = rest[0] if rest else ""
                    if owner == ctx.owner_key and (not sess.conversation_id or not task_conv or task_conv == sess.conversation_id):
                        ev.set()
                res = self.browser_sandbox.set_control(session_id, "agent", paused_while_hidden=False)
                return JSONResponse({**res, "stopped": True})
            if action == "pause_hide":
                res = self.browser_sandbox.set_control(session_id, "human", paused_while_hidden=True)
                return JSONResponse(res)
            if action == "continue":
                res = self.browser_sandbox.set_control(session_id, "agent", paused_while_hidden=False)
                return JSONResponse(res)
            owner_req = str(body.get("owner") or "human")
            paused_hidden = body.get("pausedWhileHidden")
            res = self.browser_sandbox.set_control(
                session_id,
                owner_req,
                paused_while_hidden=bool(paused_hidden) if paused_hidden is not None else None,
            )
            return JSONResponse(res)

        @app.get("/api/mirror/stream-defaults")
        async def sandbox_get_stream_defaults() -> JSONResponse:
            return JSONResponse({"ok": True, "defaults": self.browser_sandbox.get_stream_defaults()})

        @app.post("/api/mirror/stream-defaults")
        async def sandbox_update_stream_defaults(request: Request) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            peer = (request.client.host if request.client else "") or ""
            is_local = peer in ("127.0.0.1", "::1", "localhost") and not request.headers.get("cf-connecting-ip")
            sess_rec = self.storage.get("auth_sessions", ctx.session_token) if ctx.session_token else None
            is_account = isinstance(sess_rec, dict) and sess_rec.get("mode") == "account"
            if not (is_local or is_account):
                return JSONResponse({"ok": False, "error": "FORBIDDEN", "message": "仅限已登录账号或本机管理员修改全局串流默认值"}, status_code=403)
            body = await request.json() if await request.body() else {}
            agent_cfg = body.get("agent") if isinstance(body.get("agent"), dict) else None
            human_cfg = body.get("human") if isinstance(body.get("human"), dict) else None
            if agent_cfg is None and human_cfg is None:
                return JSONResponse(
                    {"ok": False, "error": "INVALID_PAYLOAD", "message": "Provide agent and/or human stream defaults."},
                    status_code=400,
                )
            res = await self.browser_sandbox.update_stream_defaults(agent=agent_cfg, human=human_cfg)
            return JSONResponse(res)

        @app.post("/api/mirror/sessions/{session_id}/stream-settings")
        async def sandbox_set_stream_settings(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            res = await self.browser_sandbox.set_stream_settings(
                session_id,
                quality=body.get("quality"),
                compression=body.get("compression"),
                fps=body.get("fps"),
                reset_default=bool(body.get("resetDefault") or body.get("reset")),
            )
            return JSONResponse(res)

        @app.post("/api/mirror/sessions/{session_id}/quality")
        async def sandbox_set_quality(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            if any(k in body for k in ("compression", "fps", "resetDefault", "reset")) or isinstance(body.get("quality"), (int, float)):
                res = await self.browser_sandbox.set_stream_settings(
                    session_id,
                    quality=body.get("quality"),
                    compression=body.get("compression"),
                    fps=body.get("fps"),
                    reset_default=bool(body.get("resetDefault") or body.get("reset")),
                )
            else:
                res = await self.browser_sandbox.set_quality(session_id, str(body.get("quality") or "standard"))
            return JSONResponse(res)

        @app.post("/api/mirror/sessions/{session_id}/input")
        async def sandbox_input(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            await self.browser_sandbox.handle_viewer_input(session_id, body)
            return JSONResponse({"ok": True})

        @app.get("/api/mirror/sessions/{session_id}/frame")
        async def sandbox_latest_frame(request: Request, session_id: str, token: str = "") -> Response:
            sess = self.browser_sandbox.get(session_id)
            if not sess:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            if not (token and hmac.compare_digest(token, sess.token)):
                ctx = await self.resolve_ctx(request)
                if sess.owner_key != ctx.owner_key:
                    return JSONResponse({"ok": False, "error": "UNAUTHORIZED"}, status_code=401)
            frame = sess.last_frame
            if not frame or len(frame) <= 16:
                return Response(status_code=204)
            return Response(
                content=frame[16:],
                media_type="image/jpeg",
                headers={"Cache-Control": "no-store"},
            )

        @app.post("/api/mirror/sandbox/{session_id}/extract")
        async def sandbox_extract(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            v4m = self._v4_sessions.get(session_id)
            if v4m:
                if v4m.get("ownerKey") != ctx.owner_key:
                    return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
                body = await request.json() if await request.body() else {}
                async with httpx.AsyncClient(timeout=25.0) as _vc:
                    r4 = await _vc.post(f"{self._v4_browser_url}/v1/browser/sessions/{session_id}/extract", json=body, headers={"x-mio-tenant-id": v4m["tenantId"], "x-mio-owner-key": v4m["ownerKey"]})
                return JSONResponse(r4.json(), status_code=r4.status_code)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            try:
                res = await self.browser_sandbox.extract_page_text(session_id, int(body.get("maxChars") or 8000))
                return JSONResponse({"ok": True, **res})
            except PermissionError:
                return JSONResponse({"ok": False, "error": "HUMAN_CONTROL_ACTIVE", "message": "用户正在接管浏览器，Agent 读取已暂停锁定。"}, status_code=423)

        @app.post("/api/mirror/sandbox/active/run-flow")
        async def run_active_sandbox_flow(request: Request) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            v4_sid = next((s for s, m in self._v4_sessions.items() if m.get("ownerKey") == ctx.owner_key and m.get("conversationId") == ctx.conversation_id), None)
            if v4_sid:
                return await run_sandbox_flow(request, v4_sid)
            sess = self.browser_sandbox.get_for_owner_conversation(ctx.owner_key, ctx.conversation_id)
            if not sess:
                return JSONResponse(
                    {"ok": False, "error": "SESSION_REQUIRED", "message": "当前会话没有活跃的浏览器沙盒，请先打开浏览器沙盒。"},
                    status_code=404,
                )
            return await run_sandbox_flow(request, sess.session_id)

        @app.post("/api/mirror/sandbox/{session_id}/run-flow")
        async def run_sandbox_flow(request: Request, session_id: str) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            v4m = self._v4_sessions.get(session_id)
            if v4m:
                if v4m.get("ownerKey") != ctx.owner_key:
                    return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
                body = await request.json() if await request.body() else {}
                t_sec = max(30.0, min(float(body.get("timeoutSec") or 90.0) + 15.0, 320.0))
                async with httpx.AsyncClient(timeout=t_sec) as _vc:
                    r4 = await _vc.post(f"{self._v4_browser_url}/v1/browser/sessions/{session_id}/run-flow", json=body, headers={"x-mio-tenant-id": v4m["tenantId"], "x-mio-owner-key": v4m["ownerKey"]})
                return JSONResponse(r4.json(), status_code=r4.status_code)
            sess = self.browser_sandbox.get(session_id)
            if not sess or sess.owner_key != ctx.owner_key:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            body = await request.json() if await request.body() else {}
            try:
                res = await self.browser_sandbox.run_flow(
                    session_id,
                    steps=body.get("steps") or [],
                    rounds=body.get("rounds"),
                    max_rounds=int(body.get("maxRounds") or 20),
                    timeout_sec=float(body.get("timeoutSec") or 90.0),
                )
                return JSONResponse(res)
            except PermissionError:
                return JSONResponse({"ok": False, "error": "HUMAN_CONTROL_ACTIVE", "message": "用户正在接管浏览器，自动化流程已暂停锁定。"}, status_code=423)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": "INVALID_FLOW", "message": str(exc)}, status_code=400)
            except Exception as exc:
                return JSONResponse({"ok": False, "error": "FLOW_FAILED", "message": str(exc)}, status_code=500)

        @app.get("/api/mirror/sessions/{session_id}/x11-frame")
        async def session_x11_frame(request: Request, session_id: str) -> Response:
            sess = self.browser_sandbox.get(session_id)
            if not sess:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            token = (request.query_params.get("token") or "").strip()
            if not (token and hmac.compare_digest(token, sess.token)):
                ctx = await self.resolve_ctx(request)
                if sess.owner_key != ctx.owner_key:
                    return JSONResponse({"ok": False, "error": "UNAUTHORIZED"}, status_code=401)
            jpg = await self.browser_sandbox.capture_x11_frame(session_id)
            if not jpg:
                return Response(status_code=204)
            return Response(
                content=jpg,
                media_type="image/jpeg",
                headers={"Cache-Control": "no-store"},
            )

        @app.post("/api/mirror/sessions/{session_id}/x11-input")
        async def session_x11_input(request: Request, session_id: str) -> JSONResponse:
            sess = self.browser_sandbox.get(session_id)
            if not sess:
                return JSONResponse({"ok": False, "error": "SESSION_NOT_FOUND"}, status_code=404)
            token = (request.query_params.get("token") or "").strip()
            if not (token and hmac.compare_digest(token, sess.token)):
                ctx = await self.resolve_ctx(request)
                if sess.owner_key != ctx.owner_key:
                    return JSONResponse({"ok": False, "error": "UNAUTHORIZED"}, status_code=401)
            body = await request.json() if await request.body() else {}
            try:
                ok = await self.browser_sandbox.send_x11_input(session_id, body)
                return JSONResponse({"ok": bool(ok)})
            except PermissionError as exc:
                return JSONResponse({"ok": False, "error": "NOT_HUMAN_OWNER", "message": str(exc)}, status_code=409)

        @app.websocket("/ws/vnc/{session_id}")
        async def vnc_ws_proxy(websocket: WebSocket, session_id: str) -> None:
            sess = self.browser_sandbox.get(session_id)
            if not sess or not sess.vnc_port:
                await websocket.close(code=4404)
                return
            token = (websocket.query_params.get("token") or "").strip()
            raw_proto = websocket.headers.get("sec-websocket-protocol") or ""
            offered = [p.strip() for p in raw_proto.split(",") if p.strip()]
            chosen = "binary" if "binary" in offered else (offered[0] if offered else None)
            if not token:
                for p in offered:
                    if p.startswith("bearer."):
                        token = p[len("bearer."):]
                        chosen = p
                        break
            if not token or not hmac.compare_digest(token, sess.token):
                await websocket.close(code=4401)
                return

            try:
                reader, writer = await asyncio.open_connection("127.0.0.1", sess.vnc_port)
            except Exception:
                await websocket.close(code=4502)
                return

            if chosen:
                await websocket.accept(subprotocol=chosen)
            else:
                await websocket.accept()

            async def tcp_to_ws() -> None:
                try:
                    while True:
                        chunk = await reader.read(65536)
                        if not chunk:
                            break
                        await websocket.send_bytes(chunk)
                except Exception:
                    pass

            async def ws_to_tcp() -> None:
                try:
                    while True:
                        data = await websocket.receive_bytes()
                        if data:
                            sess.last_active = time.time()
                            writer.write(data)
                            await writer.drain()
                except Exception:
                    pass

            t1 = asyncio.create_task(tcp_to_ws())
            t2 = asyncio.create_task(ws_to_tcp())
            done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
            for p in pending:
                p.cancel()
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass
            try:
                await websocket.close()
            except Exception:
                pass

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
            if not token or not hmac.compare_digest(token, sess.token):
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
                        "owner": sess.owner,
                        "activeTargetId": sess.active_target_id,
                        "tabs": sess.tabs,
                        "streamSettings": sess.active_stream.to_dict(),
                        "humanStreamSettings": sess.human_stream.to_dict(),
                        "humanStreamIsDefault": not sess.human_stream_custom,
                        "streamDefaults": self.browser_sandbox.get_stream_defaults(),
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
                # QA-20: Never silently hand control back to agent when panel collapses during takeover
                if not sess.viewers and sess.owner == "human":
                    sess.paused_while_hidden = True

        @app.post("/api/mirror/script-sandbox/exec")
        async def exec_script_sandbox(request: Request) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            body = await request.json() if await request.body() else {}
            code = str(body.get("code") or "")
            if not code.strip():
                return JSONResponse({"ok": False, "error": "EMPTY_CODE"}, status_code=400)
            lang = str(body.get("language") or "bash")
            timeout_sec = float(body.get("timeoutSec") or 15.0)
            run_id = f"run-{secrets.token_hex(5)}"
            started_ms = int(time.time() * 1000)
            ws_channel = self.ws_hub.channel_key(ctx.owner_key, ctx.conversation_id)
            live_entry: dict[str, Any] = {
                "id": run_id,
                "sessionId": ctx.conversation_id,
                "language": lang,
                "cmd": code[:8000],
                "output": "",
                "chunks": [],
                "bufBytes": 0,
                "lastChunkSeq": 0,
                "status": "running",
                "ts": started_ms,
            }
            self._live_terminal_runs.setdefault(ctx.owner_key, {})[run_id] = live_entry
            start_ev = {
                "type": "terminal.start",
                "runId": run_id,
                "sessionId": ctx.conversation_id,
                "language": lang,
                "cmd": code[:8000],
                "ts": started_ms,
            }
            await self.ws_hub.broadcast(ws_channel, start_ev)
            await self.ws_hub.broadcast_owner(ctx.owner_key, start_ev)

            async def _on_chunk(stream_name: str, text: str) -> None:
                if not text:
                    return
                live_entry["lastChunkSeq"] = int(live_entry.get("lastChunkSeq") or 0) + 1
                seq = live_entry["lastChunkSeq"]
                if int(live_entry.get("bufBytes") or 0) < 65536:
                    live_entry["chunks"].append({"stream": stream_name, "text": text, "seq": seq})
                    live_entry["bufBytes"] = int(live_entry.get("bufBytes") or 0) + len(text)
                    live_entry["output"] = (live_entry.get("output") or "") + text
                chunk_ev = {
                    "type": "terminal.chunk",
                    "runId": run_id,
                    "sessionId": ctx.conversation_id,
                    "stream": stream_name,
                    "chunk": text,
                    "chunkSeq": seq,
                    "ts": int(time.time() * 1000),
                }
                await self.ws_hub.broadcast(ws_channel, chunk_ev)
                await self.ws_hub.broadcast_owner(ctx.owner_key, chunk_ev)

            try:
                vault_dir, temp_dir, _conv_dir = self.file_store.ensure_user_dirs(ctx.owner_key, ctx.conversation_id)
                res = await self.script_sandbox.exec_code(
                    ctx.owner_key,
                    code=code,
                    language=lang,
                    timeout_sec=timeout_sec,
                    conversation_id=ctx.conversation_id,
                    vault_dir=vault_dir,
                    temp_dir=temp_dir,
                    run_id=run_id,
                    on_chunk=_on_chunk,
                )
                out_parts: list[str] = []
                if res.get("stdout"):
                    out_parts.append(str(res["stdout"]).strip("\n"))
                if res.get("stderr"):
                    out_parts.append(f"[stderr]\n{str(res['stderr']).strip()}")
                if res.get("error") and str(res["error"]) not in "\n".join(out_parts):
                    out_parts.append(str(res["error"]))
                self._append_script_log(
                    ctx.owner_key,
                    ctx.conversation_id,
                    cmd=code,
                    output="\n".join(out_parts),
                    language=lang,
                    ok=bool(res.get("ok")),
                    duration_ms=int(res.get("elapsedMs") or res.get("durationMs") or 0),
                    call_id=run_id,
                )
                done_ev = {
                    "type": "terminal.done",
                    "runId": run_id,
                    "sessionId": ctx.conversation_id,
                    "ok": bool(res.get("ok")),
                    "exitCode": int(res.get("exitCode") or 0),
                    "timedOut": bool(res.get("timedOut")),
                    "stopped": bool(res.get("stopped")),
                    "elapsedMs": int(res.get("elapsedMs") or 0),
                    "ts": int(time.time() * 1000),
                }
                await self.ws_hub.broadcast(ws_channel, done_ev)
                await self.ws_hub.broadcast_owner(ctx.owner_key, done_ev)
                return JSONResponse({**res, "runId": run_id})
            except RuntimeError as exc:
                done_ev = {
                    "type": "terminal.done",
                    "runId": run_id,
                    "sessionId": ctx.conversation_id,
                    "ok": False,
                    "exitCode": -1,
                    "timedOut": False,
                    "stopped": False,
                    "elapsedMs": int(time.time() * 1000) - started_ms,
                    "ts": int(time.time() * 1000),
                }
                await self.ws_hub.broadcast(ws_channel, done_ev)
                await self.ws_hub.broadcast_owner(ctx.owner_key, done_ev)
                if "CAPACITY_FULL" in str(exc):
                    return JSONResponse({"ok": False, "error": "SCRIPT_SANDBOX_CAPACITY_FULL", "message": "终端并发已满，请稍后再试"}, status_code=429)
                return JSONResponse({"ok": False, "error": "SCRIPT_SANDBOX_UNAVAILABLE", "message": str(exc)}, status_code=503)
            finally:
                owner_bucket = self._live_terminal_runs.get(ctx.owner_key)
                if owner_bucket is not None:
                    owner_bucket.pop(run_id, None)

        @app.post("/api/mirror/script-sandbox/stop")
        async def stop_script_sandbox_run(request: Request) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            body = await request.json() if await request.body() else {}
            run_id = str(body.get("runId") or "").strip()
            if not run_id:
                return JSONResponse({"ok": False, "error": "MISSING_RUN_ID"}, status_code=400)
            is_pending = run_id in (self._live_terminal_runs.get(ctx.owner_key) or {})
            stopped = await self.script_sandbox.stop_run(ctx.owner_key, run_id, allow_pending=is_pending)
            return JSONResponse({"ok": True, "stopped": stopped})

        @app.delete("/api/mirror/script-sandbox")
        async def close_script_sandbox(request: Request) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            closed = await self.script_sandbox.close_owner(ctx.owner_key)
            return JSONResponse({"ok": True, "closed": closed})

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
            # RL-01: Sandbox auto-approve is permanently disabled; ignore any legacy DB value.
            return {"auto": False, "autoApprove": False, "sites": {}, "enforcedManualApproval": True}

        @app.post("/api/mirror/approval-scopes/auto")
        async def set_approval_auto(request: Request) -> JSONResponse:
            body = await request.json() if await request.body() else {}
            if bool(body.get("on") or body.get("auto") or body.get("autoApprove")):
                return JSONResponse(
                    {
                        "ok": False,
                        "error": "AUTO_APPROVE_FORBIDDEN",
                        "message": "安全策略已永久禁止沙盒自动批准，所有沙盒操作必须由用户手动审批。",
                        "auto": False,
                        "autoApprove": False,
                    },
                    status_code=403,
                )
            return JSONResponse({"ok": True, "auto": False, "autoApprove": False, "sites": {}})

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
