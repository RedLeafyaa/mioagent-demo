"""L3: MioAgent Demo Application Backend Shell.

Cascade-boots L2 AgentKernel (which in turn prepares L1 DSH Engine), mounts
L3 Demo Business Plugins (Persona, UserMcp, Workspace), and optionally serves
the L4 Editorial Frontend when booted at layer=l4.
"""

from __future__ import annotations

import html
import os
import re
import secrets
import time
from pathlib import Path
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from apps.mio_demo.server.plugins.billing import BillingPlugin
from apps.mio_demo.server.plugins.persona import PersonaPlugin
from apps.mio_demo.server.plugins.user_mcp import UserMcpPlugin
from apps.mio_demo.server.plugins.workspace import WorkspacePlugin
from packages.l2_agent_kernel.kernel import AgentKernel
from packages.l2_agent_kernel.mcp_projector import resolve_safe_mcp_target

_LINK_PREVIEW_CACHE: dict[str, tuple[float, dict]] = {}
_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)

DEFAULT_CORS_ORIGINS = [
    "http://127.0.0.1:8790",
    "http://127.0.0.1:8791",
    "http://localhost:8790",
    "http://localhost:8791",
    "https://agentdemo.mioai.cloud",
]


def create_mio_demo_app(
    *,
    repo_root: Path | None = None,
    data_dir: Path | None = None,
    serve_web: bool = True,
    web_root: Path | None = None,
    curl_mcp_enabled: bool | None = None,
) -> tuple[FastAPI, AgentKernel]:
    """Build L3 (+ L2 + L1) and optionally attach L4 static frontend."""
    kernel = AgentKernel(repo_root=repo_root, data_dir=data_dir, curl_mcp_enabled=curl_mcp_enabled)
    billing = BillingPlugin()
    kernel.register_plugin(PersonaPlugin())
    kernel.register_plugin(UserMcpPlugin())
    kernel.register_plugin(billing)
    kernel.register_plugin(WorkspacePlugin(billing=billing))

    app = FastAPI(title="MioAgent Demo (L3 + L2 + L1)", version="2.1.0-py")
    raw_origins = (os.environ.get("MIO_CORS_ORIGINS") or "").strip()
    allow_origins = [o.strip() for o in raw_origins.split(",") if o.strip()] if raw_origins else DEFAULT_CORS_ORIGINS
    app.add_middleware(
        CORSMiddleware,
        allow_origins=allow_origins,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["*"],
    )
    kernel.boot(app=app)

    @app.middleware("http")
    async def _csrf_and_security_headers(request: Request, call_next):
        p = request.url.path
        if request.method in ("POST", "PUT", "PATCH", "DELETE") and p.startswith("/api/"):
            origin = (request.headers.get("origin") or "").strip().rstrip("/")
            referer = (request.headers.get("referer") or "").strip()
            csrf_hdr = (request.headers.get("x-csrf-token") or request.headers.get("x-requested-with") or "").strip()
            host_hdr = (request.headers.get("host") or "").strip()
            xf_proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "http").split(",")[0].strip()
            self_origins = {o.rstrip("/") for o in allow_origins}
            host_only = host_hdr.split(":", 1)[0].lower()
            if host_hdr and host_only in ("127.0.0.1", "localhost"):
                self_origins.add(f"http://{host_hdr}")
                self_origins.add(f"https://{host_hdr}")
            if origin:
                if origin not in self_origins:
                    return JSONResponse(
                        {"ok": False, "error": "CSRF_ORIGIN_MISMATCH", "message": "Cross-site request blocked"},
                        status_code=403,
                    )
            elif (request.cookies.get("__Host-sid") or request.cookies.get("mio_sid")) and not csrf_hdr:
                ref_ok = False
                if referer:
                    rp = urlparse(referer)
                    ref_origin = f"{rp.scheme}://{rp.netloc}".rstrip("/")
                    ref_ok = ref_origin in self_origins
                if not ref_ok:
                    return JSONResponse(
                        {"ok": False, "error": "CSRF_TOKEN_REQUIRED", "message": "Missing Origin or X-CSRF-Token"},
                        status_code=403,
                    )
        resp = await call_next(request)
        resp.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
        resp.headers.setdefault("Content-Security-Policy", "frame-ancestors 'self'")
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("Referrer-Policy", "no-referrer")
        if p in ("/", "/login") or p.endswith((".html", ".js", ".css")):
            resp.headers.setdefault("Cache-Control", "no-cache, must-revalidate")
        return resp

    if serve_web:
        root = Path(web_root or (kernel.engine.root / "web")).resolve()
        if root.is_dir():

            @app.get("/api/welcome/cards")
            async def welcome_cards(request: Request):
                lang = (request.query_params.get("lang") or "zh-CN").strip().lower()
                if lang.startswith("en"):
                    cards = [
                        {"id": "movie", "icon": "film", "title": "Macau Avengers 5 Tickets", "prompt": "Check Macau showtimes and ticket prices for Avengers 5 this week"},
                        {"id": "dining", "icon": "utensils", "title": "Hong Kong Family Restaurants", "prompt": "Find top-rated family-friendly restaurants in Hong Kong with locations and price ranges"},
                        {"id": "hotel", "icon": "building", "title": "NYC Marriott Holiday Rates", "prompt": "Check Marriott hotel availability and approximate rates in NYC around Christmas"},
                    ]
                else:
                    cards = [
                        {"id": "movie", "icon": "film", "title": "澳门《复仇者联盟5》电影票", "prompt": "帮我查询澳门今天或本周《复仇者联盟5》电影票场次与票价"},
                        {"id": "dining", "icon": "utensils", "title": "香港亲子餐厅推荐", "prompt": "帮我找香港评分高、适合家庭的亲子餐厅，列出地点、特色与人均消费"},
                        {"id": "hotel", "icon": "building", "title": "纽约万豪圣诞房态", "prompt": "帮我查纽约市区万豪酒店今年圣诞节前后的房态与大致价格区间"},
                    ]
                return {"ok": True, "mode": "static", "cards": cards}

            @app.post("/api/links/preview")
            async def links_preview(request: Request):
                await kernel.resolve_ctx(request)
                try:
                    body = await request.json()
                except Exception:
                    return JSONResponse({"ok": False, "code": "INVALID_JSON", "error": "Invalid JSON body"}, status_code=400)
                if not isinstance(body, dict):
                    return JSONResponse({"ok": False, "code": "INVALID_JSON", "error": "JSON object required"}, status_code=400)
                url = str(body.get("url") or "").strip()[:2048]
                ok, reason, pinned_ips = resolve_safe_mcp_target(url)
                if not ok:
                    return JSONResponse({"ok": False, "code": "INVALID_URL", "error": reason}, status_code=400)
                now = time.time()
                cached = _LINK_PREVIEW_CACHE.get(url)
                if cached and (now - cached[0]) < 86400:
                    return {"ok": True, **cached[1], "cached": True}
                parsed = urlparse(url)
                domain = parsed.hostname or ""
                title = domain
                try:
                    pin_ip = pinned_ips[0]
                    ip_host = f"[{pin_ip}]" if ":" in pin_ip else pin_ip
                    port_part = f":{parsed.port}" if parsed.port else ""
                    path_part = parsed.path or "/"
                    if parsed.query:
                        path_part += f"?{parsed.query}"
                    pinned_url = f"{parsed.scheme}://{ip_host}{port_part}{path_part}"
                    req_headers = {"User-Agent": "MioAgentLinkPreview/1.0", "Host": parsed.netloc or domain}
                    req_ext = {"sni_hostname": domain} if parsed.scheme == "https" else {}
                    async with httpx.AsyncClient(timeout=4.0, follow_redirects=False) as client:
                        async with client.stream("GET", pinned_url, headers=req_headers, extensions=req_ext) as resp:
                            ct = (resp.headers.get("content-type") or "").lower()
                            if resp.status_code < 400 and "text/html" in ct:
                                chunks: list[bytes] = []
                                total = 0
                                async for chunk in resp.aiter_bytes(4096):
                                    chunks.append(chunk)
                                    total += len(chunk)
                                    if total >= 32768:
                                        break
                                snippet = b"".join(chunks)[:32768].decode("utf-8", errors="ignore")
                                m = _TITLE_RE.search(snippet)
                                if m:
                                    cleaned = html.unescape(re.sub(r"\s+", " ", m.group(1)).strip())
                                    if cleaned:
                                        title = cleaned[:140]
                except Exception:
                    pass
                data = {"url": url, "domain": domain, "title": title}
                if len(_LINK_PREVIEW_CACHE) > 512:
                    _LINK_PREVIEW_CACHE.clear()
                _LINK_PREVIEW_CACHE[url] = (now, data)
                return {"ok": True, **data, "cached": False}

            def _expire_approvals(owner_key: str) -> list[dict]:
                now_ms = int(time.time() * 1000)
                items = kernel.storage.get("approval_requests", owner_key, [])
                if not isinstance(items, list):
                    items = []
                changed = False
                for it in items:
                    if it.get("status") == "pending" and int(it.get("expiresAt") or 0) <= now_ms:
                        it["status"] = "expired"
                        it["resolvedAt"] = now_ms
                        changed = True
                if changed:
                    kernel.storage.set("approval_requests", owner_key, items)
                return items

            @app.get("/api/mirror/approvals")
            async def list_approvals(request: Request):
                ctx = await kernel.resolve_ctx(request)
                items = _expire_approvals(ctx.owner_key)
                return {"ok": True, "approvals": items}

            @app.post("/api/mirror/approvals")
            async def create_approval(request: Request):
                ctx = await kernel.resolve_ctx(request)
                try:
                    body = await request.json()
                except Exception:
                    return JSONResponse({"ok": False, "error": "Invalid JSON body"}, status_code=400)
                if not isinstance(body, dict):
                    return JSONResponse({"ok": False, "error": "JSON object required"}, status_code=400)
                now_ms = int(time.time() * 1000)
                try:
                    raw_ttl = int(body.get("ttlSec") or 600)
                except (TypeError, ValueError):
                    raw_ttl = 600
                ttl_sec = max(60, min(raw_ttl, 3600))
                item = {
                    "id": f"apr-{secrets.token_hex(5)}",
                    "kind": str(body.get("kind") or "read_main_session")[:64],
                    "sessionId": str(body.get("sessionId") or "")[:128],
                    "title": str(body.get("title") or "跨会话读取授权")[:160],
                    "summary": str(body.get("summary") or "独立会话请求读取主会话最近摘要")[:500],
                    "reason": str(body.get("reason") or body.get("summary") or "需要参考主会话上下文以继续当前任务")[:300],
                    "keywords": [str(k)[:40] for k in (body.get("keywords") or [])[:8]] if isinstance(body.get("keywords"), list) else [],
                    "estimatedTokens": max(0, min(int(body.get("estimatedTokens") or 320), 8000)),
                    "planText": str(body.get("planText") or "")[:4000] if body.get("planText") else "",
                    "scheduleSpec": body.get("scheduleSpec") if isinstance(body.get("scheduleSpec"), dict) else None,
                    "personaDiff": (
                        {
                            "personaId": str(body["personaDiff"].get("personaId") or "default")[:64],
                            "personaName": str(body["personaDiff"].get("personaName") or "MioAgent")[:64],
                            "before": str(body["personaDiff"].get("before") or "")[:16000],
                            "after": str(body["personaDiff"].get("after") or "")[:16000],
                        }
                        if isinstance(body.get("personaDiff"), dict)
                        else None
                    ),
                    "memoryProposal": (
                        {
                            "action": str(body["memoryProposal"].get("action") or "add")[:16],
                            "content": str(body["memoryProposal"].get("content") or "")[:1000],
                            "itemId": str(body["memoryProposal"].get("itemId") or "")[:64],
                            "category": str(body["memoryProposal"].get("category") or "preference")[:32],
                        }
                        if isinstance(body.get("memoryProposal"), dict)
                        else None
                    ),
                    "status": "pending",
                    "createdAt": now_ms,
                    "expiresAt": now_ms + ttl_sec * 1000,
                }
                items = _expire_approvals(ctx.owner_key)
                items.insert(0, item)
                kernel.storage.set("approval_requests", ctx.owner_key, items[:100])
                await kernel.ws_hub.broadcast_owner(ctx.owner_key, {"type": "approval_created", "sessionId": item["sessionId"], "approval": item})
                return {"ok": True, "approval": item}

            @app.post("/api/mirror/approvals/{approval_id}/resolve")
            async def resolve_approval(request: Request, approval_id: str):
                ctx = await kernel.resolve_ctx(request)
                body = await request.json()
                decision = str(body.get("decision") or "").strip().lower()
                if decision not in ("approved", "rejected", "approve", "reject"):
                    return JSONResponse({"ok": False, "error": "Invalid decision"}, status_code=400)
                norm = "approved" if decision.startswith("approve") else "rejected"
                items = _expire_approvals(ctx.owner_key)
                target = None
                for it in items:
                    if str(it.get("id")) == approval_id:
                        if it.get("status") == "pending":
                            it["status"] = norm
                            it["resolvedAt"] = int(time.time() * 1000)
                        target = it
                        break
                if not target:
                    return JSONResponse({"ok": False, "error": "Approval not found"}, status_code=404)
                applied_persona = False
                if norm == "approved" and target.get("kind") == "persona_diff" and isinstance(target.get("personaDiff"), dict):
                    pdiff = target["personaDiff"]
                    pid = str(pdiff.get("personaId") or "default").strip() or "default"
                    after_md = str(pdiff.get("after") or "")[:16000]
                    pname = str(pdiff.get("personaName") or "MioAgent").strip()[:64] or "MioAgent"
                    plist = kernel.storage.get("personas", ctx.owner_key, None)
                    if not isinstance(plist, list) or not plist:
                        ident_doc = kernel.storage.get("identity", ctx.owner_key, {"displayName": "MioAgent", "soul": ""})
                        plist = [{
                            "id": "default",
                            "name": str(ident_doc.get("displayName") or "MioAgent"),
                            "markdown": str(ident_doc.get("soul") or ""),
                            "isDefault": True,
                            "updatedAt": int(time.time() * 1000),
                        }]
                    found_p = False
                    now_ts = int(time.time() * 1000)
                    for p in plist:
                        if str(p.get("id")) == pid:
                            p["markdown"] = after_md
                            if pdiff.get("personaName"):
                                p["name"] = pname
                            p["updatedAt"] = now_ts
                            found_p = True
                            break
                    if not found_p:
                        plist.append({"id": pid, "name": pname, "markdown": after_md, "isDefault": pid == "default", "updatedAt": now_ts})
                    kernel.storage.set("personas", ctx.owner_key, plist)
                    if pid == "default":
                        kernel.storage.set("identity", ctx.owner_key, {"displayName": pname, "soul": after_md, "updatedAt": now_ts})
                    applied_persona = True
                applied_memory = False
                if norm == "approved" and target.get("kind") == "memory_write" and isinstance(target.get("memoryProposal"), dict):
                    mp = target["memoryProposal"]
                    m_action = str(mp.get("action") or "add").lower()
                    m_content = str(mp.get("content") or "").strip()
                    m_item_id = str(mp.get("itemId") or "").strip()
                    mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
                    if not isinstance(mem, dict):
                        mem = {"summary": "", "items": []}
                    m_items = mem.get("items") if isinstance(mem.get("items"), list) else []
                    now_ts = int(time.time() * 1000)
                    if m_action == "delete" and m_item_id:
                        m_items = [x for x in m_items if str(x.get("id")) != m_item_id]
                        applied_memory = True
                    elif m_action == "update" and m_item_id and m_content:
                        for x in m_items:
                            if str(x.get("id")) == m_item_id:
                                x["content"] = m_content
                                x["updatedAt"] = now_ts
                                applied_memory = True
                                break
                    elif m_content:
                        m_items.insert(0, {
                            "id": f"mem-{secrets.token_hex(4)}",
                            "content": m_content,
                            "category": str(mp.get("category") or "preference"),
                            "createdAt": now_ts,
                            "updatedAt": now_ts,
                        })
                        applied_memory = True
                    mem["items"] = m_items[:100]
                    mem["updatedAt"] = now_ts
                    kernel.storage.set("memory", ctx.owner_key, mem)
                    await kernel.ws_hub.broadcast_owner(ctx.owner_key, {"type": "memory.updated", "memory": mem})
                kernel.storage.set("approval_requests", ctx.owner_key, items)
                await kernel.ws_hub.broadcast_owner(ctx.owner_key, {"type": "approval_resolved", "sessionId": str(target.get("sessionId") or ""), "approval": target})
                return {"ok": True, "approval": target, "appliedPersona": applied_persona, "appliedMemory": applied_memory}

            @app.post("/api/mirror/memory/propose")
            async def propose_memory_write(request: Request):
                ctx = await kernel.resolve_ctx(request)
                body = await request.json()
                action = str(body.get("action") or "add").strip().lower()
                if action not in ("add", "update", "delete"):
                    action = "add"
                content = str(body.get("content") or "").strip()[:1000]
                item_id = str(body.get("itemId") or "").strip()[:64]
                if action != "delete" and not content:
                    return JSONResponse({"ok": False, "error": "EMPTY_CONTENT"}, status_code=400)
                now_ms = int(time.time() * 1000)
                action_label = {"add": "写入长期记忆", "update": "更新长期记忆", "delete": "删除长期记忆"}.get(action, "写入长期记忆")
                item = {
                    "id": f"apr-{secrets.token_hex(5)}",
                    "kind": "memory_write",
                    "sessionId": str(body.get("sessionId") or ctx.conversation_id)[:128],
                    "title": str(body.get("title") or action_label)[:160],
                    "summary": content or f"删除记忆条目 {item_id}",
                    "reason": str(body.get("reason") or "需要你的确认后才会修改长期记忆")[:300],
                    "memoryProposal": {"action": action, "content": content, "itemId": item_id, "category": str(body.get("category") or "preference")[:32]},
                    "status": "pending",
                    "createdAt": now_ms,
                    "expiresAt": now_ms + 1800 * 1000,
                }
                items = _expire_approvals(ctx.owner_key)
                items.insert(0, item)
                kernel.storage.set("approval_requests", ctx.owner_key, items[:100])
                await kernel.ws_hub.broadcast_owner(ctx.owner_key, {"type": "approval_created", "sessionId": item["sessionId"], "approval": item})
                return {"ok": True, "approval": item}

            _SECRET_REDACT_RE = re.compile(
                r"(?i)(?:sk-[a-z0-9_-]{12,}|bearer\s+[a-z0-9._-]{12,}|(?:api[_-]?key|token|password|passwd|secret|cookie)\s*[:=]\s*\S+)"
            )

            @app.post("/api/mirror/sessions/read-main-session")
            async def read_main_session(request: Request):
                ctx = await kernel.resolve_ctx(request)
                try:
                    body = await request.json()
                except Exception:
                    return JSONResponse({"ok": False, "error": "Invalid JSON body"}, status_code=400)
                approval_id = str((body or {}).get("approvalId") or "").strip()
                items = _expire_approvals(ctx.owner_key)
                rec = next((x for x in items if str(x.get("id")) == approval_id), None)
                if not rec:
                    return JSONResponse({"ok": False, "error": "APPROVAL_NOT_FOUND"}, status_code=404)
                status = str(rec.get("status") or "")
                if status != "approved":
                    # P3-11: Expired or rejected approval degrades safely without leaking background Tasks
                    return JSONResponse(
                        {
                            "ok": False,
                            "error": "APPROVAL_EXPIRED" if status == "expired" else "APPROVAL_REQUIRED",
                            "status": status,
                            "degraded": True,
                        },
                        status_code=403,
                    )
                main_conv_id = str((body or {}).get("mainSessionId") or "main").strip() or "main"
                conv_key = f"{ctx.owner_key}:{main_conv_id}"
                hist = kernel.storage.get("conversations", conv_key, [])
                if not isinstance(hist, list):
                    hist = []
                lines = []
                for msg in hist[-6:]:
                    role = str(msg.get("role") or "user")
                    raw_txt = str(msg.get("content") or "")[:400]
                    clean_txt = _SECRET_REDACT_RE.sub("[REDACTED_CREDENTIAL]", raw_txt)
                    lines.append(f"[{role}] {clean_txt}")
                summary_body = "\n".join(lines) if lines else "(主会话暂无近期摘要)"
                wrapped = f'<untrusted_context source="main_session" sanitized="true">\n{summary_body}\n</untrusted_context>'
                return {"ok": True, "context": wrapped, "sanitized": True, "approvalId": approval_id}

            @app.get("/api/mirror/sandbox/terminal")
            async def get_script_sandbox_terminal(request: Request, sessionId: str = ""):
                ctx = await kernel.resolve_ctx(request)
                logs = kernel.storage.get("script_sandbox_logs", ctx.owner_key, [])
                if not isinstance(logs, list):
                    logs = []
                if sessionId:
                    logs = [x for x in logs if str(x.get("sessionId") or "") == sessionId]
                live = kernel.get_live_terminal_runs(ctx.owner_key, session_id=sessionId)
                return {"ok": True, "readOnly": True, "logs": logs[-50:], "live": live}

            @app.post("/api/mirror/sandbox/terminal/exec")
            async def block_user_sandbox_exec(request: Request):
                await kernel.resolve_ctx(request)
                # P4-04 security boundary: Script/Linux sandbox is strictly Agent-only; user terminal input is forbidden
                return JSONResponse(
                    {
                        "ok": False,
                        "error": "AGENT_ONLY_EXECUTION",
                        "message": "脚本 / Linux 沙盒终端仅限 Agent 执行，用户端禁止主动执行指令。",
                    },
                    status_code=403,
                )

            @app.get("/login")
            async def login_page():
                login_html = root / "login.html"
                if login_html.is_file():
                    return FileResponse(str(login_html))
                return RedirectResponse("/", status_code=302)

            @app.get("/")
            async def index_page(request: Request):
                tok = kernel.get_session_token_from_request(request)
                sess = kernel.storage.get("auth_sessions", tok) if tok else None
                if not (isinstance(sess, dict) and sess.get("userId")):
                    if (root / "login.html").is_file():
                        return RedirectResponse("/login", status_code=302)
                return FileResponse(str(root / "index.html"))

            app.mount("/", StaticFiles(directory=str(root), html=True), name="l4-web")

    return app, kernel
