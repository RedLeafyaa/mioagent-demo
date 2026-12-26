#!/usr/bin/env python3
"""L2 Built-in Python MCP: Per-User Isolated Docker Script/Terminal Sandbox (`sys__script`).

Strictly scoped to the caller's authenticated `owner_key` via L2 loopback API.
NEVER accepts a `containerId` or `owner` parameter from the model so prompt
injection cannot jump to another user's container.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any

import httpx

SERVER_INFO = {"name": "l2-sys-script-sandbox", "version": "1.0.0"}
GATEWAY_URL = (os.environ.get("MIO_L2_LOOPBACK_URL") or "http://127.0.0.1:8790").rstrip("/")
ACTING_HEADERS = {
    "X-Tenant-Id": os.environ.get("MUSE_TENANT_ID") or "default",
    "X-User-Id": os.environ.get("MUSE_USER_ID") or "anon",
    "X-Conversation-Id": os.environ.get("MUSE_CONVERSATION_ID") or "conv-default",
    "X-Session-Token": os.environ.get("MUSE_SESSION_TOKEN") or "",
    "X-Internal-Secret": os.environ.get("MIO_INTERNAL_SECRET") or "",
}

TOOLS_DEF = [
    {
        "name": "sandbox_exec",
        "description": (
            "Run a bash or Node.js script inside the current user's isolated, "
            "network-disabled, unprivileged Docker sandbox container. "
            "Mounts ONLY the current user's files: `/workspace/vault` (read-only permanent library) "
            "and `/workspace/temp/<current_conversation>` (read-write 24h temp workspace, default working directory). "
            "Files created in cwd automatically appear in the user's 24h Temp Space and can be promoted to Vault via `file_save_to_vault`."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "language": {
                    "type": "string",
                    "enum": ["bash", "node"],
                    "default": "bash",
                    "description": "Runtime inside the sandbox container: 'bash' or 'node'.",
                },
                "code": {
                    "type": "string",
                    "description": "Command or script to execute inside /workspace.",
                },
                "timeoutSec": {
                    "type": "integer",
                    "default": 15,
                    "description": "Execution timeout in seconds (1-30).",
                },
            },
            "required": ["code"],
        },
    },
]


def call_tool(name: str, args: dict[str, Any]) -> tuple[bool, str]:
    if name != "sandbox_exec":
        return True, f"Unknown tool: {name}"
    code = str(args.get("code") or "")
    if not code.strip():
        return True, json.dumps({"ok": False, "error": "EMPTY_CODE"}, ensure_ascii=False)
    payload = {
        "language": str(args.get("language") or "bash"),
        "code": code[:65536],
        "timeoutSec": max(1, min(int(args.get("timeoutSec") or 15), 30)),
    }
    with httpx.Client(timeout=35.0) as client:
        r = client.post(f"{GATEWAY_URL}/api/mirror/script-sandbox/exec", headers=ACTING_HEADERS, json=payload)
        try:
            data = r.json()
        except Exception:
            data = {"ok": False, "status": r.status_code, "text": r.text[:400]}
    return (not bool(data.get("ok"))), json.dumps(data, ensure_ascii=False)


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
            is_err, text = True, f"Script sandbox MCP error: {exc}"
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"isError": is_err, "content": [{"type": "text", "text": text}]},
        }
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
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
