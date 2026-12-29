#!/usr/bin/env python3
"""L2 Built-in Python MCP: Progressive Platform User Settings Gateway (`sys__platform`)."""
from __future__ import annotations
import json, os, re, sys
from typing import Any
from urllib.parse import quote, urlparse
import httpx

SERVER_INFO = {"name": "l2-sys-platform-settings", "version": "1.0.0"}
GATEWAY_URL = (os.environ.get("MIO_L2_LOOPBACK_URL") or "http://127.0.0.1:8790").rstrip("/")
ACTING_HEADERS = {
    "X-Tenant-Id": os.environ.get("MUSE_TENANT_ID") or "default",
    "X-User-Id": os.environ.get("MUSE_USER_ID") or "anon",
    "X-Conversation-Id": os.environ.get("MUSE_CONVERSATION_ID") or "conv-default",
    "X-Session-Token": os.environ.get("MUSE_SESSION_TOKEN") or "",
    "X-Internal-Secret": os.environ.get("MIO_INTERNAL_SECRET") or "",
}
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")

TOOLS_DEF = [{
    "name": "platform_settings",
    "description": (
        "Progressive gateway for MioAgent platform user settings: Skills (install/preview/toggle/delete from GitHub or SKILL.md URLs), "
        "MCP Connectors (probe/add/toggle/delete Streamable HTTP MCP servers), User Preferences (lang/theme/timezone), and Models/Approval Scopes. "
        "Call action='help' (optional params.domain='skills'|'connectors'|'preferences'|'approvals'|'models') first to see exact sub-actions. "
        "High-impact writes (skills.install, skills.delete, connectors.add, connectors.delete, approvals.set_auto) create an interactive user Approval card."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "action": {"type": "string", "description": "Sub-action name, e.g. 'help', 'skills.preview_url', 'skills.install', 'connectors.probe', 'connectors.add', 'preferences.set'."},
            "params": {"type": "object", "description": "Action-specific arguments object."},
        },
        "required": ["action"],
    },
}]

HELP_CATALOG: dict[str, dict[str, Any]] = {
    "skills": {
        "skills.list": {"approval": False, "params": {}, "desc": "List installed/shared skills and enabled status."},
        "skills.preview_url": {"approval": False, "params": {"url": "GitHub or SKILL.md URL"}, "desc": "Fetch & parse a remote skill URL before installing."},
        "skills.check_updates": {"approval": False, "params": {}, "desc": "Check remote URL skills for upstream updates."},
        "skills.toggle": {"approval": False, "params": {"skillId": "string", "enabled": "boolean"}, "desc": "Enable or disable an installed skill."},
        "skills.install": {"approval": True, "params": {"url": "optional GitHub/SKILL.md URL", "name": "optional", "description": "optional", "content": "optional", "reason": "optional"}, "desc": "Preview and propose installing a Skill (mandatory Approval card)."},
        "skills.delete": {"approval": True, "params": {"skillId": "string", "name": "optional", "reason": "optional"}, "desc": "Propose deleting a Skill (mandatory Approval card)."},
    },
    "connectors": {
        "connectors.list": {"approval": False, "params": {}, "desc": "List system (read-only) and user MCP connectors."},
        "connectors.probe": {"approval": False, "params": {"connectorId": "optional id", "url": "optional Streamable HTTP MCP URL", "headers": "optional dict", "token": "optional"}, "desc": "Probe an existing connector OR test an unknown URL for Streamable HTTP MCP."},
        "connectors.toggle": {"approval": False, "params": {"connectorId": "string", "enabled": "boolean"}, "desc": "Enable or disable a user MCP connector."},
        "connectors.add": {"approval": True, "params": {"name": "display name", "url": "https://... Streamable HTTP MCP URL", "transport": "streamable-http", "token": "optional", "headers": "optional dict", "reason": "optional"}, "desc": "Propose adding a Streamable HTTP MCP connector (mandatory Approval card)."},
        "connectors.delete": {"approval": True, "params": {"connectorId": "string", "name": "optional", "reason": "optional"}, "desc": "Propose deleting a user MCP connector (system connectors are read-only)."},
    },
    "preferences": {
        "preferences.get": {"approval": False, "params": {}, "desc": "Get current lang, theme, timezone."},
        "preferences.set": {"approval": False, "params": {"lang": "zh-CN|zh-TW|en", "theme": "light|dark", "timezone": "string"}, "desc": "Update UI preferences and sync live."},
    },
    "models": {"models.list": {"approval": False, "params": {}, "desc": "List available LLM models."}},
    "approvals": {
        "approvals.list": {"approval": False, "params": {}, "desc": "List approval scopes and auto-approval settings."},
        "approvals.set_auto": {"approval": True, "params": {"scope": "scope id (sandbox forbidden)", "autoApprove": "boolean", "reason": "optional"}, "desc": "Propose updating auto-approval policy (mandatory Approval card)."},
    },
}

def _api(method: str, path: str, body: dict[str, Any] | None = None, timeout: float = 20.0) -> tuple[int, dict[str, Any]]:
    with httpx.Client(timeout=timeout) as client:
        r = client.request(method, f"{GATEWAY_URL}{path}", headers=ACTING_HEADERS, json=body if body is not None else None)
    try:
        data = r.json()
    except Exception:
        data = {"ok": r.status_code < 400, "raw": r.text[:1000]}
    return r.status_code, data if isinstance(data, dict) else {"ok": r.status_code < 400, "data": data}

def _probe_remote_mcp_url(url: str, headers: dict[str, str] | None = None, token: str = "") -> dict[str, Any]:
    parsed = urlparse(url)
    if parsed.scheme not in ("https", "http") or not parsed.netloc:
        return {"ok": False, "isMcp": False, "error": "INVALID_URL"}
    host = (parsed.hostname or "").lower()
    if host in ("localhost", "127.0.0.1", "0.0.0.0", "::1") or host.startswith(("10.", "192.168.", "169.254.")):
        return {"ok": False, "isMcp": False, "error": "PRIVATE_HOST_BLOCKED"}
    req_headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream", "User-Agent": "MioAgent-MCP-Probe/1.0"}
    if isinstance(headers, dict):
        for k, v in headers.items():
            if isinstance(k, str) and isinstance(v, str) and k.strip():
                req_headers[k.strip()] = v.strip()
    if token:
        req_headers["Authorization"] = f"Bearer {token.strip()}"
    payload = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "MioAgent", "version": "4.0"}}}
    try:
        with httpx.Client(timeout=12.0, follow_redirects=True) as client:
            r = client.post(url, headers=req_headers, json=payload)
        ct, body_text, server_info = (r.headers.get("content-type") or "").lower(), r.text[:4000], None
        if "json" in ct:
            try:
                j = r.json()
                server_info = (j.get("result") or {}).get("serverInfo") if isinstance(j, dict) else None
            except Exception:
                pass
        elif "event-stream" in ct:
            for line in body_text.splitlines():
                if line.startswith("data:"):
                    try:
                        j = json.loads(line[5:].strip())
                        if isinstance(j, dict) and isinstance(j.get("result"), dict):
                            server_info = j["result"].get("serverInfo")
                            break
                    except Exception:
                        pass
        is_mcp = r.status_code in (200, 202) and (server_info is not None or '"jsonrpc"' in body_text or "protocolVersion" in body_text)
        return {"ok": True, "url": url, "statusCode": r.status_code, "isMcp": is_mcp, "transport": "streamable-http" if is_mcp else "unknown", "serverInfo": server_info, "suggestedName": (server_info or {}).get("name") if isinstance(server_info, dict) else parsed.hostname}
    except Exception as exc:
        return {"ok": False, "url": url, "isMcp": False, "error": str(exc)[:240]}

def _create_platform_approval(title: str, summary: str, reason: str, platform_action: dict[str, Any]) -> tuple[dict[str, Any], bool]:
    st, data = _api("POST", "/api/mirror/approvals", {
        "kind": "platform_setting",
        "sessionId": os.environ.get("MUSE_CONVERSATION_ID") or "conv-default",
        "title": title[:160], "summary": summary[:500], "reason": reason[:300],
        "platformAction": platform_action, "ttlSec": 1800,
    })
    if st >= 400 or not data.get("ok"):
        return {"ok": False, "error": data.get("error") or f"HTTP_{st}", "detail": data}, True
    apr = data.get("approval") or {}
    return {"ok": True, "status": "pending_approval", "approvalId": apr.get("id"), "title": apr.get("title"), "summary": apr.get("summary"), "message": "Approval card created in the user's Approvals panel. Wait for user confirmation."}, False

def _call_tool(name: str, args: dict[str, Any]) -> tuple[dict[str, Any], bool]:
    if name != "platform_settings":
        return {"ok": False, "error": f"UNKNOWN_TOOL:{name}"}, True
    action = str(args.get("action") or "help").strip().lower()
    params = args.get("params") if isinstance(args.get("params"), dict) else {}

    if action in ("help", "list_actions", "discover"):
        domain = str(params.get("domain") or "").strip().lower()
        if domain and domain in HELP_CATALOG:
            return {"ok": True, "domain": domain, "actions": HELP_CATALOG[domain]}, False
        return {"ok": True, "domains": list(HELP_CATALOG.keys()), "actions": HELP_CATALOG}, False

    if action == "skills.list":
        st, d = _api("GET", "/api/mirror/skills"); return d, st >= 400
    if action == "skills.preview_url":
        url = str(params.get("url") or "").strip()
        if not url: return {"ok": False, "error": "URL_REQUIRED"}, True
        st, d = _api("POST", "/api/mirror/skills/preview-url", {"url": url}, timeout=25.0); return d, st >= 400
    if action == "skills.check_updates":
        st, d = _api("POST", "/api/mirror/skills/check-updates", {}, timeout=25.0); return d, st >= 400
    if action == "skills.toggle":
        sid = str(params.get("skillId") or "").strip()
        if not _SAFE_ID_RE.match(sid): return {"ok": False, "error": "INVALID_SKILL_ID"}, True
        st, d = _api("POST", f"/api/mirror/skills/{quote(sid, safe='')}/toggle", {"enabled": bool(params.get("enabled", True))}); return d, st >= 400
    if action == "skills.install":
        url = str(params.get("url") or params.get("sourceUrl") or "").strip()
        s_name, s_desc, s_content = str(params.get("name") or "").strip(), str(params.get("description") or "").strip(), str(params.get("content") or "").strip()
        preview_info = None
        if url and not s_content:
            pst, pdata = _api("POST", "/api/mirror/skills/preview-url", {"url": url}, timeout=25.0)
            if pst >= 400 or not pdata.get("ok"):
                return {"ok": False, "error": pdata.get("error") or "PREVIEW_FAILED", "message": pdata.get("message") or "Failed to fetch skill from URL"}, True
            prev = pdata.get("preview") or {}
            preview_info = prev
            url, s_name, s_desc = str(prev.get("url") or url), s_name or str(prev.get("name") or "Remote Skill"), s_desc or str(prev.get("description") or "")
        if not s_name and not url: return {"ok": False, "error": "URL_OR_NAME_REQUIRED"}, True
        payload = {"url": url, "sourceUrl": url, "name": s_name, "description": s_desc}
        if s_content: payload["content"] = s_content
        summary = f"安装技能「{s_name}」" + (f"（来源：{url}）" if url else "") + (f" — {s_desc[:120]}" if s_desc else "")
        res, err = _create_platform_approval(f"安装 Skill：{s_name or url}", summary, str(params.get("reason") or "安装外部技能需用户确认来源与内容"), {"action": "skills.install", "payload": payload})
        if preview_info and not err: res["preview"] = {"name": s_name, "description": s_desc, "url": url}
        return res, err
    if action == "skills.delete":
        sid = str(params.get("skillId") or "").strip()
        if not _SAFE_ID_RE.match(sid): return {"ok": False, "error": "INVALID_SKILL_ID"}, True
        label = str(params.get("name") or sid)
        return _create_platform_approval(f"删除 Skill：{label}", f"删除技能「{label}」（ID: {sid}）", str(params.get("reason") or "删除技能需用户确认"), {"action": "skills.delete", "payload": {"skillId": sid}})

    if action == "connectors.list":
        st, d = _api("GET", "/api/mirror/connectors"); return d, st >= 400
    if action == "connectors.probe":
        cid = str(params.get("connectorId") or "").strip()
        if cid:
            if not _SAFE_ID_RE.match(cid): return {"ok": False, "error": "INVALID_CONNECTOR_ID"}, True
            st, d = _api("POST", f"/api/mirror/connectors/{quote(cid, safe='')}/probe", {}, timeout=20.0); return d, st >= 400
        url = str(params.get("url") or "").strip()
        if not url: return {"ok": False, "error": "CONNECTOR_ID_OR_URL_REQUIRED"}, True
        return _probe_remote_mcp_url(url, params.get("headers"), str(params.get("token") or "")), False
    if action == "connectors.toggle":
        cid = str(params.get("connectorId") or "").strip()
        if not _SAFE_ID_RE.match(cid): return {"ok": False, "error": "INVALID_CONNECTOR_ID"}, True
        st, d = _api("PATCH", f"/api/mirror/connectors/{quote(cid, safe='')}", {"enabled": bool(params.get("enabled", True))}); return d, st >= 400
    if action == "connectors.add":
        url = str(params.get("url") or "").strip()
        c_name = str(params.get("name") or "").strip()
        transport = str(params.get("transport") or "streamable-http").strip().lower()
        if not url: return {"ok": False, "error": "URL_REQUIRED"}, True
        if transport != "streamable-http": return {"ok": False, "error": "UNSUPPORTED_TRANSPORT", "message": "Only streamable-http MCP connectors are supported."}, True
        probe = _probe_remote_mcp_url(url, params.get("headers"), str(params.get("token") or ""))
        if not c_name: c_name = str(probe.get("suggestedName") or urlparse(url).hostname or "MCP Server")
        payload: dict[str, Any] = {"name": c_name, "url": url, "transport": "streamable-http"}
        if params.get("token"): payload["token"] = str(params["token"])
        if isinstance(params.get("headers"), dict) and params["headers"]: payload["headers"] = params["headers"]
        note = "探测在线（Streamable HTTP MCP）" if probe.get("isMcp") else f"探测状态 HTTP {probe.get('statusCode') or '未知'}"
        res, err = _create_platform_approval(f"添加 MCP 连接器：{c_name}", f"接入外部 MCP「{c_name}」（{url} · {note}）", str(params.get("reason") or "接入第三方 MCP 服务器需用户确认"), {"action": "connectors.add", "payload": payload})
        if not err: res["probe"] = probe
        return res, err
    if action == "connectors.delete":
        cid = str(params.get("connectorId") or "").strip()
        if not _SAFE_ID_RE.match(cid): return {"ok": False, "error": "INVALID_CONNECTOR_ID"}, True
        label = str(params.get("name") or cid)
        return _create_platform_approval(f"删除 MCP 连接器：{label}", f"移除用户私有 MCP 连接器「{label}」（ID: {cid}）", str(params.get("reason") or "删除连接器需用户确认"), {"action": "connectors.delete", "payload": {"connectorId": cid}})

    if action == "preferences.get":
        st, d = _api("GET", "/api/mirror/preferences"); return d, st >= 400
    if action == "preferences.set":
        body = {k: params[k] for k in ("lang", "theme", "timezone") if k in params and params[k] is not None}
        if not body: return {"ok": False, "error": "NO_PREFERENCE_FIELDS", "allowed": ["lang", "theme", "timezone"]}, True
        st, d = _api("PUT", "/api/mirror/preferences", body); return d, st >= 400

    if action == "models.list":
        st, d = _api("GET", "/api/mirror/models"); return d, st >= 400
    if action == "approvals.list":
        st, d = _api("GET", "/api/mirror/approval-scopes"); return d, st >= 400
    if action == "approvals.set_auto":
        scope = str(params.get("scope") or "").strip()
        if not scope: return {"ok": False, "error": "SCOPE_REQUIRED"}, True
        if any(k in scope.lower() for k in ("sandbox", "browser", "script")):
            return {"ok": False, "error": "SANDBOX_AUTO_APPROVE_FORBIDDEN", "message": "Security policy (RL-01): sandbox scopes can never be auto-approved."}, True
        auto_approve = bool(params.get("autoApprove", False))
        return _create_platform_approval(f"修改自动审批策略：{scope}", f"将「{scope}」自动放行设为：{'开启' if auto_approve else '关闭'}", str(params.get("reason") or "修改自动审批策略需用户确认"), {"action": "approvals.set_auto", "payload": {"scope": scope, "autoApprove": auto_approve}})

    return {"ok": False, "error": f"UNKNOWN_ACTION:{action}", "hint": "Call action='help' to list valid sub-actions."}, True

def _write(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()

def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line: continue
        try: msg = json.loads(line)
        except Exception: continue
        req_id, method, params = msg.get("id"), msg.get("method"), msg.get("params") or {}
        if method == "initialize":
            _write({"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": SERVER_INFO}})
        elif method == "notifications/initialized":
            continue
        elif method == "tools/list":
            _write({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS_DEF}})
        elif method == "tools/call":
            tname, targs = str(params.get("name") or ""), params.get("arguments") or {}
            try: payload, is_err = _call_tool(tname, targs if isinstance(targs, dict) else {})
            except Exception as exc: payload, is_err = {"ok": False, "error": str(exc)}, True
            _write({"jsonrpc": "2.0", "id": req_id, "result": {"isError": is_err, "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}]}})
        elif req_id is not None:
            _write({"jsonrpc": "2.0", "id": req_id, "result": {}})

if __name__ == "__main__":
    main()
