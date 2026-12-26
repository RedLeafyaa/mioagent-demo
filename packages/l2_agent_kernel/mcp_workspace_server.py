#!/usr/bin/env python3
"""L2 Built-in Python MCP: Workspace Documents & Long-Term Memory Proposal (`sys__docs`).

Connects directly to Python L2/L4 HTTP loopback so the LLM sees the exact same
workspace documents (`GET /api/mirror/docs`, e.g. `test.md`) as the right-hand
Docs panel, can create/edit/delete Markdown documents (triggering inline doc
cards), and can propose long-term memory writes (`POST /api/mirror/memory/propose`)
which trigger a mandatory manual approval card in chat.
"""

from __future__ import annotations

import json
import os
import re
import sys
from typing import Any
from urllib.parse import quote

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")

import httpx

SERVER_INFO = {"name": "l2-sys-workspace-docs-memory", "version": "2.0.0"}
GATEWAY_URL = (os.environ.get("MIO_L2_LOOPBACK_URL") or "http://127.0.0.1:8791").rstrip("/")
ACTING_HEADERS = {
    "X-Tenant-Id": os.environ.get("MUSE_TENANT_ID") or "default",
    "X-User-Id": os.environ.get("MUSE_USER_ID") or "anon",
    "X-Conversation-Id": os.environ.get("MUSE_CONVERSATION_ID") or "conv-default",
    "X-Session-Token": os.environ.get("MUSE_SESSION_TOKEN") or "",
    "X-Internal-Secret": os.environ.get("MIO_INTERNAL_SECRET") or "",
}

TOOLS_DEF = [
    {
        "name": "doc_list",
        "description": "List all workspace documents visible in the user's right-hand Documents panel.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "doc_read",
        "description": "Read a workspace document's full content by docId or filename/title (e.g. 'test.md').",
        "inputSchema": {
            "type": "object",
            "properties": {
                "docId": {"type": "string", "description": "Document ID or filename/title."},
                "title": {"type": "string", "description": "Optional filename/title if docId is unknown."},
            },
        },
    },
    {
        "name": "doc_create",
        "description": (
            "Create a new Markdown or text document in the user's workspace Documents panel. "
            "Use this whenever the user asks to generate, save, or create a document/report/note; "
            "it also displays a clickable document card in chat."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Filename with extension, e.g. 'report.md'."},
                "content": {"type": "string", "description": "Full Markdown/text content of the document."},
            },
            "required": ["title", "content"],
        },
    },
    {
        "name": "doc_edit",
        "description": "Update an existing workspace document's content (or title) by docId or filename.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "docId": {"type": "string", "description": "Document ID or filename/title."},
                "content": {"type": "string", "description": "Updated full document content."},
                "title": {"type": "string", "description": "Optional new title."},
            },
            "required": ["docId", "content"],
        },
    },
    {
        "name": "doc_delete",
        "description": "Delete a workspace document by docId or filename.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "docId": {"type": "string", "description": "Document ID or filename/title."},
            },
            "required": ["docId"],
        },
    },
    {
        "name": "memory_list",
        "description": (
            "List the current user's long-term memories (strictly isolated to the current user). "
            "All parameters are optional: filter by kind ('brief'|'full'|'all') or keyword, "
            "and optionally set includeBody=true to batch-return full bodies too."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["all", "brief", "full"], "description": "Optional filter by memory type."},
                "keyword": {"type": "string", "description": "Optional keyword filter."},
                "includeBody": {"type": "boolean", "default": False, "description": "Set true to include full body text in the batch listing."},
                "limit": {"type": "integer", "description": "Optional max count (default 50)."},
                "offset": {"type": "integer", "description": "Optional pagination offset."},
            },
        },
    },
    {
        "name": "memory_read",
        "description": (
            "Flexibly read the current user's long-term memories (strictly isolated to current user). "
            "All parameters are optional: read a single memory (`id`), batch-read multiple (`ids`), "
            "filter by `query`, or omit both to read all. Choose summary-only (`mode='summary'` / `includeBody=false`) "
            "or full-text (`mode='detail'` / `includeBody=true`) freely for single or batch reads."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "Optional single memory ID or exact title."},
                "ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional list of memory IDs (or exact titles) to batch-read.",
                },
                "query": {"type": "string", "description": "Optional keyword query to match relevant memories."},
                "kind": {"type": "string", "enum": ["all", "brief", "full"], "description": "Optional filter by brief/full."},
                "mode": {
                    "type": "string",
                    "enum": ["summary", "detail"],
                    "description": "Optional: 'summary' (title+summary) or 'detail' (title+summary+body).",
                },
                "includeBody": {"type": "boolean", "description": "Optional shorthand: true = include body, false = title+summary only."},
                "fields": {
                    "type": "array",
                    "items": {"type": "string", "enum": ["title", "summary", "body"]},
                    "description": "Optional explicit field selection.",
                },
                "maxBodyChars": {"type": "integer", "description": "Optional max body chars per item (default 10000)."},
                "limit": {"type": "integer", "description": "Optional max items to return."},
                "offset": {"type": "integer", "description": "Optional pagination offset."},
            },
        },
    },
    {
        "name": "memory_search",
        "description": (
            "Search the current user's long-term memories by keyword (non-vector RAG). "
            "Returns ranked matches; optionally control whether full body is included."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search keywords."},
                "kind": {"type": "string", "enum": ["all", "brief", "full"], "description": "Optional filter by brief/full."},
                "includeBody": {"type": "boolean", "default": True, "description": "Optional: include full body in results (default true)."},
                "limit": {"type": "integer", "description": "Optional max matches (default 8)."},
            },
            "required": ["query"],
        },
    },
    {
        "name": "file_list",
        "description": (
            "List files and folders in the current user's isolated File Manager. "
            "Supports permanent library ('vault', mounted read-only at /workspace/vault) and "
            "24-hour temporary workspace ('temp', organized by conversation folder, mounted read-write at /workspace/temp). "
            "All parameters are optional."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "scope": {"type": "string", "enum": ["all", "vault", "temp"], "default": "all", "description": "Which space to list: 'vault', 'temp', or 'all'."},
                "path": {"type": "string", "description": "Optional subfolder path inside the selected scope."},
                "recursive": {"type": "boolean", "default": False, "description": "Optional: list nested files recursively."},
                "currentConversationOnly": {"type": "boolean", "default": False, "description": "Optional: for temp scope, list only the current conversation folder."},
            },
        },
    },
    {
        "name": "file_read",
        "description": (
            "Read one file (`path`) or batch-read multiple files (`paths`) from the current user's Vault or 24h Temp Space. "
            "Never accesses other users' files. Paths may be prefixed with 'vault/' or 'temp/', or pass `scope`."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Single file path, e.g. 'vault/notes.md' or 'temp/<conv>/out.csv'."},
                "paths": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional array of file paths for batch reading.",
                },
                "scope": {"type": "string", "enum": ["vault", "temp"], "description": "Optional default scope if path has no 'vault/' or 'temp/' prefix."},
                "offset": {"type": "integer", "description": "Optional char offset for long text files."},
                "maxChars": {"type": "integer", "description": "Optional max chars per file (default 24000)."},
                "previewOnly": {"type": "boolean", "default": False, "description": "Optional: read only first 800 chars + metadata."},
            },
        },
    },
    {
        "name": "file_search",
        "description": (
            "Search the current user's Vault and/or 24h Temp Space by filename or text content."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Keyword to match in filenames or text content."},
                "scope": {"type": "string", "enum": ["all", "vault", "temp"], "default": "all"},
                "searchContent": {"type": "boolean", "default": True, "description": "Whether to also search inside text files."},
                "limit": {"type": "integer", "default": 20},
            },
            "required": ["query"],
        },
    },
    {
        "name": "file_write_temp",
        "description": (
            "Create or update a working file inside the current conversation's 24-hour Temporary Space "
            "(also immediately accessible inside the script sandbox at /workspace/temp/<current_conv>/). "
            "Use this for drafts, intermediate scripts, scraped data, and outputs before deciding whether to save to permanent Vault."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Relative filename or subpath, e.g. 'analysis.md' or 'data/result.json'."},
                "content": {"type": "string", "description": "Text/UTF-8 file content."},
            },
            "required": ["path", "content"],
        },
    },
    {
        "name": "file_download_image",
        "description": (
            "Download a remote https:// image into the current conversation's 24-hour Temp Space "
            "(/workspace/temp/<current_conv>/) and return a ready-to-embed same-origin `previewUrl` "
            "and Markdown `![alt](previewUrl)`. Prefer this when sharing web photos so they render "
            "reliably in chat even if the source site blocks hotlinking."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Remote http(s):// image URL to download."},
                "filename": {"type": "string", "description": "Optional filename or subpath inside temp space, e.g. 'photo.jpg' or 'gallery/item.png'."},
                "alt": {"type": "string", "description": "Optional short caption / alt text for Markdown embedding."},
                "referer": {"type": "string", "description": "Optional Referer URL if the source site checks hotlink headers."},
            },
            "required": ["url"],
        },
    },
    {
        "name": "file_save_to_vault",
        "description": (
            "Save a file permanently into the user's Vault (long-term library). "
            "Either promote an existing temp file (`tempPath`, optional `vaultFolder` & `newName`) "
            "OR save new text content directly (`vaultPath` + `content`). Only call when long-term retention is needed or requested."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "tempPath": {"type": "string", "description": "Existing file path in 24h Temp Space to promote to Vault."},
                "vaultFolder": {"type": "string", "description": "Optional destination folder in Vault (default root)."},
                "newName": {"type": "string", "description": "Optional new filename when promoting."},
                "vaultPath": {"type": "string", "description": "Direct destination path in Vault when writing `content` directly."},
                "content": {"type": "string", "description": "Text content when writing directly to `vaultPath`."},
            },
        },
    },
    {
        "name": "file_mkdir",
        "description": "Create a folder inside the current user's Vault (or Temp Space).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Folder path to create, e.g. 'Reports/2026'."},
                "scope": {"type": "string", "enum": ["vault", "temp"], "default": "vault"},
            },
            "required": ["path"],
        },
    },
    {
        "name": "file_delete",
        "description": "Delete a file or folder in the current user's Temp Space (or Vault if explicitly requested by user).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "File or folder path to delete."},
                "scope": {"type": "string", "enum": ["temp", "vault"], "default": "temp"},
            },
            "required": ["path"],
        },
    },
    {
        "name": "memory_propose",
        "description": (
            "Propose adding, updating, or deleting a long-term memory item for the user. "
            "Title max 20 chars, summary max 100 chars, optional body max 10000 chars. "
            "This NEVER writes directly; it creates a manual approval card in chat so the user "
            "can review and approve or reject the memory change."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["add", "update", "delete"],
                    "description": "Memory operation: add, update, or delete.",
                },
                "title": {"type": "string", "description": "Short title (max 20 chars)."},
                "summary": {"type": "string", "description": "Concise summary (max 100 chars)."},
                "body": {"type": "string", "description": "Optional full Markdown body (max 10000 chars)."},
                "content": {"type": "string", "description": "Memory content (fallback if title/summary omitted)."},
                "category": {"type": "string", "description": "Category such as preference, fact, or rule."},
                "reason": {"type": "string", "description": "Brief reason why this should be remembered."},
                "itemId": {"type": "string", "description": "Existing memory itemId (required for update/delete)."},
            },
            "required": ["action"],
        },
    },
    {
        "name": "schedule_list",
        "description": "List all scheduled / recurring tasks configured for the current user.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "schedule_create",
        "description": (
            "Create a new recurring scheduled task for the user (stored in the Scheduler panel). "
            "Use this whenever the user asks to set up a daily/weekly/periodic reminder or automated task."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Short human-readable task title (e.g. '澳门每日天气提醒')."},
                "cron": {"type": "string", "description": "5-field cron expression (e.g. '30 8 * * *' for daily 08:30)."},
                "prompt": {"type": "string", "description": "The instruction prompt to execute on schedule."},
            },
            "required": ["title", "cron", "prompt"],
        },
    },
    {
        "name": "schedule_delete",
        "description": "Delete a scheduled task by its jobId.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "jobId": {"type": "string", "description": "Scheduled task ID (e.g. 'sch-xxxxx')."},
            },
            "required": ["jobId"],
        },
    },
]


def _req(method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    if ACTING_HEADERS["X-User-Id"] in ("", "anon") and not ACTING_HEADERS["X-Session-Token"]:
        return {
            "ok": False,
            "error": "MISSING_TENANT_IDENTITY",
            "message": "缺少用户身份上下文，拒绝访问匿名工作区",
        }
    url = f"{GATEWAY_URL}{path}"
    with httpx.Client(timeout=15.0) as client:
        r = client.request(method, url, headers=ACTING_HEADERS, json=body)
        try:
            data = r.json()
        except Exception:
            data = {"ok": False, "status": r.status_code, "text": r.text[:500]}
        if r.status_code >= 400 and isinstance(data, dict):
            data.setdefault("ok", False)
            data.setdefault("status", r.status_code)
        return data if isinstance(data, dict) else {"ok": True, "data": data}


def _resolve_doc_id(doc_id_or_name: str) -> str:
    raw = str(doc_id_or_name or "").strip()
    if not raw:
        return ""
    res = _req("GET", "/api/mirror/docs")
    docs = res.get("docs") if isinstance(res.get("docs"), list) else []
    for d in docs:
        if str(d.get("id") or d.get("docId") or "") == raw:
            return str(d.get("id") or d.get("docId"))
    low = raw.lower()
    for d in docs:
        t = str(d.get("title") or d.get("name") or "").strip().lower()
        if t == low:
            return str(d.get("id") or d.get("docId"))
    return raw


def _call_tool(name: str, args: dict[str, Any]) -> tuple[dict[str, Any], bool]:
    if ACTING_HEADERS["X-User-Id"] in ("", "anon") and not ACTING_HEADERS["X-Session-Token"]:
        return {
            "ok": False,
            "error": "MISSING_TENANT_IDENTITY",
            "message": "缺少用户身份上下文，拒绝访问匿名工作区",
        }, True
    if name == "doc_list":
        res = _req("GET", "/api/mirror/docs")
        docs = res.get("docs") if isinstance(res.get("docs"), list) else []
        summary = [
            {
                "docId": d.get("id") or d.get("docId"),
                "title": d.get("title") or d.get("name"),
                "revision": d.get("revision", 0),
                "updatedAt": d.get("updatedAt"),
                "length": len(str(d.get("content") or "")),
            }
            for d in docs
        ]
        return {"ok": True, "count": len(summary), "docs": summary}, False

    if name == "doc_read":
        target = str(args.get("docId") or args.get("title") or args.get("name") or "").strip()
        if not target:
            return {"ok": False, "error": "MISSING_DOC_ID"}, True
        did = _resolve_doc_id(target)
        if not _SAFE_ID_RE.match(did):
            return {"ok": False, "error": "INVALID_DOC_ID"}, True
        res = _req("GET", f"/api/mirror/docs/{quote(did, safe='')}")
        return res, not bool(res.get("ok"))

    if name == "doc_create":
        title = str(args.get("title") or args.get("name") or "").strip()
        content = str(args.get("content") or "")
        if not title:
            title = "document.md"
        res = _req(
            "POST",
            "/api/mirror/docs",
            {
                "title": title,
                "name": title,
                "content": content,
                "conversationId": ACTING_HEADERS["X-Conversation-Id"],
            },
        )
        return res, not bool(res.get("ok"))

    if name == "doc_edit":
        target = str(args.get("docId") or args.get("title") or "").strip()
        if not target:
            return {"ok": False, "error": "MISSING_DOC_ID"}, True
        did = _resolve_doc_id(target)
        if not _SAFE_ID_RE.match(did):
            return {"ok": False, "error": "INVALID_DOC_ID"}, True
        payload: dict[str, Any] = {"content": str(args.get("content") or "")}
        if args.get("title"):
            payload["title"] = str(args["title"])
        res = _req("PUT", f"/api/mirror/docs/{quote(did, safe='')}", payload)
        return res, not bool(res.get("ok"))

    if name == "doc_delete":
        target = str(args.get("docId") or args.get("title") or "").strip()
        if not target:
            return {"ok": False, "error": "MISSING_DOC_ID"}, True
        did = _resolve_doc_id(target)
        if not _SAFE_ID_RE.match(did):
            return {"ok": False, "error": "INVALID_DOC_ID"}, True
        res = _req("DELETE", f"/api/mirror/docs/{quote(did, safe='')}")
        return res, not bool(res.get("ok"))

    if name == "memory_list":
        payload: dict[str, Any] = {
            "includeBody": bool(args.get("includeBody", False)),
            "kind": str(args.get("kind") or "all"),
        }
        if args.get("keyword"):
            payload["query"] = str(args["keyword"]).strip()
        if args.get("limit") is not None:
            payload["limit"] = int(args["limit"])
        if args.get("offset") is not None:
            payload["offset"] = int(args["offset"])
        res = _req("POST", "/api/mirror/memory/read", payload)
        return res, not bool(res.get("ok"))

    if name == "memory_read":
        payload = {}
        for key in ("id", "ids", "query", "kind", "mode", "includeBody", "fields", "maxBodyChars", "limit", "offset"):
            if key in args and args[key] is not None:
                payload[key] = args[key]
        res = _req("POST", "/api/mirror/memory/read", payload)
        return res, not bool(res.get("ok"))

    if name == "memory_search":
        payload = {
            "query": str(args.get("query") or args.get("q") or "").strip(),
            "kind": str(args.get("kind") or "all"),
            "includeBody": bool(args.get("includeBody", True)),
            "limit": int(args.get("limit") or 8),
        }
        res = _req("POST", "/api/mirror/memory/read", payload)
        return res, not bool(res.get("ok"))

    if name == "file_list":
        sc = str(args.get("scope") or "all").strip().lower()
        path_q = quote(str(args.get("path") or "").strip(), safe="/")
        rec = "1" if args.get("recursive") else "0"
        cur_only = "1" if args.get("currentConversationOnly") else "0"
        res = _req("GET", f"/api/mirror/files?scope={quote(sc, safe='')}&path={path_q}&recursive={rec}&currentConversationOnly={cur_only}")
        return res, not bool(res.get("ok"))

    if name == "file_read":
        payload = {}
        for key in ("path", "paths", "scope", "offset", "maxChars", "previewOnly"):
            if key in args and args[key] is not None:
                payload[key] = args[key]
        res = _req("POST", "/api/mirror/files/read", payload)
        return res, not bool(res.get("ok"))

    if name == "file_search":
        payload = {
            "query": str(args.get("query") or "").strip(),
            "scope": str(args.get("scope") or "all"),
            "searchContent": args.get("searchContent", True) is not False,
            "limit": int(args.get("limit") or 20),
        }
        res = _req("POST", "/api/mirror/files/search", payload)
        return res, not bool(res.get("ok"))

    if name == "file_write_temp":
        payload = {
            "scope": "temp",
            "path": str(args.get("path") or "").strip(),
            "content": str(args.get("content") if args.get("content") is not None else ""),
            "conversationId": ACTING_HEADERS["X-Conversation-Id"],
        }
        res = _req("POST", "/api/mirror/files/write", payload)
        return res, not bool(res.get("ok"))

    if name == "file_download_image":
        payload = {
            "url": str(args.get("url") or "").strip(),
            "filename": str(args.get("filename") or "").strip(),
            "alt": str(args.get("alt") or "").strip(),
            "referer": str(args.get("referer") or "").strip(),
            "conversationId": ACTING_HEADERS["X-Conversation-Id"],
        }
        res = _req("POST", "/api/mirror/files/fetch-image", payload)
        return res, not bool(res.get("ok"))

    if name == "file_save_to_vault":
        temp_path = str(args.get("tempPath") or "").strip()
        if temp_path:
            payload = {
                "tempPath": temp_path,
                "vaultFolder": str(args.get("vaultFolder") or "").strip(),
                "newName": str(args.get("newName") or "").strip(),
            }
            res = _req("POST", "/api/mirror/files/promote", payload)
            return res, not bool(res.get("ok"))
        vault_path = str(args.get("vaultPath") or "").strip()
        if not vault_path:
            return {"ok": False, "error": "Provide either tempPath or vaultPath+content"}, True
        res = _req("POST", "/api/mirror/files/write", {
            "scope": "vault",
            "path": vault_path,
            "content": str(args.get("content") if args.get("content") is not None else ""),
        })
        return res, not bool(res.get("ok"))

    if name == "file_mkdir":
        res = _req("POST", "/api/mirror/files/mkdir", {
            "scope": str(args.get("scope") or "vault"),
            "path": str(args.get("path") or "").strip(),
        })
        return res, not bool(res.get("ok"))

    if name == "file_delete":
        sc = quote(str(args.get("scope") or "temp").strip(), safe="")
        p = quote(str(args.get("path") or "").strip(), safe="/")
        res = _req("DELETE", f"/api/mirror/files?scope={sc}&path={p}")
        return res, not bool(res.get("ok"))

    if name == "memory_propose":
        action = str(args.get("action") or "add").strip().lower()
        title = str(args.get("title") or "").strip()[:20]
        summary = str(args.get("summary") or "").strip()[:100]
        body_text = str(args.get("body") or "").strip()[:10000]
        content = str(args.get("content") or "").strip() or (f"{title}：{summary}" if title and summary else (summary or title))
        reason = str(args.get("reason") or "请求用户审批后再写入长期记忆").strip()
        category = str(args.get("category") or "preference").strip()
        item_id = str(args.get("itemId") or "").strip()
        res = _req(
            "POST",
            "/api/mirror/memory/propose",
            {
                "action": action,
                "title": title,
                "summary": summary,
                "body": body_text,
                "content": content,
                "reason": reason,
                "category": category,
                "itemId": item_id,
                "sessionId": ACTING_HEADERS["X-Conversation-Id"],
            },
        )
        if res.get("ok"):
            return {
                "ok": True,
                "status": "pending_user_approval",
                "approval": res.get("approval"),
                "message": "已提交长期记忆修改申请，聊天区已弹出审批卡片，等待用户手动批准后才会生效。",
            }, False
        return res, True

    if name == "schedule_list":
        res = _req("GET", "/api/mirror/scheduled")
        items = res.get("items") if isinstance(res.get("items"), list) else []
        return {"ok": True, "count": len(items), "items": items}, False

    if name == "schedule_create":
        title = str(args.get("title") or "").strip() or "定时任务"
        cron = str(args.get("cron") or "0 9 * * *").strip()
        prompt = str(args.get("prompt") or "").strip()
        if not prompt:
            return {"ok": False, "error": "MISSING_PROMPT"}, True
        res = _req("POST", "/api/mirror/scheduled", {"title": title, "cron": cron, "prompt": prompt})
        return res, not bool(res.get("ok"))

    if name == "schedule_delete":
        jid = str(args.get("jobId") or args.get("id") or "").strip()
        if not jid:
            return {"ok": False, "error": "MISSING_JOB_ID"}, True
        if not _SAFE_ID_RE.match(jid):
            return {"ok": False, "error": "INVALID_JOB_ID"}, True
        res = _req("DELETE", f"/api/mirror/scheduled/{quote(jid, safe='')}")
        return res, not bool(res.get("ok"))

    return {"ok": False, "error": f"UNKNOWN_TOOL:{name}"}, True


def _write(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> None:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}

        if method == "initialize":
            _write(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": "2025-06-18",
                        "capabilities": {"tools": {}},
                        "serverInfo": SERVER_INFO,
                    },
                }
            )
        elif method == "notifications/initialized":
            continue
        elif method == "tools/list":
            _write({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS_DEF}})
        elif method == "tools/call":
            tname = str(params.get("name") or "")
            targs = params.get("arguments") or {}
            try:
                payload, is_err = _call_tool(tname, targs if isinstance(targs, dict) else {})
            except Exception as exc:
                payload, is_err = {"ok": False, "error": str(exc)}, True
            _write(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "isError": is_err,
                        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
                    },
                }
            )
        elif req_id is not None:
            _write({"jsonrpc": "2.0", "id": req_id, "result": {}})


if __name__ == "__main__":
    main()
