"""L3 Plugin: Persona (SOUL), Long-Term Memory & Answer Feedback.

Completely decoupled from L2 Kernel: injects SOUL & Memory into the prompt via
`before_prompt(ctx, prompt_parts)` hook.
"""

from __future__ import annotations

import secrets
import time
from typing import Any

from fastapi import FastAPI, Request

from packages.l2_agent_kernel.plugins import KernelPlugin, TenantContext

DEFAULT_IDENTITY = {
    "displayName": "MioAgent",
    "soul": "你是 MioAgent，專業、務實且誠實的個人智慧助理。請用清晰結構回答，絕不編造即時事實。",
}


class PersonaPlugin(KernelPlugin):
    name = "l3-persona"

    def __init__(self) -> None:
        self._kernel: Any = None

    async def before_prompt(self, ctx: TenantContext, prompt_parts: list[str]) -> list[str]:
        if not self._kernel:
            return prompt_parts
        parts = list(prompt_parts)
        ident = self._kernel.storage.get("identity", ctx.owner_key, DEFAULT_IDENTITY)
        soul = str(ident.get("soul") or ident.get("systemPrompt") or "").strip()
        if soul:
            parts.append(f"[SOUL / 人格設定]\n{soul}")

        mem = self._kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
        mem_lines: list[str] = []
        if mem.get("summary"):
            mem_lines.append(str(mem["summary"]).strip())
        for it in (mem.get("items") or [])[:20]:
            txt = str(it.get("text") or "").strip()
            if txt:
                mem_lines.append(f"- {txt}")
        if mem_lines:
            parts.append("[長期記憶]\n" + "\n".join(mem_lines))
        return parts

    def register_routes(self, app: FastAPI, kernel: Any) -> None:
        self._kernel = kernel

        @app.get("/api/mirror/identity")
        async def get_identity(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            doc = kernel.storage.get("identity", ctx.owner_key, DEFAULT_IDENTITY)
            return {"ok": True, "identity": doc, **doc}

        @app.put("/api/mirror/identity")
        async def save_identity(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            doc = {
                "displayName": str(body.get("displayName") or body.get("name") or "MioAgent").strip(),
                "soul": str(body.get("soul") or body.get("systemPrompt") or ""),
                "updatedAt": int(time.time() * 1000),
            }
            kernel.storage.set("identity", ctx.owner_key, doc)
            return {"ok": True, "identity": doc}

        @app.post("/api/mirror/identity/reset")
        async def reset_identity(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            kernel.storage.set("identity", ctx.owner_key, dict(DEFAULT_IDENTITY))
            return {"ok": True, "identity": dict(DEFAULT_IDENTITY)}

        @app.get("/api/mirror/memory")
        async def get_memory(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            return {"ok": True, "memory": mem, "items": mem.get("items", [])}

        @app.put("/api/mirror/memory")
        async def save_memory(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            if "summary" in body:
                mem["summary"] = str(body["summary"] or "")
            kernel.storage.set("memory", ctx.owner_key, mem)
            return {"ok": True, "memory": mem}

        @app.post("/api/mirror/memory/items")
        async def add_memory_item(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            text = str(body.get("text") or "").strip()
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            item = {"id": f"mem-{secrets.token_hex(5)}", "text": text, "createdAt": int(time.time() * 1000)}
            mem.setdefault("items", []).insert(0, item)
            kernel.storage.set("memory", ctx.owner_key, mem)
            return {"ok": True, "item": item}

        @app.delete("/api/mirror/memory/items/{item_id}")
        async def delete_memory_item(request: Request, item_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            mem["items"] = [x for x in mem.get("items", []) if x.get("id") != item_id]
            kernel.storage.set("memory", ctx.owner_key, mem)
            return {"ok": True}

        @app.post("/api/mirror/feedback")
        async def submit_feedback(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("feedback", ctx.owner_key, [])
            items.insert(0, {**body, "ts": int(time.time() * 1000)})
            kernel.storage.set("feedback", ctx.owner_key, items[:200])
            return {"ok": True}
