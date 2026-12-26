"""L3 Plugin: Persona (SOUL), Long-Term Memory & Answer Feedback.

Completely decoupled from L2 Kernel: injects SOUL & Memory into the prompt via
`before_prompt(ctx, prompt_parts)` hook.
"""

from __future__ import annotations

import re
import secrets
import time
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import PlainTextResponse

from packages.l1_dsh_engine.engine import sanitize_segment
from packages.l2_agent_kernel.plugins import KernelPlugin, TenantContext

DEFAULT_IDENTITY = {
    "displayName": "MioAgent",
    "soul": "你是 MioAgent，专业、务实且诚实的个人智能助理。请用清晰结构回答，绝不编造实时事实。",
}

DEFAULT_SOUL_EN = (
    "You are MioAgent, a pragmatic, honest, and well-structured personal AI assistant. "
    "Answer clearly and never fabricate live facts."
)

_CJK_RE = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf]")
_ASCII_WORD_RE = re.compile(r"[A-Za-z]{2,}")


def _prefer_english(ctx: TenantContext) -> bool:
    if ctx.lang == "en":
        return True
    prompt = str(ctx.extra.get("prompt") or "").strip()
    if prompt and not _CJK_RE.search(prompt) and len(_ASCII_WORD_RE.findall(prompt)) >= 2:
        return True
    return False


class PersonaPlugin(KernelPlugin):
    name = "l3-persona"

    def __init__(self) -> None:
        self._kernel: Any = None

    def _profile_dir(self, owner_key: str) -> Path:
        d = self._kernel.data_dir / "profiles" / sanitize_segment(owner_key, "anon")
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _render_soul_md(self, doc: dict[str, Any]) -> str:
        name = str(doc.get("displayName") or "MioAgent").strip() or "MioAgent"
        soul = str(doc.get("soul") or doc.get("systemPrompt") or "").strip()
        return f"# {name}\n\n{soul}\n"

    def _sync_soul_md(self, owner_key: str, doc: dict[str, Any]) -> str:
        md = self._render_soul_md(doc)
        (self._profile_dir(owner_key) / "soul.md").write_text(md, encoding="utf-8")
        return md

    MAX_TITLE_LEN = 20
    MAX_SUMMARY_LEN = 100
    MAX_BODY_LEN = 10000

    def _normalize_mem_item(self, raw: Any) -> dict[str, Any] | None:
        if not isinstance(raw, dict):
            return None
        iid = str(raw.get("id") or f"mem-{secrets.token_hex(5)}")
        title = str(raw.get("title") or "").strip()[: self.MAX_TITLE_LEN]
        summary = str(raw.get("summary") or "").strip()[: self.MAX_SUMMARY_LEN]
        body = str(raw.get("body") or "").strip()[: self.MAX_BODY_LEN]
        legacy_text = str(raw.get("text") or raw.get("content") or "").strip()
        if not title and not summary and legacy_text:
            first_line = legacy_text.splitlines()[0].strip()
            if "：" in first_line[:24]:
                t_part, s_part = first_line.split("：", 1)
                title = t_part.strip()[: self.MAX_TITLE_LEN]
                summary = (s_part.strip() + ("\n" + "\n".join(legacy_text.splitlines()[1:]).strip() if len(legacy_text.splitlines()) > 1 else "")).strip()[: self.MAX_SUMMARY_LEN]
            elif ": " in first_line[:32]:
                t_part, s_part = first_line.split(": ", 1)
                title = t_part.strip()[: self.MAX_TITLE_LEN]
                summary = s_part.strip()[: self.MAX_SUMMARY_LEN]
            else:
                title = first_line[: self.MAX_TITLE_LEN]
                summary = legacy_text[: self.MAX_SUMMARY_LEN]
        if not title and summary:
            title = summary[: self.MAX_TITLE_LEN]
        if not summary and title:
            summary = title[: self.MAX_SUMMARY_LEN]
        if not title and not summary:
            return None
        kind = "full" if body else "brief"
        combined_text = f"{title}：{summary}" if title != summary else title
        return {
            "id": iid,
            "title": title,
            "summary": summary,
            "body": body,
            "kind": kind,
            "text": combined_text[:200],
            "createdAt": int(raw.get("createdAt") or int(time.time() * 1000)),
            "updatedAt": int(raw.get("updatedAt") or raw.get("createdAt") or int(time.time() * 1000)),
        }

    def _tokenize_rag(self, text: str) -> set[str]:
        low = str(text or "").lower()
        tokens: set[str] = set()
        for w in re.findall(r"[a-z0-9_]{2,}", low):
            tokens.add(w)
        cjk_runs = re.findall(r"[\u4e00-\u9fff\u3400-\u4dbf]+", low)
        for run in cjk_runs:
            if len(run) == 1:
                tokens.add(run)
            else:
                for i in range(len(run) - 1):
                    tokens.add(run[i : i + 2])
        return tokens

    def _search_memory_items(self, items: list[dict[str, Any]], query: str, limit: int = 3) -> list[tuple[float, dict[str, Any]]]:
        q_toks = self._tokenize_rag(query)
        if not q_toks:
            return []
        q_low = str(query or "").strip().lower()
        scored: list[tuple[float, dict[str, Any]]] = []
        for it in items:
            t_toks = self._tokenize_rag(it.get("title") or "")
            s_toks = self._tokenize_rag(it.get("summary") or "")
            b_toks = self._tokenize_rag(it.get("body") or "")
            score = (
                3.0 * len(q_toks & t_toks)
                + 2.0 * len(q_toks & s_toks)
                + 1.0 * len(q_toks & b_toks)
            )
            if q_low and len(q_low) >= 2:
                if q_low in str(it.get("title") or "").lower():
                    score += 4.0
                elif q_low in str(it.get("summary") or "").lower():
                    score += 2.5
                elif q_low in str(it.get("body") or "").lower():
                    score += 1.5
            if score > 0:
                scored.append((score, it))
        scored.sort(key=lambda pair: (-pair[0], -int(pair[1].get("updatedAt") or 0)))
        return scored[:limit]

    def _render_memory_md(self, mem: dict[str, Any]) -> str:
        lines = ["# Long-Term Memory", ""]
        summary = str(mem.get("summary") or "").strip()
        if summary:
            lines.append("## Summary")
            lines.append(summary)
            lines.append("")
        lines.append("## Items")
        items = [self._normalize_mem_item(it) for it in (mem.get("items") or [])]
        items = [it for it in items if it]
        if items:
            for it in items:
                lines.append(f"### {it['title']}")
                lines.append(f"- 摘要：{it['summary']}")
                if it.get("body"):
                    lines.append("")
                    lines.append(it["body"])
                lines.append("")
        else:
            lines.append("_(no items yet)_")
            lines.append("")
        return "\n".join(lines)

    def _sync_memory_md(self, owner_key: str, mem: dict[str, Any]) -> str:
        md = self._render_memory_md(mem)
        (self._profile_dir(owner_key) / "memory.md").write_text(md, encoding="utf-8")
        return md

    def _load_identity(self, owner_key: str) -> tuple[dict[str, Any], str]:
        doc = self._kernel.storage.get("identity", owner_key, dict(DEFAULT_IDENTITY))
        if not isinstance(doc, dict):
            doc = dict(DEFAULT_IDENTITY)
        soul_path = self._profile_dir(owner_key) / "soul.md"
        if soul_path.is_file():
            md = soul_path.read_text(encoding="utf-8")
        else:
            md = self._sync_soul_md(owner_key, doc)
        return doc, md

    def _load_memory(self, owner_key: str) -> tuple[dict[str, Any], str]:
        mem = self._kernel.storage.get("memory", owner_key, {"summary": "", "items": []})
        if not isinstance(mem, dict):
            mem = {"summary": "", "items": []}
        mem_path = self._profile_dir(owner_key) / "memory.md"
        if mem_path.is_file():
            md = mem_path.read_text(encoding="utf-8")
        else:
            md = self._sync_memory_md(owner_key, mem)
        return mem, md

    def _load_personas(self, owner_key: str) -> list[dict[str, Any]]:
        raw = self._kernel.storage.get("personas", owner_key, None)
        if isinstance(raw, list) and raw:
            return raw
        ident, _ = self._load_identity(owner_key)
        default_item = {
            "id": "default",
            "name": str(ident.get("displayName") or "MioAgent").strip() or "MioAgent",
            "markdown": str(ident.get("soul") or DEFAULT_IDENTITY["soul"]),
            "isDefault": True,
            "updatedAt": int(ident.get("updatedAt") or int(time.time() * 1000)),
        }
        return [default_item]

    def _save_personas(self, owner_key: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        self._kernel.storage.set("personas", owner_key, items)
        return items

    def _get_active_persona_id(self, owner_key: str) -> str:
        val = self._kernel.storage.get("active_persona", owner_key, "default")
        return str(val or "default").strip() or "default"

    def _set_active_persona_id(self, owner_key: str, persona_id: str) -> str:
        norm = str(persona_id or "default").strip() or "default"
        self._kernel.storage.set("active_persona", owner_key, norm)
        return norm

    async def before_prompt(self, ctx: TenantContext, prompt_parts: list[str]) -> list[str]:
        if not self._kernel:
            return prompt_parts
        parts = list(prompt_parts)
        use_en = _prefer_english(ctx)
        persona_id = str(ctx.extra.get("personaId") or "").strip() or self._get_active_persona_id(ctx.owner_key)
        soul = ""
        if persona_id == "none":
            soul = ""
        elif persona_id:
            for p in self._load_personas(ctx.owner_key):
                if str(p.get("id") or "") == persona_id:
                    soul = str(p.get("markdown") or p.get("soul") or "").strip()
                    break
        if not soul and persona_id != "none":
            ident, _ = self._load_identity(ctx.owner_key)
            soul = str(ident.get("soul") or ident.get("systemPrompt") or "").strip()
            if use_en and (not soul or soul == DEFAULT_IDENTITY["soul"]):
                soul = DEFAULT_SOUL_EN
        if soul:
            header = "[SOUL / Persona (soul.md)]" if use_en else "[SOUL / 专属人设 (soul.md)]"
            parts.append(f"{header}\n{soul}")

        if use_en:
            parts.append(
                "[Memory & Persona Write Policy]\n"
                "NEVER write casual queries (weather, time, one-off lookups, chit-chat) into memory or persona. "
                "Only propose persona changes when explicitly asked by the user (and require diff confirmation). "
                "Only store long-term memory items when the user explicitly asks to remember something or states a durable preference."
            )
            parts.append(
                "[Language Policy]\n"
                "Reply in natural English unless the user explicitly writes in or requests another language."
            )
            parts.append(
                "[Image Display Rules]\n"
                "You can display photos inline in chat using either mode:\n"
                "1. Download to the user's 24h Temp Space (recommended, bypasses hotlink blocks): call `file_download_image(url, filename, alt)` "
                "(or save an image file under `/workspace/temp/<current_conv>/...` in the sandbox and reference `/api/mirror/files/raw?scope=temp&path=<path>`), "
                "then embed the returned `![alt](/api/mirror/files/raw?scope=temp&path=...)` directly in your reply.\n"
                "2. External HTTPS hyperlink: if you have a verified publicly accessible `https://` image URL, embed it directly with `![alt](https://...)`.\n"
                "NEVER fabricate or guess unverified image URLs."
            )
        else:
            parts.append(
                "[记忆与人格写入防误写规则]\n"
                "严禁将天气查询、时间查询、一次性检索、日常闲聊等普通对话写入长期记忆或人格设定。"
                "仅在用户明确要求修改人设时才提出人格变更（需经用户 diff 确认）；仅在用户明确要求记住或陈述长期偏好时才写入分段记忆。"
            )
            parts.append(
                "[语言偏好]\n"
                "优先使用自然流畅的简体中文回复；若用户使用英文或其他语言提问，请匹配用户提问的语言。"
            )
            parts.append(
                "[图片展示规则]\n"
                "在回复中展示照片支持两种方式：\n"
                "1. 下载到用户 24 小时临时空间（推荐，更稳定且防盗链）：调用 `file_download_image(url, filename, alt)` "
                "（或在沙盒中将图片写入 `/workspace/temp/<当前会话>/...` 后引用 `/api/mirror/files/raw?scope=temp&path=<路径>`），"
                "然后直接把返回的 `![说明](/api/mirror/files/raw?scope=temp&path=...)` 嵌入回复。\n"
                "2. 外部 HTTPS 超链接：若已有可直接公开访问且已核实的 `https://...` 图片直链，也可直接在回复中用 `![说明](https://...)` 展示。\n"
                "严禁编造或猜测未核实的图片链接。"
            )

        if ctx.extra.get("readGlobalMemory") is False:
            return parts

        mem, _ = self._load_memory(ctx.owner_key)
        norm_items = [self._normalize_mem_item(it) for it in (mem.get("items") or [])]
        norm_items = [it for it in norm_items if it]
        mem_lines: list[str] = []
        if mem.get("summary"):
            mem_lines.append(str(mem["summary"]).strip())
        for it in norm_items[:40]:
            if it["kind"] == "full":
                tag = "Full" if use_en else "详记"
                mem_lines.append(f"- [id={it['id']} | {tag} | {it['title']}] {it['summary']}")
            else:
                mem_lines.append(f"- [id={it['id']} | {it['title']}] {it['summary']}")
        if mem_lines:
            mem_header = (
                "[Long-Term Memory Catalog (use memory_read tool for batch summary or full body)]"
                if use_en
                else "[长期记忆目录（可调用 memory_read 批量读摘要或按 ID 详读正文）]"
            )
            parts.append(f"{mem_header}\n" + "\n".join(mem_lines))

        # Vector-free RAG: automatically expand top-2 matching full-body memories for current prompt
        user_prompt = str(ctx.extra.get("prompt") or "").strip()
        full_items = [it for it in norm_items if it["kind"] == "full" and it.get("body")]
        if user_prompt and full_items:
            matched = self._search_memory_items(full_items, user_prompt, limit=2)
            expanded_blocks: list[str] = []
            for score, it in matched:
                if score >= 2.0:
                    expanded_blocks.append(f"### {it['title']}\n{it['body'][:3000]}")
            if expanded_blocks:
                rag_header = "[Matched Memory Details (On-Demand)]" if use_en else "[按需命中的长期记忆正文]"
                parts.append(f"{rag_header}\n" + "\n\n".join(expanded_blocks))
        return parts

    def register_routes(self, app: FastAPI, kernel: Any) -> None:
        self._kernel = kernel

        @app.get("/api/mirror/identity")
        async def get_identity(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            doc, md = self._load_identity(ctx.owner_key)
            return {"ok": True, "identity": doc, "filename": "soul.md", "markdown": md, **doc}

        @app.get("/api/mirror/identity/soul.md")
        async def get_soul_md(request: Request) -> PlainTextResponse:
            ctx = await kernel.resolve_ctx(request)
            _, md = self._load_identity(ctx.owner_key)
            return PlainTextResponse(md, media_type="text/markdown; charset=utf-8")

        @app.put("/api/mirror/identity")
        async def save_identity(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            raw_md = body.get("markdown")
            if isinstance(raw_md, str) and "soul" not in body and "systemPrompt" not in body:
                lines = raw_md.strip().splitlines()
                name = str(body.get("displayName") or "MioAgent").strip() or "MioAgent"
                if lines and lines[0].startswith("# "):
                    name = lines[0][2:].strip() or name
                    soul_text = "\n".join(lines[1:]).strip()
                else:
                    soul_text = raw_md.strip()
                doc = {"displayName": name, "soul": soul_text, "updatedAt": int(time.time() * 1000)}
                kernel.storage.set("identity", ctx.owner_key, doc)
                (self._profile_dir(ctx.owner_key) / "soul.md").write_text(raw_md, encoding="utf-8")
                return {"ok": True, "identity": doc, "filename": "soul.md", "markdown": raw_md}

            doc = {
                "displayName": str(body.get("displayName") or body.get("name") or "MioAgent").strip() or "MioAgent",
                "soul": str(body.get("soul") or body.get("systemPrompt") or ""),
                "updatedAt": int(time.time() * 1000),
            }
            kernel.storage.set("identity", ctx.owner_key, doc)
            md = self._sync_soul_md(ctx.owner_key, doc)
            return {"ok": True, "identity": doc, "filename": "soul.md", "markdown": md}

        @app.post("/api/mirror/identity/reset")
        async def reset_identity(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            doc = dict(DEFAULT_IDENTITY)
            kernel.storage.set("identity", ctx.owner_key, doc)
            md = self._sync_soul_md(ctx.owner_key, doc)
            return {"ok": True, "identity": doc, "filename": "soul.md", "markdown": md}

        @app.get("/api/mirror/personas")
        async def list_personas(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {
                "ok": True,
                "personas": self._load_personas(ctx.owner_key),
                "activePersonaId": self._get_active_persona_id(ctx.owner_key),
            }

        @app.put("/api/mirror/personas/active")
        async def set_active_persona(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            pid = str(body.get("personaId") or body.get("id") or "default").strip() or "default"
            items = self._load_personas(ctx.owner_key)
            if pid != "none" and not any(str(it.get("id")) == pid for it in items):
                return {"ok": False, "error": "Persona not found"}
            active_id = self._set_active_persona_id(ctx.owner_key, pid)
            return {"ok": True, "activePersonaId": active_id, "personas": items}

        @app.post("/api/mirror/personas")
        async def create_persona(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            name = str(body.get("name") or "").strip() or "New Persona"
            markdown = str(body.get("markdown") or body.get("soul") or "").strip()
            items = list(self._load_personas(ctx.owner_key))
            item = {
                "id": f"persona-{secrets.token_hex(4)}",
                "name": name[:64],
                "markdown": markdown[:16000],
                "isDefault": False,
                "updatedAt": int(time.time() * 1000),
            }
            items.append(item)
            self._save_personas(ctx.owner_key, items)
            return {"ok": True, "persona": item, "personas": items}

        @app.put("/api/mirror/personas/{persona_id}")
        async def update_persona(request: Request, persona_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = list(self._load_personas(ctx.owner_key))
            updated = None
            for it in items:
                if str(it.get("id")) == persona_id:
                    if "name" in body:
                        it["name"] = (str(body["name"]).strip() or it.get("name") or "Persona")[:64]
                    if "markdown" in body or "soul" in body:
                        it["markdown"] = str(body.get("markdown") if "markdown" in body else body.get("soul") or "")[:16000]
                    it["updatedAt"] = int(time.time() * 1000)
                    updated = it
                    if persona_id == "default":
                        doc = {"displayName": it["name"], "soul": it["markdown"], "updatedAt": it["updatedAt"]}
                        kernel.storage.set("identity", ctx.owner_key, doc)
                        self._sync_soul_md(ctx.owner_key, doc)
                    break
            if not updated:
                return {"ok": False, "error": "Persona not found"}
            self._save_personas(ctx.owner_key, items)
            return {"ok": True, "persona": updated, "personas": items}

        @app.delete("/api/mirror/personas/{persona_id}")
        async def delete_persona(request: Request, persona_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            if persona_id == "default":
                return {"ok": False, "error": "Cannot delete default persona"}
            items = [it for it in self._load_personas(ctx.owner_key) if str(it.get("id")) != persona_id]
            self._save_personas(ctx.owner_key, items)
            active_id = self._get_active_persona_id(ctx.owner_key)
            if active_id == persona_id:
                active_id = self._set_active_persona_id(ctx.owner_key, "default")
            return {"ok": True, "personas": items, "activePersonaId": active_id}

        @app.get("/api/mirror/memory")
        async def get_memory(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            mem, md = self._load_memory(ctx.owner_key)
            norm_items = [self._normalize_mem_item(it) for it in (mem.get("items") or [])]
            norm_items = [it for it in norm_items if it]
            mem_out = {**mem, "items": norm_items}
            return {"ok": True, "memory": mem_out, "items": norm_items, "filename": "memory.md", "markdown": md}

        @app.get("/api/mirror/memory/memory.md")
        async def get_memory_md(request: Request) -> PlainTextResponse:
            ctx = await kernel.resolve_ctx(request)
            _, md = self._load_memory(ctx.owner_key)
            return PlainTextResponse(md, media_type="text/markdown; charset=utf-8")

        @app.put("/api/mirror/memory")
        async def save_memory(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            if not isinstance(mem, dict):
                mem = {"summary": "", "items": []}
            if "summary" in body:
                mem["summary"] = str(body["summary"] or "")
            if isinstance(body.get("markdown"), str) and "summary" not in body:
                raw_md = body["markdown"]
                mem["summary"] = raw_md.strip()
                kernel.storage.set("memory", ctx.owner_key, mem)
                (self._profile_dir(ctx.owner_key) / "memory.md").write_text(raw_md, encoding="utf-8")
                return {"ok": True, "memory": mem, "filename": "memory.md", "markdown": raw_md}
            kernel.storage.set("memory", ctx.owner_key, mem)
            md = self._sync_memory_md(ctx.owner_key, mem)
            return {"ok": True, "memory": mem, "filename": "memory.md", "markdown": md}

        @app.post("/api/mirror/memory/items")
        async def add_memory_item(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            now_ms = int(time.time() * 1000)
            raw_item = {
                "id": f"mem-{secrets.token_hex(5)}",
                "title": body.get("title") or "",
                "summary": body.get("summary") or "",
                "body": body.get("body") or "",
                "text": body.get("text") or "",
                "createdAt": now_ms,
                "updatedAt": now_ms,
            }
            item = self._normalize_mem_item(raw_item)
            if not item:
                return {"ok": False, "error": "Memory title or summary is required"}
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            if not isinstance(mem, dict):
                mem = {"summary": "", "items": []}
            mem.setdefault("items", []).insert(0, item)
            mem["items"] = mem["items"][:200]
            kernel.storage.set("memory", ctx.owner_key, mem)
            md = self._sync_memory_md(ctx.owner_key, mem)
            return {"ok": True, "item": item, "filename": "memory.md", "markdown": md}

        @app.put("/api/mirror/memory/items/{item_id}")
        async def update_memory_item(request: Request, item_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            if not isinstance(mem, dict):
                mem = {"summary": "", "items": []}
            updated = None
            new_items: list[dict[str, Any]] = []
            for raw in mem.get("items", []):
                cur = self._normalize_mem_item(raw)
                if not cur:
                    continue
                if cur["id"] == item_id:
                    merged = {
                        **cur,
                        "title": body.get("title", cur["title"]),
                        "summary": body.get("summary", cur["summary"]),
                        "body": body.get("body", cur["body"]),
                        "updatedAt": int(time.time() * 1000),
                    }
                    updated = self._normalize_mem_item(merged)
                    if updated:
                        new_items.append(updated)
                else:
                    new_items.append(cur)
            if not updated:
                return {"ok": False, "error": "MEMORY_NOT_FOUND"}
            mem["items"] = new_items
            kernel.storage.set("memory", ctx.owner_key, mem)
            md = self._sync_memory_md(ctx.owner_key, mem)
            return {"ok": True, "item": updated, "filename": "memory.md", "markdown": md}

        @app.post("/api/mirror/memory/search")
        async def search_memory(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            q = str(body.get("q") or body.get("query") or "").strip()
            limit = max(1, min(int(body.get("limit") or 6), 20))
            mem, _ = self._load_memory(ctx.owner_key)
            norm_items = [self._normalize_mem_item(it) for it in (mem.get("items") or [])]
            norm_items = [it for it in norm_items if it]
            hits = [
                {**it, "score": round(score, 2)}
                for score, it in self._search_memory_items(norm_items, q, limit=limit)
            ]
            return {"ok": True, "hits": hits, "items": hits}

        @app.post("/api/mirror/memory/read")
        async def read_memory(request: Request) -> dict[str, Any]:
            """Flexible scoped memory read for Agent tools: single/batch, summary/full-text, optional filters."""
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            mode = str(body.get("mode") or "").strip().lower()
            include_body_param = body.get("includeBody")
            fields_param = body.get("fields")
            if isinstance(fields_param, list):
                want_body = "body" in [str(f).lower() for f in fields_param]
                mode = "detail" if want_body else "summary"
            elif include_body_param is not None:
                want_body = bool(include_body_param)
                mode = "detail" if want_body else "summary"
            elif mode in ("detail", "full", "all"):
                want_body = True
                mode = "detail"
            else:
                want_body = False
                mode = "summary"

            raw_ids = body.get("ids")
            ids_filter = [str(x).strip() for x in raw_ids if str(x).strip()] if isinstance(raw_ids, list) else []
            if body.get("id") and str(body.get("id")).strip():
                single_id = str(body.get("id")).strip()
                if single_id not in ids_filter:
                    ids_filter.append(single_id)
            query = str(body.get("query") or body.get("q") or body.get("keyword") or "").strip()
            kind_filter = str(body.get("kind") or "all").strip().lower()
            offset = max(0, int(body.get("offset") or 0))
            default_limit = 50 if not want_body else 20
            limit = max(1, min(int(body.get("limit") or default_limit), 100))
            max_body_chars = max(200, min(int(body.get("maxBodyChars") or self.MAX_BODY_LEN), self.MAX_BODY_LEN))

            mem, _ = self._load_memory(ctx.owner_key)
            norm_items = [self._normalize_mem_item(it) for it in (mem.get("items") or [])]
            norm_items = [it for it in norm_items if it]
            if kind_filter in ("brief", "full"):
                norm_items = [it for it in norm_items if it["kind"] == kind_filter]

            selected: list[dict[str, Any]]
            if ids_filter:
                id_set = set(ids_filter)
                low_set = {x.lower() for x in ids_filter}
                selected = [
                    it for it in norm_items
                    if it["id"] in id_set or it["title"].lower() in low_set
                ]
            elif query:
                selected = [it for _, it in self._search_memory_items(norm_items, query, limit=offset + limit)]
            else:
                selected = norm_items

            total_matched = len(selected)
            sliced = selected[offset : offset + limit]
            out_items: list[dict[str, Any]] = []
            for it in sliced:
                entry: dict[str, Any] = {
                    "id": it["id"],
                    "title": it["title"],
                    "summary": it["summary"],
                    "kind": it["kind"],
                    "updatedAt": it["updatedAt"],
                }
                if want_body:
                    full_body = it.get("body") or ""
                    entry["body"] = full_body[:max_body_chars]
                    if len(full_body) > max_body_chars:
                        entry["bodyTruncated"] = True
                out_items.append(entry)
            return {
                "ok": True,
                "mode": mode,
                "includeBody": want_body,
                "total": total_matched,
                "offset": offset,
                "count": len(out_items),
                "items": out_items,
            }

        @app.delete("/api/mirror/memory/items/{item_id}")
        async def delete_memory_item(request: Request, item_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            if not isinstance(mem, dict):
                mem = {"summary": "", "items": []}
            mem["items"] = [x for x in mem.get("items", []) if x.get("id") != item_id]
            kernel.storage.set("memory", ctx.owner_key, mem)
            md = self._sync_memory_md(ctx.owner_key, mem)
            return {"ok": True, "filename": "memory.md", "markdown": md}

        @app.post("/api/mirror/feedback")
        async def submit_feedback(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("feedback", ctx.owner_key, [])
            items.insert(0, {**body, "ts": int(time.time() * 1000)})
            kernel.storage.set("feedback", ctx.owner_key, items[:200])
            return {"ok": True}
