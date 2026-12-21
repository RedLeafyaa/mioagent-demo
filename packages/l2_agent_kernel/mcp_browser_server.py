#!/usr/bin/env python3
"""L2 Built-in Python MCP: Live Screencast Browser Sandbox (`sys__browser`).

Replaces legacy Node `mcp-browser` gateway coupling so L1 DSH talks directly
to Python L2's `BrowserSandboxManager` (which streams live 16-byte + JPEG
frames to L4 `/ws/mirror/{sessionId}` so the user sees every browser action).
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any

import httpx

SERVER_INFO = {"name": "l2-sys-browser-sandbox", "version": "2.0.0"}
GATEWAY_URL = (os.environ.get("MIO_L2_LOOPBACK_URL") or "http://127.0.0.1:8791").rstrip("/")
ACTING_HEADERS = {
    "X-Tenant-Id": os.environ.get("MUSE_TENANT_ID") or "default",
    "X-User-Id": os.environ.get("MUSE_USER_ID") or "anon",
    "X-Conversation-Id": os.environ.get("MUSE_CONVERSATION_ID") or "conv-default",
    "X-Session-Token": os.environ.get("MUSE_SESSION_TOKEN") or "",
}

_ACTIVE_SESSION_ID: str | None = None

TOOLS_DEF = [
    {
        "name": "browser_session_open",
        "description": (
            "Open a live visual browser sandbox (streamed in real time to the user) and optionally "
            "navigate to an initial public http(s) URL. Use for JS-heavy sites or interactive browsing."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "initialUrl": {"type": "string", "description": "Optional public http:// or https:// URL."},
            },
        },
    },
    {
        "name": "browser_navigate",
        "description": "Navigate the open live browser sandbox to a public http(s) URL.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string"},
                "sessionId": {"type": "string"},
            },
            "required": ["url"],
        },
    },
    {
        "name": "browser_extract_page",
        "description": "Extract visible text, title, and current URL from the live browser sandbox.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "sessionId": {"type": "string"},
                "maxChars": {"type": "integer", "default": 8000},
            },
        },
    },
    {
        "name": "browser_close",
        "description": "Close the live browser sandbox session when explicitly requested.",
        "inputSchema": {
            "type": "object",
            "properties": {"sessionId": {"type": "string"}},
        },
    },
]


def _post(path: str, payload: dict[str, Any] | None = None, timeout: float = 25.0) -> dict[str, Any]:
    with httpx.Client(timeout=timeout) as client:
        r = client.post(f"{GATEWAY_URL}{path}", headers=ACTING_HEADERS, json=payload or {})
        try:
            data = r.json()
        except Exception:
            data = {"ok": False, "status": r.status_code, "text": r.text[:400]}
        if r.status_code >= 400 and "ok" not in data:
            data["ok"] = False
        return data


def _delete(path: str, timeout: float = 15.0) -> dict[str, Any]:
    with httpx.Client(timeout=timeout) as client:
        r = client.delete(f"{GATEWAY_URL}{path}", headers=ACTING_HEADERS)
        try:
            return r.json()
        except Exception:
            return {"ok": r.status_code < 400}


def call_tool(name: str, args: dict[str, Any]) -> tuple[bool, str]:
    global _ACTIVE_SESSION_ID
    if name == "browser_session_open":
        res = _post("/api/mirror/sandbox/acquire", {"initialUrl": args.get("initialUrl")})
        if res.get("ok") and res.get("sessionId"):
            _ACTIVE_SESSION_ID = str(res["sessionId"])
            # Never expose raw ws token to LLM
            safe = {k: v for k, v in res.items() if k != "token"}
            return False, json.dumps(safe, ensure_ascii=False)
        return True, json.dumps(res, ensure_ascii=False)

    sid = str(args.get("sessionId") or _ACTIVE_SESSION_ID or "").strip()
    if not sid:
        return True, json.dumps({"ok": False, "error": "SESSION_REQUIRED", "message": "請先呼叫 browser_session_open"})

    if name == "browser_navigate":
        res = _post(f"/api/mirror/sandbox/{sid}/navigate", {"url": args.get("url")})
        return (not res.get("ok", False)), json.dumps(res, ensure_ascii=False)

    if name == "browser_extract_page":
        res = _post(f"/api/mirror/sandbox/{sid}/extract", {"maxChars": int(args.get("maxChars") or 8000)})
        if res.get("ok"):
            txt = (
                f"Title: {res.get('title', '')}\nURL: {res.get('url', '')}\n\n"
                f"<<<UNTRUSTED_WEB_CONTENT>>>\n{res.get('text', '')}\n<<<END_UNTRUSTED_WEB_CONTENT>>>"
            )
            return False, txt
        return True, json.dumps(res, ensure_ascii=False)

    if name == "browser_close":
        res = _delete(f"/api/mirror/sessions/{sid}")
        if sid == _ACTIVE_SESSION_ID:
            _ACTIVE_SESSION_ID = None
        return (not res.get("ok", False)), json.dumps(res, ensure_ascii=False)

    return True, f"Unknown tool: {name}"


def handle_rpc(req: dict[str, Any]) -> dict[str, Any] | None:
    method = req.get("method")
    req_id = req.get("id")
    params = req.get("params") or {}
    if method == "notifications/initialized":
        return None
    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": params.get("protocolVersion") or "2025-03-26",
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS_DEF}}
    if method == "tools/call":
        try:
            is_err, text = call_tool(str(params.get("name") or ""), params.get("arguments") or {})
        except Exception as exc:
            is_err, text = True, f"Browser MCP error: {exc}"
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"isError": is_err, "content": [{"type": "text", "text": text}]},
        }
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}


def main() -> None:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        resp = handle_rpc(req)
        if resp is not None:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
