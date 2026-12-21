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
import secrets
import time
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse

from packages.l1_dsh_engine.engine import DshEngine
from packages.l2_agent_kernel.mcp_projector import McpProjector
from packages.l2_agent_kernel.models import ModelRegistry
from packages.l2_agent_kernel.plugins import KernelPlugin, PluginHost, TenantContext
from packages.l2_agent_kernel.storage import JsonFileStorage, StorageAdapter
from packages.l2_agent_kernel.streaming import run_streaming_task


class ControlWsHub:
    """Manages per-conversation Control WebSocket connections & short-lived tokens."""

    def __init__(self) -> None:
        self._tokens: dict[str, tuple[str, float]] = {}  # token -> (conv_id, expires_at)
        self._sockets: dict[str, set[WebSocket]] = {}

    def issue_token(self, conv_id: str, ttl_sec: float = 300.0) -> str:
        tok = secrets.token_urlsafe(24)
        self._tokens[tok] = (conv_id, time.time() + ttl_sec)
        # prune expired
        now = time.time()
        for k in [k for k, (_, exp) in self._tokens.items() if exp < now]:
            self._tokens.pop(k, None)
        return tok

    def verify_token(self, token: str, conv_id: str) -> bool:
        entry = self._tokens.get(token)
        if not entry:
            return False
        bound_conv, exp = entry
        return bound_conv == conv_id and exp >= time.time()

    def attach(self, conv_id: str, ws: WebSocket) -> None:
        self._sockets.setdefault(conv_id, set()).add(ws)

    def detach(self, conv_id: str, ws: WebSocket) -> None:
        bucket = self._sockets.get(conv_id)
        if bucket:
            bucket.discard(ws)
            if not bucket:
                self._sockets.pop(conv_id, None)

    async def broadcast(self, conv_id: str, event: dict[str, Any]) -> None:
        bucket = list(self._sockets.get(conv_id, ()))
        if not bucket:
            return
        dead: list[WebSocket] = []
        for ws in bucket:
            try:
                await ws.send_json(event)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.detach(conv_id, ws)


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
    ) -> None:
        self.engine = engine or DshEngine(repo_root=repo_root)
        self.data_dir = Path(data_dir or (self.engine.root / ".data-py")).resolve()
        self.storage: StorageAdapter = storage or JsonFileStorage(self.data_dir)
        self.models = model_registry or ModelRegistry()
        self.projector = McpProjector(self.engine)
        self.plugins = PluginHost()
        self.ws_hub = ControlWsHub()

        self._active_tasks: dict[str, tuple[asyncio.Task[Any], asyncio.Event]] = {}
        self._pending_sandbox: dict[str, dict[str, Any]] = {}
        self._l1_status: dict[str, Any] = {}
        self.app: FastAPI | None = None

    def register_plugin(self, plugin: KernelPlugin) -> None:
        self.plugins.register(plugin)

    async def resolve_ctx(self, request: Request) -> TenantContext:
        ctx = TenantContext(
            tenant_id=(request.headers.get("x-tenant-id") or "default").strip() or "default",
            user_id=(request.headers.get("x-user-id") or "anon").strip() or "anon",
            conversation_id=(request.headers.get("x-conversation-id") or "conv-default").strip() or "conv-default",
            session_token=(request.headers.get("x-session-token") or "").strip(),
        )
        return await self.plugins.run_resolve_identity(request, ctx)

    def boot(self, app: FastAPI | None = None) -> FastAPI:
        """Cascade boot: L2 automatically prepares L1, then registers pure core routes."""
        self._l1_status = self.engine.prepare()
        fastapi_app = app or FastAPI(title="MioAgent L2 Kernel", version="2.0.0-py")
        self.app = fastapi_app
        self._mount_core_routes(fastapi_app)
        self.plugins.mount_all_routes(fastapi_app, self)
        return fastapi_app

    async def stop(self) -> None:
        for _, (_, cancel_ev) in list(self._active_tasks.items()):
            cancel_ev.set()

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
                "browserAvailable": self.engine.mcp_browser_server.is_file(),
                "streaming": True,
                "plugins": [p.name for p in self.plugins.plugins],
                "l1": self._l1_status,
            }

        @app.get("/api/mirror/models")
        async def list_models() -> dict[str, Any]:
            return {"ok": True, "models": self.models.list_public()}

        @app.post("/api/mirror/sandbox/control")
        async def create_sandbox_control(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            token = self.ws_hub.issue_token(ctx.conversation_id)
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
            if not token or not self.ws_hub.verify_token(token, conv_id):
                await websocket.close(code=4401)
                return

            await websocket.accept(subprotocol=chosen)
            self.ws_hub.attach(conv_id, websocket)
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
                self.ws_hub.detach(conv_id, websocket)

        @app.post("/api/mirror/tasks")
        async def create_task(request: Request) -> JSONResponse:
            ctx = await self.resolve_ctx(request)
            body = await request.json()
            prompt = str(body.get("prompt") or "").strip()
            if not prompt:
                return JSONResponse({"ok": False, "error": "EMPTY_PROMPT", "message": "Prompt 不能為空"}, status_code=400)

            conv_id = str(body.get("conversationId") or ctx.conversation_id)
            ctx.conversation_id = conv_id
            model_id = body.get("model")
            thinking_req = body.get("thinking")
            use_dsh = bool(body.get("useDsh", False))
            task_id = f"task-{secrets.token_hex(6)}"
            cancel_ev = asyncio.Event()

            # Run L3 Plugin Hooks (before_prompt + resolve_mcp_servers)
            system_parts = await self.plugins.run_before_prompt(ctx, [])
            l3_mcps = await self.plugins.run_resolve_mcp_servers(ctx)

            async def emit(event: dict[str, Any]) -> None:
                await self.ws_hub.broadcast(conv_id, event)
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
                        model_id=model_id,
                        thinking_req=thinking_req,
                        l3_mcps=l3_mcps,
                        emit=emit,
                        cancel_event=cancel_ev,
                        use_dsh=use_dsh,
                    )
                    self._record_trace(ctx, task_id, prompt, result)
                    await self.plugins.emit_task_event(ctx, {"type": "task.completed", "taskId": task_id, "result": result})
                finally:
                    self._active_tasks.pop(task_id, None)

            bg = asyncio.create_task(runner())
            self._active_tasks[task_id] = (bg, cancel_ev)
            return JSONResponse({"ok": True, "taskId": task_id, "conversationId": conv_id, "streaming": True})

        @app.post("/api/mirror/agent/cancel")
        async def cancel_agent(request: Request) -> dict[str, Any]:
            body = await request.json() if await request.body() else {}
            task_id = body.get("taskId")
            cancelled = 0
            if task_id and task_id in self._active_tasks:
                self._active_tasks[task_id][1].set()
                cancelled = 1
            elif not task_id:
                for _, (_, ev) in list(self._active_tasks.items()):
                    ev.set()
                    cancelled += 1
            return {"ok": True, "cancelled": cancelled}

        @app.get("/api/mirror/sandbox/pending")
        async def list_pending_sandbox(request: Request) -> dict[str, Any]:
            ctx = await self.resolve_ctx(request)
            items = [r for r in self._pending_sandbox.values() if r.get("conversationId") == ctx.conversation_id]
            return {"ok": True, "requests": items}

        @app.post("/api/mirror/sandbox/{request_id}/approve")
        async def approve_sandbox(request_id: str) -> dict[str, Any]:
            self._pending_sandbox.pop(request_id, None)
            return {"ok": True, "requestId": request_id, "status": "approved"}

        @app.post("/api/mirror/sandbox/{request_id}/deny")
        async def deny_sandbox(request_id: str) -> dict[str, Any]:
            self._pending_sandbox.pop(request_id, None)
            return {"ok": True, "requestId": request_id, "status": "denied"}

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
