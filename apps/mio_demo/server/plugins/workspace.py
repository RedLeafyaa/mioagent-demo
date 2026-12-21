"""L3 Plugin: Demo Workspace (Goals, Scheduled, Inbox, Skills, Library, Docs, Usage, Auth)."""

from __future__ import annotations

import hashlib
import secrets
import time
from datetime import datetime, timezone
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from packages.l2_agent_kernel.plugins import KernelPlugin, TenantContext


class WorkspacePlugin(KernelPlugin):
    name = "l3-workspace"

    def __init__(self) -> None:
        self._kernel: Any = None

    async def on_task_event(self, ctx: TenantContext, event: dict[str, Any]) -> None:
        if not self._kernel or event.get("type") != "task.completed":
            return
        res = event.get("result") or {}
        usage = res.get("usage") or {}
        tokens = int(usage.get("total_tokens") or usage.get("totalTokens") or 0)
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        u = self._kernel.storage.get("usage", ctx.owner_key, {"tasks": 0, "totalTokens": 0, "daily": {}})
        u["tasks"] = int(u.get("tasks", 0)) + 1
        u["totalTokens"] = int(u.get("totalTokens", 0)) + tokens
        daily = u.setdefault("daily", {})
        d = daily.get(day, {"date": day, "tasks": 0, "totalTokens": 0})
        d["tasks"] += 1
        d["totalTokens"] += tokens
        daily[day] = d
        self._kernel.storage.set("usage", ctx.owner_key, u)

    def register_routes(self, app: FastAPI, kernel: Any) -> None:
        self._kernel = kernel

        # ---- Skills ----
        @app.get("/api/mirror/skills")
        async def list_skills(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "skills": kernel.storage.get("skills", ctx.owner_key, [])}

        @app.post("/api/mirror/skills")
        async def add_skill(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("skills", ctx.owner_key, [])
            item = {
                "id": f"sk-{secrets.token_hex(5)}",
                "name": str(body.get("name") or "").strip(),
                "description": str(body.get("description") or ""),
                "prompt": str(body.get("prompt") or ""),
                "createdAt": int(time.time() * 1000),
            }
            items.insert(0, item)
            kernel.storage.set("skills", ctx.owner_key, items)
            return {"ok": True, "skill": item}

        @app.delete("/api/mirror/skills/{skill_id}")
        async def delete_skill(request: Request, skill_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = [x for x in kernel.storage.get("skills", ctx.owner_key, []) if x.get("id") != skill_id]
            kernel.storage.set("skills", ctx.owner_key, items)
            return {"ok": True}

        # ---- Scheduled ----
        @app.get("/api/mirror/scheduled")
        async def list_scheduled(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "items": kernel.storage.get("scheduled", ctx.owner_key, [])}

        @app.post("/api/mirror/scheduled")
        async def add_scheduled(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("scheduled", ctx.owner_key, [])
            item = {
                "id": f"sch-{secrets.token_hex(5)}",
                "title": str(body.get("title") or "").strip(),
                "cron": str(body.get("cron") or "0 9 * * *"),
                "prompt": str(body.get("prompt") or ""),
                "enabled": True,
                "createdAt": int(time.time() * 1000),
            }
            items.insert(0, item)
            kernel.storage.set("scheduled", ctx.owner_key, items)
            return {"ok": True, "item": item}

        @app.post("/api/mirror/scheduled/{job_id}/toggle")
        async def toggle_scheduled(request: Request, job_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("scheduled", ctx.owner_key, [])
            for it in items:
                if it.get("id") == job_id:
                    it["enabled"] = bool(body.get("enabled"))
            kernel.storage.set("scheduled", ctx.owner_key, items)
            return {"ok": True}

        @app.delete("/api/mirror/scheduled/{job_id}")
        async def delete_scheduled(request: Request, job_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = [x for x in kernel.storage.get("scheduled", ctx.owner_key, []) if x.get("id") != job_id]
            kernel.storage.set("scheduled", ctx.owner_key, items)
            return {"ok": True}

        # ---- Library & Artifacts ----
        @app.get("/api/mirror/library")
        async def list_library(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "items": kernel.storage.get("library", ctx.owner_key, [])}

        @app.post("/api/mirror/library")
        async def add_library(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("library", ctx.owner_key, [])
            item = {
                "id": f"lib-{secrets.token_hex(5)}",
                "title": str(body.get("title") or "").strip(),
                "content": str(body.get("content") or ""),
                "kind": str(body.get("kind") or "note"),
                "createdAt": int(time.time() * 1000),
            }
            items.insert(0, item)
            kernel.storage.set("library", ctx.owner_key, items)
            return {"ok": True, "item": item}

        @app.delete("/api/mirror/library/{item_id}")
        async def delete_library(request: Request, item_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = [x for x in kernel.storage.get("library", ctx.owner_key, []) if x.get("id") != item_id]
            kernel.storage.set("library", ctx.owner_key, items)
            return {"ok": True}

        @app.get("/api/mirror/artifacts")
        async def list_artifacts() -> dict[str, Any]:
            return {"ok": True, "artifacts": []}

        # ---- Goals ----
        @app.get("/api/mirror/goals")
        async def list_goals(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "goals": kernel.storage.get("goals", ctx.owner_key, [])}

        @app.post("/api/mirror/goals")
        async def add_goal(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("goals", ctx.owner_key, [])
            item = {
                "id": f"goal-{secrets.token_hex(5)}",
                "title": str(body.get("title") or "").strip(),
                "status": "active",
                "completed": False,
                "createdAt": int(time.time() * 1000),
            }
            items.insert(0, item)
            kernel.storage.set("goals", ctx.owner_key, items)
            return {"ok": True, "goal": item}

        @app.patch("/api/mirror/goals/{goal_id}")
        async def update_goal(request: Request, goal_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("goals", ctx.owner_key, [])
            for it in items:
                if it.get("id") == goal_id:
                    if "status" in body:
                        it["status"] = body["status"]
                    if "completed" in body:
                        it["completed"] = bool(body["completed"])
            kernel.storage.set("goals", ctx.owner_key, items)
            return {"ok": True}

        @app.delete("/api/mirror/goals/{goal_id}")
        async def delete_goal(request: Request, goal_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = [x for x in kernel.storage.get("goals", ctx.owner_key, []) if x.get("id") != goal_id]
            kernel.storage.set("goals", ctx.owner_key, items)
            return {"ok": True}

        # ---- Inbox ----
        @app.get("/api/mirror/inbox")
        async def list_inbox(request: Request, unread: int = 0) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = kernel.storage.get("inbox", ctx.owner_key, [])
            if unread:
                items = [x for x in items if not x.get("read")]
            return {"ok": True, "items": items}

        @app.post("/api/mirror/inbox/{item_id}/read")
        async def read_inbox_item(request: Request, item_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = kernel.storage.get("inbox", ctx.owner_key, [])
            for it in items:
                if it.get("id") == item_id:
                    it["read"] = True
            kernel.storage.set("inbox", ctx.owner_key, items)
            return {"ok": True}

        @app.post("/api/mirror/inbox/read-all")
        async def read_all_inbox(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = kernel.storage.get("inbox", ctx.owner_key, [])
            for it in items:
                it["read"] = True
            kernel.storage.set("inbox", ctx.owner_key, items)
            return {"ok": True}

        @app.delete("/api/mirror/inbox/{item_id}")
        async def delete_inbox_item(request: Request, item_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = [x for x in kernel.storage.get("inbox", ctx.owner_key, []) if x.get("id") != item_id]
            kernel.storage.set("inbox", ctx.owner_key, items)
            return {"ok": True}

        # ---- Knowledge Search, Docs, Uploads, Compaction, Usage, Export, Auth ----
        @app.post("/api/mirror/knowledge/search")
        async def search_knowledge(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            q = str(body.get("q") or "").strip().lower()
            hits = []
            for it in kernel.storage.get("library", ctx.owner_key, []):
                blob = f"{it.get('title', '')} {it.get('content', '')}".lower()
                if q and q in blob:
                    hits.append({"title": it.get("title"), "snippet": str(it.get("content", ""))[:200], "score": 1.0})
            return {"ok": True, "hits": hits}

        @app.get("/api/mirror/docs")
        async def list_docs(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "docs": kernel.storage.get("docs", ctx.owner_key, [])}

        @app.get("/api/mirror/usage")
        async def get_usage(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            u = kernel.storage.get("usage", ctx.owner_key, {"tasks": 0, "totalTokens": 0, "daily": {}})
            daily_list = sorted(u.get("daily", {}).values(), key=lambda x: x.get("date", ""), reverse=True)
            return {"ok": True, "totals": {"tasks": u.get("tasks", 0), "totalTokens": u.get("totalTokens", 0)}, "daily": daily_list}

        @app.post("/api/mirror/uploads")
        async def upload_file(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            uid = f"up-{secrets.token_hex(5)}"
            items = kernel.storage.get("uploads", ctx.owner_key, [])
            items.insert(0, {"id": uid, "filename": body.get("filename"), "ts": int(time.time() * 1000)})
            kernel.storage.set("uploads", ctx.owner_key, items[:50])
            return {"ok": True, "id": uid, "uploadId": uid}

        @app.post("/api/mirror/compaction")
        async def compact_conv() -> dict[str, Any]:
            return {"ok": True, "compacted": True}

        @app.get("/api/mirror/export")
        async def export_mirror(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {
                "ok": True,
                "userId": ctx.user_id,
                "tenantId": ctx.tenant_id,
                "identity": kernel.storage.get("identity", ctx.owner_key, {}),
                "memory": kernel.storage.get("memory", ctx.owner_key, {}),
                "goals": kernel.storage.get("goals", ctx.owner_key, []),
                "skills": kernel.storage.get("skills", ctx.owner_key, []),
                "library": kernel.storage.get("library", ctx.owner_key, []),
            }

        @app.post("/api/auth/register")
        async def auth_register(request: Request) -> JSONResponse:
            body = await request.json()
            uid = str(body.get("userId") or "").strip()
            pw = str(body.get("password") or "")
            if not uid or not pw:
                return JSONResponse({"ok": False, "error": "INVALID_INPUT", "message": "請輸入帳號與密碼"}, status_code=400)
            pw_hash = hashlib.sha256(f"{uid}:{pw}".encode("utf-8")).hexdigest()
            kernel.storage.set("accounts", uid, {"userId": uid, "pwHash": pw_hash})
            return JSONResponse({"ok": True, "token": secrets.token_urlsafe(24)})

        @app.post("/api/auth/login")
        async def auth_login(request: Request) -> JSONResponse:
            body = await request.json()
            uid = str(body.get("userId") or "").strip()
            pw = str(body.get("password") or "")
            acc = kernel.storage.get("accounts", uid)
            pw_hash = hashlib.sha256(f"{uid}:{pw}".encode("utf-8")).hexdigest()
            if not acc or acc.get("pwHash") != pw_hash:
                return JSONResponse({"ok": False, "error": "INVALID_CREDENTIALS", "message": "帳號或密碼錯誤"}, status_code=401)
            return JSONResponse({"ok": True, "token": secrets.token_urlsafe(24)})
