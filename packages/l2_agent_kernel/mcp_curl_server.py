#!/usr/bin/env python3
"""L2 Built-in System MCP: Public Web Fetch & Search (`sys__curl`) in a Resident Shared Empty Sandbox.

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

Concurrency:
  - Uses a bounded ThreadPoolExecutor for `tools/call` so a slow remote host never
    causes head-of-line blocking for other concurrent callers or instant SSRF checks.
"""

from __future__ import annotations

import base64
import concurrent.futures
import ipaddress
import json
import os
import re
import sys
import threading
from html import unescape
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote_plus, urljoin, urlparse

import httpx

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from packages.l2_agent_kernel.mcp_projector import resolve_safe_mcp_target, validate_user_mcp_url

SERVER_INFO = {"name": "l2-sys-curl-sandbox", "version": "1.2.0"}
MAX_REDIRECTS = 5
MAX_RESPONSE_BYTES = 512 * 1024  # 512 KB hard cap
SCRIPT_STYLE_RE = re.compile(r"<(script|style|noscript)[^>]*>.*?</\1>", re.IGNORECASE | re.DOTALL)
TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"\s{3,}")
_HOST_FAIL_STREAK: dict[str, int] = {}
_STREAK_LOCK = threading.Lock()
_STDOUT_LOCK = threading.Lock()
_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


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


def _decode_bing_redirect(href: str) -> str:
    """Unwrap Bing /ck/a?...&u=a1<base64> redirect URLs to clean destination URLs."""
    raw = unescape(href or "").strip()
    if "bing.com/ck/a" not in raw:
        return raw
    try:
        qs = parse_qs(urlparse(raw).query)
        u_vals = qs.get("u") or []
        if u_vals:
            val = u_vals[0]
            if val.startswith("a1"):
                b64 = val[2:]
                pad = "=" * ((4 - len(b64) % 4) % 4)
                decoded = base64.urlsafe_b64decode(b64 + pad).decode("utf-8", errors="ignore")
                if decoded.startswith(("http://", "https://")):
                    return decoded
    except Exception:
        pass
    return raw


def fetch_public_url(
    url: str,
    *,
    method: str = "GET",
    max_chars: int = 12000,
    timeout_sec: float = 10.0,
) -> dict[str, Any]:
    """Perform SSRF-safe public HTTP(S) GET/HEAD with per-hop redirect validation."""
    m = (method or "GET").strip().upper()
    if m not in ("GET", "HEAD"):
        return {"ok": False, "error": "FORBIDDEN_METHOD", "message": "僅允許 GET 或 HEAD 公開網頁抓取"}

    current_url = (url or "").strip()
    ok, reason, pinned_ips = resolve_safe_mcp_target(current_url)
    if not ok:
        return {
            "ok": False,
            "error": "URL_BLOCKED",
            "message": f"安全策略拦截（SSRF 防护）：禁止访问内网、本机或受限地址（{reason}）。请直接告知用户该地址因安全限制被拦截，勿重试。",
        }

    max_chars = max(500, min(int(max_chars or 12000), 40000))
    host_key = (urlparse(current_url).hostname or "").lower()
    with _STREAK_LOCK:
        if host_key and _HOST_FAIL_STREAK.get(host_key, 0) >= 3:
            return {
                "ok": False,
                "error": "CIRCUIT_OPEN",
                "message": f"目标站点 {host_key} 已连续 3 次返回拒绝或错误，已熔断止损。请改用 browser_session_open 浏览器沙盒或换其他来源，勿继续重试。",
            }

    headers = {
        "User-Agent": _BROWSER_UA,
        "Accept": "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }

    # Prefer the single resident shared public Docker curl sandbox when running
    sandbox_url = (os.environ.get("MIO_CURL_SANDBOX_URL") or "").strip().rstrip("/")
    sandbox_secret = (os.environ.get("MIO_CURL_SANDBOX_SECRET") or "").strip()
    if sandbox_url:
        try:
            with httpx.Client(timeout=httpx.Timeout(timeout_sec + 2.0, connect=3.0)) as sclient:
                sresp = sclient.post(
                    f"{sandbox_url}/fetch",
                    headers={"X-Curl-Sandbox-Secret": sandbox_secret},
                    json={"url": current_url, "method": m, "timeoutMs": int(timeout_sec * 1000), "headers": headers},
                )
                if sresp.status_code == 200:
                    sdata = sresp.json()
                    if sdata.get("error"):
                        return {
                            "ok": False,
                            "error": sdata["error"],
                            "message": f"公共联网沙盒拦截或抓取失败：{sdata.get('message') or sdata['error']}",
                        }
                    ctype = str(sdata.get("contentType") or "")
                    text = str(sdata.get("text") or "")
                    if "html" in ctype.lower():
                        text = strip_html_to_text(text)
                    truncated = bool(sdata.get("truncated")) or len(text) > max_chars
                    excerpt = text[:max_chars]
                    final_url = str(sdata.get("url") or current_url)
                    status_code = int(sdata.get("status") or 200)
                    ok_status = status_code < 400
                    fenced = (
                        f"URL: {final_url}\nHTTP {status_code} ({ctype})\n\n"
                        f"<<<UNTRUSTED_WEB_CONTENT>>>\n{excerpt}\n<<<END_UNTRUSTED_WEB_CONTENT>>>"
                    )
                    if host_key:
                        with _STREAK_LOCK:
                            if ok_status:
                                _HOST_FAIL_STREAK[host_key] = 0
                            elif status_code in (401, 403, 429) or status_code >= 500:
                                _HOST_FAIL_STREAK[host_key] = _HOST_FAIL_STREAK.get(host_key, 0) + 1
                    return {
                        "ok": ok_status,
                        "url": final_url,
                        "status": status_code,
                        "contentType": ctype,
                        "truncated": truncated,
                        "sandboxBackend": "docker-shared",
                        "content": fenced,
                    }
        except Exception:
            pass

    try:
        fake_ip_net = ipaddress.ip_network("198.18.0.0/15")
        with httpx.Client(timeout=httpx.Timeout(timeout_sec, connect=5.0), follow_redirects=False) as client:
            for _ in range(MAX_REDIRECTS + 1):
                req_url = current_url
                req_headers = dict(headers)
                req_ext: dict[str, Any] = {}
                if pinned_ips:
                    pin_ip = pinned_ips[0]
                    try:
                        ip_obj = ipaddress.ip_address(pin_ip)
                        is_fake = ip_obj.version == 4 and ip_obj in fake_ip_net
                    except ValueError:
                        is_fake = True
                    if not is_fake:
                        parsed = urlparse(current_url)
                        domain = parsed.hostname or ""
                        ip_host = f"[{pin_ip}]" if ":" in pin_ip else pin_ip
                        port_part = f":{parsed.port}" if parsed.port else ""
                        path_part = parsed.path or "/"
                        if parsed.query:
                            path_part += f"?{parsed.query}"
                        req_url = f"{parsed.scheme}://{ip_host}{port_part}{path_part}"
                        req_headers["Host"] = parsed.netloc or domain
                        if parsed.scheme == "https" and domain:
                            req_ext["sni_hostname"] = domain
                resp = client.request(m, req_url, headers=req_headers, extensions=req_ext or None)
                if resp.status_code in (301, 302, 303, 307, 308):
                    loc = resp.headers.get("location")
                    if not loc:
                        break
                    next_url = urljoin(current_url, loc)
                    ok_next, reason_next, pinned_ips = resolve_safe_mcp_target(next_url)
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
                ok_status = resp.status_code < 400
                if host_key:
                    with _STREAK_LOCK:
                        if ok_status:
                            _HOST_FAIL_STREAK[host_key] = 0
                        elif resp.status_code in (401, 403, 429) or resp.status_code >= 500:
                            _HOST_FAIL_STREAK[host_key] = _HOST_FAIL_STREAK.get(host_key, 0) + 1
                if not ok_status and resp.status_code in (403, 429):
                    fenced = (
                        f"HTTP {resp.status_code} 访问受限 ({current_url})。如该站需要 JS 渲染或防爬验证，请改用 browser_session_open，勿重复 curl_fetch。\n\n"
                        + fenced
                    )
                return {
                    "ok": ok_status,
                    "url": current_url,
                    "status": resp.status_code,
                    "contentType": ctype,
                    "truncated": truncated,
                    "content": fenced,
                }
    except httpx.TimeoutException:
        if host_key:
            with _STREAK_LOCK:
                _HOST_FAIL_STREAK[host_key] = _HOST_FAIL_STREAK.get(host_key, 0) + 1
        return {
            "ok": False,
            "error": "FETCH_TIMEOUT",
            "message": f"抓取 {current_url} 连接超时（>{timeout_sec}s）。请改用 web_search_public 搜索该站信息，或调用 browser_session_open 在云端浏览器中打开，勿重复重试同一 URL。",
        }
    except Exception as exc:
        if host_key:
            with _STREAK_LOCK:
                _HOST_FAIL_STREAK[host_key] = _HOST_FAIL_STREAK.get(host_key, 0) + 1
        return {
            "ok": False,
            "error": "FETCH_ERROR",
            "message": f"抓取 {current_url} 失败（{type(exc).__name__}: {exc}）。请改用 web_search_public 或 browser_session_open。",
        }

    return {"ok": False, "error": "TOO_MANY_REDIRECTS", "message": f"超過最大重新導向次數 ({MAX_REDIRECTS})"}


def _parse_bing_html(html_text: str, limit: int) -> list[dict[str, str]]:
    results: list[dict[str, str]] = []
    blocks = re.findall(r'<li[^>]*class="b_algo"[^>]*>(.*?)</li>', html_text, re.IGNORECASE | re.DOTALL)
    for blk in blocks:
        m_link = re.search(r'<h2[^>]*>.*?<a[^>]*href="([^"]+)"[^>]*>(.*?)</a>', blk, re.IGNORECASE | re.DOTALL)
        if not m_link:
            continue
        href = _decode_bing_redirect(m_link.group(1))
        title = TAG_RE.sub("", unescape(m_link.group(2))).strip()
        m_snip = re.search(r'<p[^>]*>(.*?)</p>', blk, re.IGNORECASE | re.DOTALL)
        snip = TAG_RE.sub("", unescape(m_snip.group(1))).strip() if m_snip else ""
        if title and href.startswith(("http://", "https://")):
            results.append({"title": title, "url": href, "snippet": snip})
            if len(results) >= limit:
                break
    return results


def web_search_public(query: str, max_results: int = 6) -> dict[str, Any]:
    """Zero-key fast public web search via Bing (CN/Global) with DuckDuckGo fast fallback."""
    q = (query or "").strip()
    if not q:
        return {"ok": False, "error": "EMPTY_QUERY", "message": "搜索关键词不能为空"}
    limit = max(1, min(int(max_results or 6), 10))
    headers = {
        "User-Agent": _BROWSER_UA,
        "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    results: list[dict[str, str]] = []
    source = ""

    # 1. Primary: Bing CN / Global (fast & reachable in <0.7s)
    for base_url, label in (
        (f"https://cn.bing.com/search?q={quote_plus(q)}&setlang=zh-Hans", "bing-cn"),
        (f"https://www.bing.com/search?q={quote_plus(q)}", "bing-www"),
    ):
        try:
            with httpx.Client(timeout=httpx.Timeout(6.0, connect=3.5), follow_redirects=True) as client:
                r = client.get(base_url, headers=headers)
                if r.status_code == 200 and r.text:
                    parsed = _parse_bing_html(r.text, limit)
                    if parsed:
                        results = parsed
                        source = label
                        break
        except Exception:
            continue

    # 2. Fast fallback: DuckDuckGo HTML (short 4s timeout so it never hangs)
    if not results:
        try:
            with httpx.Client(timeout=httpx.Timeout(4.0, connect=2.5), follow_redirects=True) as client:
                r = client.get(f"https://html.duckduckgo.com/html/?q={quote_plus(q)}", headers=headers)
                if r.status_code == 200 and r.text:
                    link_re = re.compile(
                        r'<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)</a>',
                        re.IGNORECASE | re.DOTALL,
                    )
                    snip_re = re.compile(
                        r'<a[^>]*class="result__snippet"[^>]*>(.*?)</a>|<div[^>]*class="result__snippet"[^>]*>(.*?)</div>',
                        re.IGNORECASE | re.DOTALL,
                    )
                    links = link_re.findall(r.text)
                    snips = snip_re.findall(r.text)
                    for idx, (href, raw_title) in enumerate(links[:limit]):
                        title = TAG_RE.sub("", unescape(raw_title)).strip()
                        snip = ""
                        if idx < len(snips):
                            raw_s = snips[idx][0] or snips[idx][1] or ""
                            snip = TAG_RE.sub("", unescape(raw_s)).strip()
                        results.append({"title": title, "url": href, "snippet": snip})
                    if results:
                        source = "ddg"
        except Exception:
            pass

    if not results:
        return {"ok": False, "error": "NO_RESULTS", "message": "公开搜索暂无结果，请改用 browser_session_open 浏览器检索。"}
    lines = [f"Search Query: {q} (source: {source})\n"]
    for idx, item in enumerate(results, 1):
        lines.append(f"{idx}. {item['title']}\n   URL: {item['url']}\n   {item['snippet']}")
    return {"ok": True, "query": q, "source": source, "results": results, "content": "\n".join(lines)}


def web_image_search_public(query: str, max_results: int = 5) -> dict[str, Any]:
    """Zero-key public image search (posters, photos, illustrations) via Bing Images."""
    q = (query or "").strip()
    if not q:
        return {"ok": False, "error": "EMPTY_QUERY", "message": "图片搜索关键词不能为空"}
    limit = max(1, min(int(max_results or 5), 10))
    headers = {
        "User-Agent": _BROWSER_UA,
        "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    images: list[dict[str, str]] = []
    try:
        with httpx.Client(timeout=httpx.Timeout(6.0, connect=3.5), follow_redirects=True) as client:
            r = client.get(f"https://cn.bing.com/images/search?q={quote_plus(q)}", headers=headers)
            if r.status_code == 200 and r.text:
                # Extract metadata JSON embedded in m="{...}" attributes
                seen: set[str] = set()
                for m_raw in re.findall(r'm="(\{[^"]*murl[^"]*\})"', r.text):
                    try:
                        obj = json.loads(unescape(m_raw))
                        murl = str(obj.get("murl") or "").strip()
                        if murl.startswith(("http://", "https://")) and murl not in seen:
                            seen.add(murl)
                            images.append({
                                "title": str(obj.get("t") or "").strip(),
                                "imageUrl": murl,
                                "sourceUrl": str(obj.get("purl") or "").strip(),
                            })
                            if len(images) >= limit:
                                break
                    except Exception:
                        continue
                if not images:
                    for murl in re.findall(r'murl&quot;:&quot;(https?://[^&]+)&quot;', r.text):
                        if murl not in seen:
                            seen.add(murl)
                            images.append({"title": q, "imageUrl": murl, "sourceUrl": ""})
                            if len(images) >= limit:
                                break
    except Exception as exc:
        return {"ok": False, "error": "IMAGE_SEARCH_ERROR", "message": f"图片搜索失败：{exc}"}

    if not images:
        return {"ok": False, "error": "NO_IMAGES", "message": "未找到匹配的图片链接，可尝试更换关键词或使用 browser_session_open。"}

    lines = [f"Image Search Query: {q}\n"]
    for idx, img in enumerate(images, 1):
        lines.append(f"{idx}. {img['title'] or q}\n   Image URL: {img['imageUrl']}\n   Source: {img['sourceUrl']}")
    return {"ok": True, "query": q, "images": images, "content": "\n".join(lines)}


TOOLS_DEF = [
    {
        "name": "curl_fetch",
        "description": (
            "Lightweight, zero-approval public web fetcher running inside an isolated empty sandbox. "
            "Use this FIRST for static web pages, JSON APIs, or docs without launching the heavy browser sandbox. "
            "Only accesses public http(s) URLs; blocks localhost/private IPs/metadata immediately."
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
    },
    {
        "name": "web_search_public",
        "description": (
            "Fast zero-key public web search tool (Bing primary). Keep queries focused (1-2 calls max per turn, then synthesize answer immediately). Always prefer this over account-bound web_search "
            "to find real-time news, weather, exchange rates, movie showtimes, and URLs."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search query string."},
                "maxResults": {"type": "integer", "default": 6, "minimum": 1, "maximum": 10},
            },
            "required": ["query"],
        },
    },
    {
        "name": "web_image_search_public",
        "description": (
            "Fast zero-key public image search tool for finding direct image URLs (movie posters, stills, product photos, diagrams). "
            "Use this whenever the user asks for posters, pictures, or image links."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Image search query string (e.g. 'Avengers Doomsday official poster')."},
                "maxResults": {"type": "integer", "default": 5, "minimum": 1, "maximum": 10},
            },
            "required": ["query"],
        },
    },
]


def _write_resp(resp: dict[str, Any]) -> None:
    line = json.dumps(resp, ensure_ascii=False) + "\n"
    with _STDOUT_LOCK:
        sys.stdout.write(line)
        sys.stdout.flush()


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
        if name == "web_search_public":
            try:
                res = web_search_public(str(args.get("query") or ""), max_results=int(args.get("maxResults") or 6))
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
                    "result": {"isError": True, "content": [{"type": "text", "text": f"Search error: {exc}"}]},
                }
        if name == "web_image_search_public":
            try:
                res = web_image_search_public(str(args.get("query") or ""), max_results=int(args.get("maxResults") or 5))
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
                    "result": {"isError": True, "content": [{"type": "text", "text": f"Image search error: {exc}"}]},
                }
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
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=12)

    def _run_and_reply(req_obj: dict[str, Any]) -> None:
        resp = handle_rpc(req_obj)
        if resp is not None:
            _write_resp(resp)

    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except json.JSONDecodeError:
                continue
            if req.get("method") == "tools/call":
                pool.submit(_run_and_reply, req)
            else:
                _run_and_reply(req)
    finally:
        pool.shutdown(wait=False)


if __name__ == "__main__":
    main()
