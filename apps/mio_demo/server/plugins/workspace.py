"""L3 Plugin: Demo Workspace (Goals, Scheduled, Inbox, Skills, Library, Docs, Usage, Auth)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse

from packages.l1_dsh_engine.engine import sanitize_segment
from packages.l2_agent_kernel.plugins import KernelPlugin, TenantContext

MAX_UPLOAD_BYTES = 5 * 1024 * 1024  # 5 MB hard cap


def _hash_password(password: str, salt: bytes | None = None) -> tuple[str, str]:
    s = salt or secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=s, n=16384, r=8, p=1, dklen=32)
    return s.hex(), dk.hex()


def _verify_password(password: str, salt_hex: str, expected_hex: str) -> bool:
    try:
        _, dk_hex = _hash_password(password, bytes.fromhex(salt_hex))
        return hmac.compare_digest(dk_hex, expected_hex)
    except Exception:
        return False


class WorkspacePlugin(KernelPlugin):
    name = "l3-workspace"

    def __init__(self) -> None:
        self._kernel: Any = None

    async def on_task_event(self, ctx: TenantContext, event: dict[str, Any]) -> None:
        # Usage & DeepSeek-equivalent token accounting is now recorded centrally by L2 QuotaManager.
        return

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
        async def list_artifacts(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = kernel.storage.get("uploads", ctx.owner_key, [])
            return {"ok": True, "artifacts": items}

        @app.get("/api/mirror/artifacts/download")
        async def download_artifact(request: Request, id: str = "") -> Any:
            ctx = await kernel.resolve_ctx(request)
            up_dir = kernel.data_dir / "uploads" / sanitize_segment(ctx.owner_key, "anon")
            if id and up_dir.is_dir():
                for p in up_dir.iterdir():
                    if p.name.startswith(f"{sanitize_segment(id, '')}-") and p.is_file():
                        return FileResponse(path=str(p), filename=p.name)
            return JSONResponse({"ok": False, "error": "ARTIFACT_NOT_FOUND"}, status_code=404)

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
            u = kernel.storage.get("usage", ctx.owner_key, {"tasks": 0, "totalTokens": 0, "equivalentTokens": 0, "daily": {}})
            daily_list = sorted(u.get("daily", {}).values(), key=lambda x: x.get("date", ""), reverse=True)
            sess = kernel.storage.get("auth_sessions", ctx.session_token) if ctx.session_token else None
            mode = (sess or {}).get("mode", "guest" if ctx.user_id.startswith("guest_") else "account")
            quota = kernel.quota.get_quota_status(ctx.owner_key, mode=mode)
            return {
                "ok": True,
                "totals": {
                    "tasks": u.get("tasks", 0),
                    "totalTokens": u.get("totalTokens", 0),
                    "equivalentTokens": u.get("equivalentTokens", u.get("totalTokens", 0)),
                },
                "quota": quota,
                "daily": daily_list,
            }

        @app.get("/api/mirror/preferences")
        async def get_preferences(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            prefs = kernel.storage.get("preferences", ctx.owner_key, {})
            return {"ok": True, "preferences": prefs if isinstance(prefs, dict) else {}}

        @app.put("/api/mirror/preferences")
        async def save_preferences(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            cur = kernel.storage.get("preferences", ctx.owner_key, {})
            if not isinstance(cur, dict):
                cur = {}
            lang = body.get("lang")
            if lang in ("zh-TW", "zh-CN", "en"):
                cur["lang"] = lang
            theme = body.get("theme")
            if theme in ("light", "dark"):
                cur["theme"] = theme
            cur["updatedAt"] = int(time.time() * 1000)
            kernel.storage.set("preferences", ctx.owner_key, cur)
            return {"ok": True, "preferences": cur}

        @app.get("/api/mirror/quota")
        async def get_quota(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            sess = kernel.storage.get("auth_sessions", ctx.session_token) if ctx.session_token else None
            mode = (sess or {}).get("mode", "guest" if ctx.user_id.startswith("guest_") else "account")
            return {"ok": True, "quota": kernel.quota.get_quota_status(ctx.owner_key, mode=mode)}

        @app.post("/api/mirror/uploads")
        async def upload_file(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            raw_name = str(body.get("filename") or "upload.txt").strip()
            safe_name = sanitize_segment(Path(raw_name).name, "upload.txt")
            content_b64 = str(body.get("contentBase64") or "")
            content_text = body.get("content")
            raw_bytes = b""
            if content_b64:
                try:
                    raw_bytes = base64.b64decode(content_b64, validate=True)
                except Exception:
                    return JSONResponse({"ok": False, "error": "INVALID_BASE64"}, status_code=400)
            elif isinstance(content_text, str):
                raw_bytes = content_text.encode("utf-8")
            if len(raw_bytes) > MAX_UPLOAD_BYTES:
                return JSONResponse(
                    {"ok": False, "error": "FILE_TOO_LARGE", "message": "檔案大小不可超過 5 MB"},
                    status_code=413,
                )

            uid = f"up-{secrets.token_hex(5)}"
            up_dir = kernel.data_dir / "uploads" / sanitize_segment(ctx.owner_key, "anon")
            up_dir.mkdir(parents=True, exist_ok=True)
            if raw_bytes:
                (up_dir / f"{uid}-{safe_name}").write_bytes(raw_bytes)
            items = kernel.storage.get("uploads", ctx.owner_key, [])
            items.insert(0, {"id": uid, "filename": safe_name, "bytes": len(raw_bytes), "ts": int(time.time() * 1000)})
            kernel.storage.set("uploads", ctx.owner_key, items[:50])
            return JSONResponse({"ok": True, "id": uid, "uploadId": uid, "filename": safe_name, "bytes": len(raw_bytes)})

        @app.post("/api/mirror/compaction")
        async def compact_conv(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            items = mem.get("items") or []
            trimmed = 0
            if len(items) > 20:
                trimmed = len(items) - 20
                mem["items"] = items[:20]
                kernel.storage.set("memory", ctx.owner_key, mem)
            return {"ok": True, "compacted": True, "trimmedItems": trimmed}

        @app.post("/api/mirror/import")
        async def import_mirror(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            for key in ("identity", "memory", "goals", "skills", "library"):
                if key in body and body[key] is not None:
                    kernel.storage.set(key, ctx.owner_key, body[key])
            return {"ok": True, "imported": True}

        @app.get("/api/mirror/plans")
        async def list_plans(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "plans": kernel.storage.get("plans", ctx.owner_key, [])}

        @app.post("/api/mirror/plans/{plan_id}/approve")
        async def approve_plan(request: Request, plan_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            plans = kernel.storage.get("plans", ctx.owner_key, [])
            for p in plans:
                if p.get("id") == plan_id:
                    p["status"] = "approved"
            kernel.storage.set("plans", ctx.owner_key, plans)
            return {"ok": True, "planId": plan_id, "status": "approved"}

        @app.post("/api/mirror/plans/{plan_id}/reject")
        async def reject_plan(request: Request, plan_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            plans = kernel.storage.get("plans", ctx.owner_key, [])
            for p in plans:
                if p.get("id") == plan_id:
                    p["status"] = "rejected"
            kernel.storage.set("plans", ctx.owner_key, plans)
            return {"ok": True, "planId": plan_id, "status": "rejected"}

        @app.post("/api/mirror/task-control/{task_id}/pause")
        async def pause_task(request: Request, task_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "taskId": task_id, "owner": ctx.owner_key, "status": "paused"}

        @app.post("/api/mirror/task-control/{task_id}/resume")
        async def resume_task(request: Request, task_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "taskId": task_id, "owner": ctx.owner_key, "status": "resumed"}

        @app.post("/api/mirror/task-control/{task_id}/answer")
        async def answer_task(request: Request, task_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            return {"ok": True, "taskId": task_id, "owner": ctx.owner_key, "answered": bool(body.get("answer"))}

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
            tenant_id = (request.headers.get("x-tenant-id") or "default").strip() or "default"
            if not uid or len(pw) < 6:
                return JSONResponse(
                    {"ok": False, "error": "INVALID_INPUT", "message": "請輸入帳號與至少 6 碼密碼"},
                    status_code=400,
                )
            if kernel.storage.get("accounts", uid):
                return JSONResponse({"ok": False, "error": "USER_EXISTS", "message": "帳號已存在"}, status_code=409)
            salt_hex, pw_hash = _hash_password(pw)
            kernel.storage.set("accounts", uid, {"userId": uid, "salt": salt_hex, "pwHash": pw_hash, "algo": "scrypt"})
            token = secrets.token_urlsafe(32)
            kernel.storage.set(
                "auth_sessions",
                token,
                {"userId": uid, "tenantId": tenant_id, "mode": "account", "createdAt": int(time.time() * 1000)},
            )
            quota = kernel.quota.get_quota_status(f"{tenant_id}:{uid}", mode="account")
            prefs = kernel.storage.get("preferences", f"{tenant_id}:{uid}", None)
            return JSONResponse({"ok": True, "userId": uid, "mode": "account", "token": token, "quota": quota, "preferences": prefs})

        @app.post("/api/auth/login")
        async def auth_login(request: Request) -> JSONResponse:
            body = await request.json()
            uid = str(body.get("userId") or "").strip()
            pw = str(body.get("password") or "")
            tenant_id = (request.headers.get("x-tenant-id") or "default").strip() or "default"
            acc = kernel.storage.get("accounts", uid)
            if not acc or not _verify_password(pw, str(acc.get("salt") or ""), str(acc.get("pwHash") or "")):
                return JSONResponse({"ok": False, "error": "INVALID_CREDENTIALS", "message": "帳號或密碼錯誤"}, status_code=401)
            token = secrets.token_urlsafe(32)
            kernel.storage.set(
                "auth_sessions",
                token,
                {"userId": uid, "tenantId": tenant_id, "mode": "account", "createdAt": int(time.time() * 1000)},
            )
            quota = kernel.quota.get_quota_status(f"{tenant_id}:{uid}", mode="account")
            prefs = kernel.storage.get("preferences", f"{tenant_id}:{uid}", None)
            return JSONResponse({"ok": True, "userId": uid, "mode": "account", "token": token, "quota": quota, "preferences": prefs})

        @app.post("/api/auth/guest")
        async def auth_guest(request: Request) -> JSONResponse:
            """Accountless IP-bound access ('免帳號使用'): binds isolation key to client IP."""
            tenant_id = (request.headers.get("x-tenant-id") or "default").strip() or "default"
            ip = kernel.get_client_ip(request)
            sess = kernel.issue_guest_session(ip, tenant_id=tenant_id)
            quota = kernel.quota.get_quota_status(f"{tenant_id}:{sess['userId']}", mode="guest")
            prefs = kernel.storage.get("preferences", f"{tenant_id}:{sess['userId']}", None)
            return JSONResponse(
                {
                    "ok": True,
                    "userId": sess["userId"],
                    "mode": "guest",
                    "ipHash": sess["ipHash"],
                    "token": sess["token"],
                    "quota": quota,
                    "preferences": prefs,
                }
            )

        @app.post("/api/auth/logout")
        async def auth_logout(request: Request) -> dict[str, Any]:
            auth_hdr = (request.headers.get("authorization") or "").strip()
            bearer = auth_hdr[7:].strip() if auth_hdr.lower().startswith("bearer ") else ""
            tok = (request.headers.get("x-session-token") or bearer or "").strip()
            revoked = bool(tok and kernel.storage.delete("auth_sessions", tok))
            return {"ok": True, "revoked": revoked}

        @app.get("/api/auth/me")
        async def auth_me(request: Request) -> dict[str, Any]:
            auth_hdr = (request.headers.get("authorization") or "").strip()
            bearer = auth_hdr[7:].strip() if auth_hdr.lower().startswith("bearer ") else ""
            tok = (request.headers.get("x-session-token") or bearer or "").strip()
            sess = kernel.storage.get("auth_sessions", tok) if tok else None
            if not isinstance(sess, dict) or not sess.get("userId"):
                return {"ok": True, "authenticated": False, "mode": "none", "userId": None, "quota": None}
            uid = str(sess["userId"])
            tid = str(sess.get("tenantId") or "default")
            mode = str(sess.get("mode") or ("guest" if uid.startswith("guest_") else "account"))
            quota = kernel.quota.get_quota_status(f"{tid}:{uid}", mode=mode)
            prefs = kernel.storage.get("preferences", f"{tid}:{uid}", None)
            return {
                "ok": True,
                "authenticated": True,
                "mode": mode,
                "userId": uid,
                "tenantId": tid,
                "ipHash": sess.get("ipHash"),
                "quota": quota,
                "preferences": prefs,
            }
