#!/usr/bin/env python3
"""L2 Built-in System MCP: Public Web Fetch (`sys__curl`) in a Resident Shared Empty Sandbox.

Two-Layer Defense:
  1. Network-only Public Internet Guard:
     - Allows ONLY `http://` and `https://` public URLs (GET / HEAD).
     - Blocks localhost, RFC1918 LAN, link-local, cloud metadata (169.254.169.254),
       and non-HTTP schemes (`file://`, `ftp://`, `gopher://`).
     - Manually verifies EVERY HTTP redirect hop against SSRF rules.
     - Compatible with TUN/Clash Fake-IP (`198.18.0.0/15`) for resolved public domains.
  2. Zero Local File / Upload Access:
     - Process chdirs into a shared EMPTY directory (`MIO_EMPTY_SANDBOX_DIR`) with
       ZERO user files or uploads mounted.
     - Pure Python `httpx` HTTP client — never spawns shell `curl`, never supports
       `-d @file`, `-T`, or local file reads.

Approval & Toggle Policy:
  - Zero-approval (built-in L2 tool, no user confirmation card needed).
  - Backend-toggleable via `MIO_ENABLE_CURL_MCP=0` / `boot.py --disable-curl-mcp`
    so developers can disable it cleanly when testing the Browser Sandbox.
"""

from __future__ import annotations

import json
import os
import re
import sys
from html import unescape
from pathlib import Path
from typing import Any
from urllib.parse import urljoin

import httpx

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from packages.l2_agent_kernel.mcp_projector import validate_user_mcp_url

SERVER_INFO = {"name": "l2-sys-curl-sandbox", "version": "1.0.0"}
MAX_REDIRECTS = 5
MAX_RESPONSE_BYTES = 512 * 1024  # 512 KB hard cap
SCRIPT_STYLE_RE = re.compile(r"<(script|style|noscript)[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL)
TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"\s{3,}")


def ensure_empty_sandbox_cwd() -> Path:
    """Chdir into a resident shared empty directory containing zero user files."""
    raw = os.environ.get("MIO_EMPTY_SANDBOX_DIR") or "/tmp/mio-empty-sandbox"
    sandbox = Path(raw).resolve()
    sandbox.mkdir(parents=True, exist_ok=True)
    try:
        os.chdir(sandbox)
    except OSError:
        pass
    return sandbox


def strip_html_to_text(html_body: str) -> str:
    cleaned = SCRIPT_STYLE_RE.sub(" ", html_body)
    cleaned = TAG_RE.sub(" ", cleaned)
    cleaned = unescape(cleaned)
    return WS_RE.sub("\n\n", cleaned).strip()


def fetch_public_url(
    url: str,
    *,
    method: str = "GET",
    max_chars: int = 12000,
    timeout_sec: float = 15.0,
) -> dict[str, Any]:
    """Perform SSRF-safe public HTTP(S) GET/HEAD with per-hop redirect validation."""
    m = (method or "GET").strip().upper()
    if m not in ("GET", "HEAD"):
        return {"ok": False, "error": "FORBIDDEN_METHOD", "message": "僅允許 GET 或 HEAD 公開網頁抓取"}

    current_url = (url or "").strip()
    ok, reason = validate_user_mcp_url(current_url)
    if not ok:
        return {"ok": False, "error": "URL_BLOCKED", "message": reason}

    max_chars = max(500, min(int(max_chars or 12000), 40000))
    headers = {
        "User-Agent": "MioAgent-L2-WebFetch/1.0 (+public-read-only)",
        "Accept": "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
    }

    with httpx.Client(timeout=httpx.Timeout(timeout_sec, connect=10.0), follow_redirects=False) as client:
        for _ in range(MAX_REDIRECTS + 1):
            resp = client.request(m, current_url, headers=headers)
            if resp.status_code in (301, 302, 303, 307, 308):
                loc = resp.headers.get("location")
                if not loc:
                    break
                next_url = urljoin(current_url, loc)
                ok_next, reason_next = validate_user_mcp_url(next_url)
                if not ok_next:
                    return {
                        "ok": False,
                        "error": "REDIRECT_BLOCKED",
                        "message": f"重新導向目標遭安全策略攔截：{reason_next}",
                    }
                current_url = next_url
                continue

            raw_bytes = resp.content[:MAX_RESPONSE_BYTES]
            ctype = resp.headers.get("content-type", "")
            text = raw_bytes.decode(resp.encoding or "utf-8", errors="replace")
            if "html" in ctype.lower():
                text = strip_html_to_text(text)
            truncated = len(text) > max_chars or len(resp.content) > MAX_RESPONSE_BYTES
            excerpt = text[:max_chars]
            fenced = (
                f"URL: {current_url}\nHTTP {resp.status_code} ({ctype})\n\n"
                f"<<<UNTRUSTED_WEB_CONTENT>>>\n{excerpt}\n<<<END_UNTRUSTED_WEB_CONTENT>>>"
            )
            return {
                "ok": resp.status_code < 400,
                "url": current_url,
                "status": resp.status_code,
                "contentType": ctype,
                "truncated": truncated,
                "content": fenced,
            }

    return {"ok": False, "error": "TOO_MANY_REDIRECTS", "message": f"超過最大重新導向次數 ({MAX_REDIRECTS})"}


TOOLS_DEF = [
    {
        "name": "curl_fetch",
        "description": (
            "Lightweight, zero-approval public web fetcher running inside an isolated empty sandbox. "
            "Use this FIRST for static web pages, JSON APIs, or docs without launching the heavy browser sandbox. "
            "Only accesses public http(s) URLs; cannot access local files, uploads, or private networks."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Public http:// or https:// URL to fetch."},
                "method": {"type": "string", "enum": ["GET", "HEAD"], "default": "GET"},
                "maxChars": {"type": "integer", "default": 12000, "minimum": 500, "maximum": 40000},
            },
            "required": ["url"],
        },
    }
]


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
        name = params.get("name")
        args = params.get("arguments") or {}
        if name != "curl_fetch":
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"isError": True, "content": [{"type": "text", "text": f"Unknown tool: {name}"}]},
            }
        try:
            res = fetch_public_url(
                str(args.get("url") or ""),
                method=str(args.get("method") or "GET"),
                max_chars=int(args.get("maxChars") or 12000),
            )
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "isError": not res.get("ok", False),
                    "content": [{"type": "text", "text": res.get("content") or json.dumps(res, ensure_ascii=False)}],
                },
            }
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"isError": True, "content": [{"type": "text", "text": f"Fetch error: {exc}"}]},
            }
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}


def main() -> None:
    ensure_empty_sandbox_cwd()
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
