"""L2: True Token-by-Token & Step-by-Step Real-Time Streaming Runner.

Guarantees:
  - NEVER buffers until task completion (`communicate()` is forbidden).
  - Emits `thinking.delta` and `chat.delta` token-by-token as they arrive
    with monotonic `deltaSeq` and a 35ms coalescer for smooth UI rendering.
  - Flushes pending deltas BEFORE any `task.step`, `chat.message`, or `agent.phase`
    so ordering is strictly deterministic.
  - Supports cancellation via `asyncio.Event` (terminates subprocess immediately).
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

from packages.l1_dsh_engine.daemon import DshDaemonClient
from packages.l1_dsh_engine.engine import DshEngine
from packages.l2_agent_kernel.mcp_projector import McpProjector, McpServerSpec
from packages.l2_agent_kernel.models import ModelRegistry, stream_openai_compatible_chat
from packages.l2_agent_kernel.plugins import TenantContext

BROWSER_MCP_INTENT_RE = re.compile(
    r"(browser_session_open|browser_navigate|browser_extract_page|浏览器沙箱|瀏覽器沙箱|云端浏览器|雲端瀏覽器|可视化.*浏览器|視覺化.*瀏覽器|打开浏览器|打開瀏覽器|用浏览器|用瀏覽器|实时浏览器|即時瀏覽器|live\s+browser|visual\s+browser|cloud\s+browser)",
    re.IGNORECASE,
)

SCRIPT_MCP_INTENT_RE = re.compile(
    r"(sandbox_exec|脚本沙盒|腳本沙盒|终端沙盒|終端沙盒|运行.*脚本|運行.*腳本|执行.*脚本|執行.*腳本|跑一下.*代码|跑一下.*代碼|bash|shell|node\s+脚本|沙盒.*执行|沙盒.*執行)",
    re.IGNORECASE,
)

TENANT_WORKSPACE_INTENT_RE = re.compile(
    r"(file_list|file_read|file_search|file_write_temp|file_download_image|file_save_to_vault|file_mkdir|file_delete|vault|temp\s*space|library|my\s+files?|folder|upload|download|save\s+to|doc_list|doc_read|doc_create|doc_edit|doc_delete|memory_list|memory_read|memory_search|memory_propose|remember|preference|schedule_create|schedule_list|schedule_delete|cron|photo|picture|image|poster|文件|檔案|资料库|資料庫|文件库|文件庫|临时空间|臨時空間|长期库|長期庫|我的库|我的庫|库里|庫裡|库中|庫中|文档|文檔|笔记|筆記|附件|上传|上傳|下载|下載|保存|转存|轉存|归档|歸檔|文件夹|文件夾|目录|目錄|读取|讀取|记忆|記憶|记住|記住|偏好|定时|定時|排程|提醒|图片|圖片|照片|海报|海報|插图|插圖|发图|找图|搜图|截图|截圖)",
    re.IGNORECASE,
)



def generate_followup_suggestions(prompt: str, final_text: str, lang: str = "zh-CN") -> list[str]:
    """Generate 2-3 lightweight contextual follow-up chips for the reply footer."""
    if not (final_text or "").strip():
        return []
    en = str(lang or "").lower().startswith("en")
    p_low = (prompt or "").lower()
    if any(k in p_low for k in ("代码", "code", "bug", "脚本", "函数", "报错", "error")):
        return (
            ["Explain the key trade-offs", "Write unit tests for this", "Optimize for edge cases"]
            if en else
            ["展开解释核心实现原理", "补充对应的测试用例", "检查边界条件与潜在风险"]
        )
    if any(k in p_low for k in ("对比", "比较", "方案", "计划", "plan", "compare", "选型")):
        return (
            ["Turn this into an action checklist", "Compare cost vs. effort", "Highlight the top 3 risks"]
            if en else
            ["整理成可执行的分步清单", "对比各方案的成本与风险", "给出一版最稳妥的落地建议"]
        )
    if any(k in p_low for k in ("文档", "总结", "报告", "整理", "markdown", "doc", "summary")):
        return (
            ["Save this as a workspace doc", "Condense into 3 bullet points", "Draft a follow-up email"]
            if en else
            ["把这份内容存为工作区文档", "再提炼成 3 条核心要点", "基于此起草一封汇报摘要"]
        )
    return (
        ["Go deeper on the key points", "Give me concrete next steps", "Summarize in a quick table"]
        if en else
        ["针对重点部分再展开细讲", "给我具体的下一步行动建议", "整理成一份简洁对照表"]
    )


EventCallback = Callable[[dict[str, Any]], Awaitable[None]]


class DeltaCoalescer:
    """Coalesces high-frequency token chunks (<=35ms / <=1KB) without buffering to task end."""

    def __init__(self, emit: EventCallback, task_id: str, message_id: str):
        self._emit = emit
        self._task_id = task_id
        self._message_id = message_id
        self._text_buf: list[str] = []
        self._think_buf: list[str] = []
        self._last_flush = time.monotonic()
        self._seq = 0

    async def push_text(self, chunk: str) -> None:
        if not chunk:
            return
        self._text_buf.append(chunk)
        if len("".join(self._text_buf)) >= 120 or (time.monotonic() - self._last_flush) >= 0.035:
            await self.flush()

    async def push_thinking(self, chunk: str) -> None:
        if not chunk:
            return
        self._think_buf.append(chunk)
        if len("".join(self._think_buf)) >= 120 or (time.monotonic() - self._last_flush) >= 0.035:
            await self.flush()

    async def flush(self) -> None:
        if self._think_buf:
            self._seq += 1
            delta = "".join(self._think_buf)
            self._think_buf.clear()
            await self._emit(
                {
                    "type": "thinking.delta",
                    "taskId": self._task_id,
                    "thoughtId": f"{self._task_id}:think",
                    "messageId": self._message_id,
                    "delta": delta,
                    "stream": "delta",
                    "deltaSeq": self._seq,
                    "ts": int(time.time() * 1000),
                }
            )
        if self._text_buf:
            self._seq += 1
            delta = "".join(self._text_buf)
            self._text_buf.clear()
            await self._emit(
                {
                    "type": "chat.delta",
                    "role": "agent",
                    "taskId": self._task_id,
                    "messageId": self._message_id,
                    "delta": delta,
                    "stream": "delta",
                    "deltaSeq": self._seq,
                    "ts": int(time.time() * 1000),
                }
            )
        self._last_flush = time.monotonic()


async def run_streaming_task(
    *,
    engine: DshEngine,
    projector: McpProjector,
    registry: ModelRegistry,
    ctx: TenantContext,
    task_id: str,
    prompt: str,
    system_parts: list[str],
    history: list[dict[str, Any]] | None = None,
    model_id: str | None,
    thinking_req: dict[str, Any] | None,
    l3_mcps: list[McpServerSpec],
    emit: EventCallback,
    cancel_event: asyncio.Event,
    use_dsh: bool = False,
    proxy_base_url: str | None = None,
    proxy_tok: str | None = None,
    daemon: DshDaemonClient | None = None,
    daemon_proxy_base_url: str | None = None,
    runtime_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Execute a task with guaranteed real-time token & step streaming.

    Two execution modes:
      - Direct SSE Streaming (default for pure chat & fast thinking control):
        streams directly from upstream OpenAI-compatible API via `httpx.stream`
        with full Thinking Capability Matrix (`always_on` / `toggleable` / `effort` / `none`).
      - DSH Headless Subprocess Streaming (`use_dsh=True` when tool/browser execution is needed):
        spawns L1 DSH with `assistant-stream-bridge.js` + ephemeral L2/L3 MCP patch,
        reading NDJSON stdout line-by-line in real time.
    """
    message_id = f"{ctx.conversation_id}:{task_id}:m0"
    coalescer = DeltaCoalescer(emit, task_id, message_id)
    started = time.monotonic()
    accumulated_text: list[str] = []
    accumulated_thinking: list[str] = []
    usage_data: dict[str, Any] = {}

    await emit(
        {
            "type": "agent.phase",
            "taskId": task_id,
            "phase": "running",
            "ts": int(time.time() * 1000),
        }
    )

    if use_dsh and engine.resolve_runtime().exists:
        return await _run_via_dsh(
            engine=engine,
            projector=projector,
            ctx=ctx,
            task_id=task_id,
            message_id=message_id,
            prompt=prompt,
            system_parts=system_parts,
            history=history,
            model_id=model_id,
            l3_mcps=l3_mcps,
            emit=emit,
            coalescer=coalescer,
            cancel_event=cancel_event,
            started=started,
            proxy_base_url=proxy_base_url,
            proxy_tok=proxy_tok,
            daemon=daemon,
            daemon_proxy_base_url=daemon_proxy_base_url,
            runtime_env=runtime_env,
        )

    # Direct Real-Time Token Streaming with Thinking Capability Adaptation
    model_vars = engine.load_model_env()
    base_url = model_vars.get("DEEPSEEK_BASE_URL") or model_vars.get("OPENAI_BASE_URL") or "https://api.deepseek.com/v1"
    api_key = model_vars.get("DEEPSEEK_API_KEY") or model_vars.get("OPENAI_API_KEY") or ""
    spec = registry.get(model_id or model_vars.get("DEFAULT_MODEL"))

    messages: list[dict[str, Any]] = []
    if system_parts:
        messages.append({"role": "system", "content": "\n\n".join(p for p in system_parts if p.strip())})
    for h in (history or []):
        role = h.get("role")
        content = str(h.get("content") or "").strip()
        if role in ("user", "assistant") and content:
            messages.append({"role": role, "content": content})
    messages.append({"role": "user", "content": prompt})

    if not api_key:
        err_text = _humanize_upstream_error("missing_api_key", ctx.lang)
        await emit(
            {
                "type": "chat.message",
                "role": "agent",
                "taskId": task_id,
                "messageId": message_id,
                "text": err_text,
                "isError": True,
                "stream": "snapshot",
                "ts": int(time.time() * 1000),
            }
        )
        await emit({"type": "agent.phase", "taskId": task_id, "phase": "error", "error": err_text, "final": True, "ts": int(time.time() * 1000)})
        return {"ok": False, "error": "MISSING_API_KEY", "durationMs": int((time.monotonic() - started) * 1000)}

    try:
        async for ev in stream_openai_compatible_chat(
            base_url=base_url,
            api_key=api_key,
            model_id=spec.id,
            messages=messages,
            registry=registry,
            thinking_req=thinking_req,
        ):
            if cancel_event.is_set():
                await coalescer.flush()
                await emit({"type": "agent.phase", "taskId": task_id, "phase": "cancelled", "final": True, "ts": int(time.time() * 1000)})
                return {"ok": False, "error": "CANCELLED", "durationMs": int((time.monotonic() - started) * 1000)}

            etype = ev.get("type")
            if etype == "thinking.delta":
                accumulated_thinking.append(ev["delta"])
                await coalescer.push_thinking(ev["delta"])
            elif etype == "chat.delta":
                accumulated_text.append(ev["delta"])
                await coalescer.push_text(ev["delta"])
            elif etype == "usage":
                usage_data = ev.get("usage") or {}
            elif etype == "error":
                await coalescer.flush()
                err_msg = ev.get("message", "Unknown upstream error")
                err_text = _humanize_upstream_error(err_msg, ctx.lang)
                await emit(
                    {
                        "type": "chat.message",
                        "role": "agent",
                        "taskId": task_id,
                        "messageId": message_id,
                        "text": err_text,
                        "isError": True,
                        "stream": "snapshot",
                        "ts": int(time.time() * 1000),
                    }
                )
                await emit({"type": "agent.phase", "taskId": task_id, "phase": "error", "error": err_text, "final": True, "ts": int(time.time() * 1000)})
                return {"ok": False, "error": err_msg, "durationMs": int((time.monotonic() - started) * 1000)}

        await coalescer.flush()
        final_text = "".join(accumulated_text)
        await emit(
            {
                "type": "chat.message",
                "role": "agent",
                "taskId": task_id,
                "messageId": message_id,
                "text": final_text,
                "suggestions": generate_followup_suggestions(prompt, final_text, ctx.lang),
                "stream": "snapshot",
                "usage": usage_data,
                "ts": int(time.time() * 1000),
            }
        )
        await emit({"type": "agent.phase", "taskId": task_id, "phase": "done", "final": True, "ts": int(time.time() * 1000)})
        return {
            "ok": True,
            "finalText": final_text,
            "thinkingText": "".join(accumulated_thinking),
            "usage": usage_data,
            "model": spec.id,
            "durationMs": int((time.monotonic() - started) * 1000),
        }
    except Exception as exc:
        await coalescer.flush()
        err_text = _humanize_upstream_error(str(exc), ctx.lang)
        await emit(
            {
                "type": "chat.message",
                "role": "agent",
                "taskId": task_id,
                "messageId": message_id,
                "text": err_text,
                "isError": True,
                "stream": "snapshot",
                "ts": int(time.time() * 1000),
            }
        )
        await emit({"type": "agent.phase", "taskId": task_id, "phase": "error", "error": err_text, "final": True, "ts": int(time.time() * 1000)})
        return {"ok": False, "error": str(exc), "durationMs": int((time.monotonic() - started) * 1000)}


def _extract_clean_host(raw_url: str) -> str:
    """Extract clean destination hostname, unwrapping r.jina.ai/ prefixes."""
    s = str(raw_url or "").strip()
    if not s:
        return ""
    if "r.jina.ai/" in s:
        s = s.split("r.jina.ai/", 1)[1].strip()
    if not s.startswith(("http://", "https://")):
        if "." in s and " " not in s:
            s = "https://" + s
        else:
            return ""
    try:
        from urllib.parse import urlparse
        host = (urlparse(s).hostname or "").lower()
        return host[4:] if host.startswith("www.") else host
    except Exception:
        return ""


def _step_category(tool_name: str, raw_url: str = "") -> str:
    """Classify a tool step into a semantic UI icon category."""
    raw_name = str(tool_name or "").strip()
    raw_name = re.sub(r"\s*[·•]\s*(?:result|call|start|done|error|ok|end)\b.*$", "", raw_name, flags=re.I).strip()
    m_mcp = re.match(r"^mcp__[^_]+__[^_]+__(.+)$", raw_name) or re.match(r"^mcp__[^_]+__(.+)$", raw_name)
    core = (m_mcp.group(1) if m_mcp else raw_name).lower().replace("-", "_").replace(" ", "_")

    if core in ("web_search", "web_search_public"):
        return "search"
    if core == "curl_fetch":
        host = _extract_clean_host(raw_url)
        if "duckduckgo.com" in host:
            return "search"
        return "web"
    if core.startswith("memory_"):
        return "memory"
    if core.startswith("file_"):
        return "file"
    if core.startswith("doc_"):
        return "doc"
    if core.startswith("browser_"):
        return "browser"
    if core in ("sandbox_exec", "bash_exec") or core.startswith("sandbox_"):
        return "script"
    return "other"


def _extract_ddg_query(raw_url: str) -> str:
    """Extract search query param `q` from a DuckDuckGo HTML/Lite URL if present."""
    s = str(raw_url or "").strip()
    if not s:
        return ""
    if "r.jina.ai/" in s:
        s = s.split("r.jina.ai/", 1)[1].strip()
    try:
        from urllib.parse import parse_qs, urlparse
        qs = parse_qs(urlparse(s).query)
        vals = qs.get("q") or []
        return str(vals[0] or "").strip() if vals else ""
    except Exception:
        return ""


def _extract_script_io(input_obj: Any, raw_res_obj: Any, err_val: Any) -> tuple[str, str, str]:
    """Extract clean (cmd, language, output) from sandbox_exec / bash_exec calls."""
    inp: dict[str, Any] = {}
    if isinstance(input_obj, dict):
        inp = input_obj
    elif isinstance(input_obj, str):
        s_in = input_obj.strip()
        if s_in.startswith("{"):
            try:
                p_in = json.loads(s_in)
                if isinstance(p_in, dict):
                    inp = p_in
            except Exception:
                pass
        if not inp:
            inp = {"code": s_in}

    cmd = str(inp.get("code") or inp.get("command") or inp.get("cmd") or inp.get("script") or "").strip()
    lang = str(inp.get("language") or "bash").strip().lower() or "bash"

    out_str = ""
    parsed_res: dict[str, Any] | None = None
    if isinstance(raw_res_obj, dict):
        parsed_res = raw_res_obj
    elif isinstance(raw_res_obj, str) and raw_res_obj.strip().startswith("{"):
        try:
            _pr = json.loads(raw_res_obj)
            if isinstance(_pr, dict):
                parsed_res = _pr
        except Exception:
            pass
    if parsed_res is not None and any(k in parsed_res for k in ("stdout", "stderr", "exitCode", "output", "error")):
        parts: list[str] = []
        stdout = str(parsed_res.get("stdout") or "").strip("\n")
        stderr = str(parsed_res.get("stderr") or "").strip("\n")
        output = str(parsed_res.get("output") or "").strip("\n")
        err_txt = str(parsed_res.get("error") or "").strip()
        if stdout:
            parts.append(stdout)
        elif output:
            parts.append(output)
        if stderr:
            parts.append(f"[stderr]\n{stderr}")
        if err_txt and err_txt not in "\n".join(parts):
            parts.append(err_txt)
        out_str = "\n".join(parts)
    else:
        out_str = str(err_val or raw_res_obj or "")

    out_str = re.sub(r"<<<\/?(?:END_)?UNTRUSTED_WEB_CONTENT[^>]*>>>", "", out_str, flags=re.I)
    out_str = re.sub(r"<\/?untrusted_context[^>]*>", "", out_str, flags=re.I).strip()
    if re.search(r"McpToolError|MCP_TOOL_ERROR", out_str, flags=re.I):
        out_str = ""
    return cmd[:8000], lang[:24], out_str[:12000]


def _humanize_tool_step(
    tool_name: str,
    input_obj: Any,
    detail_str: str,
    is_error: bool,
    lang: str = "zh-CN",
) -> tuple[str, str]:
    """Produce warm, plain end-user (title, detail) for any tool step. Never leaks debug dicts."""
    en = str(lang or "").lower().startswith("en")
    raw_name = str(tool_name or "step").strip()
    raw_name = re.sub(r"\s*[·•]\s*(?:result|call|start|done|error|ok|end)\b.*$", "", raw_name, flags=re.I).strip()
    m_mcp = re.match(r"^mcp__[^_]+__[^_]+__(.+)$", raw_name) or re.match(r"^mcp__[^_]+__(.+)$", raw_name)
    core = (m_mcp.group(1) if m_mcp else raw_name).lower().replace("-", "_").replace(" ", "_")

    inp: dict[str, Any] = {}
    if isinstance(input_obj, dict):
        inp = input_obj
    elif isinstance(input_obj, str) and input_obj.strip().startswith("{"):
        try:
            parsed = json.loads(input_obj)
            if isinstance(parsed, dict):
                inp = parsed
        except Exception:
            pass

    det = str(detail_str or "").strip()
    det = re.sub(r"<<<\/?(?:END_)?UNTRUSTED_WEB_CONTENT[^>]*>>>", "", det, flags=re.I)
    det = re.sub(r"<\/?untrusted_context[^>]*>", "", det, flags=re.I).strip()

    query = str(inp.get("query") or inp.get("q") or "").strip()
    if not query and "Search Query:" in det:
        m_q = re.search(r"Search Query:\s*(.+?)(?:\s*\(source:|\n|$)", det)
        if m_q:
            query = m_q.group(1).strip()

    raw_url = str(inp.get("url") or "").strip()
    if not raw_url:
        m_u = re.search(r"URL:\s*(https?://\S+)", det)
        if m_u:
            raw_url = m_u.group(1).strip()
    host = _extract_clean_host(raw_url)
    path_arg = str(inp.get("path") or inp.get("tempPath") or inp.get("vaultPath") or "").strip()
    title_arg = str(inp.get("title") or inp.get("name") or "").strip()

    is_raw_err_dict = bool(re.search(r"McpToolError|MCP_TOOL_ERROR|CIRCUIT_OPEN|WEB_PROVIDER_ERROR|Traceback", det, flags=re.I))
    err_flag = bool(is_error or is_raw_err_dict)

    if core in ("web_search", "web_search_public"):
        q_short = query[:32] + ("…" if len(query) > 32 else "")
        title = (f'Search "{q_short}"' if en else f"搜索「{q_short}」") if q_short else ("Web Search" if en else "网络搜索")
        if err_flag:
            return title, (
                "This search didn't return usable results; trying another query."
                if en else "本次搜索暂时未能返回结果，助手已继续尝试其他检索方式。"
            )
        bullets: list[str] = []
        for ln in det.splitlines():
            m_b = re.match(r"^\s*\d+\.\s+(.+)$", ln.strip())
            if m_b:
                item = re.sub(r"\s+", " ", m_b.group(1)).strip()
                item = re.sub(r"\s*\.\.\.$", "", item)[:72]
                if item and item not in bullets:
                    bullets.append(item)
                if len(bullets) >= 5:
                    break
        if bullets:
            head = f"Found {len(bullets)} relevant results:" if en else f"找到 {len(bullets)} 条参考结果："
            return title, head + "\n" + "\n".join(f"• {b}" for b in bullets)
        return title, ("Search completed." if en else "已完成关键词搜索，正在筛选相关资料。")

    if core == "curl_fetch":
        if "duckduckgo.com" in host:
            ddg_q = _extract_ddg_query(raw_url) or query
            q_short = ddg_q[:32] + ("…" if len(ddg_q) > 32 else "")
            if q_short:
                title = f'Search "{q_short}"' if en else f"搜索「{q_short}」"
            else:
                title = "Web search (fallback)" if en else "网络搜索（备选）"
            if err_flag:
                return title, (
                    "The fallback search didn't return usable results; trying another query."
                    if en else "备选搜索暂时未能返回结果，助手已继续尝试其他检索方式。"
                )
            return title, (
                "Ran a fallback web search to find additional relevant sources."
                if en else "已通过备选搜索引擎补充检索相关资料。"
            )
        if err_flag:
            title = (f"Access limited: {host}" if en else f"网页访问受限：{host}") if host else ("Page unavailable" if en else "网页读取未成功")
            msg = (
                f"Couldn't read {host} directly (it may require verification or block automated access). Trying other sources."
                if (en and host) else
                "Couldn't read this page directly (it may require verification or restrict access). Trying other sources."
                if en else
                f"该网页（{host}）暂时无法直接读取，可能需要人机验证或站点限制访问，助手将尝试其他来源。"
                if host else
                "该网页暂时无法直接读取，可能需要人机验证或站点限制访问，助手将尝试其他来源。"
            )
            return title, msg
        title = (f"View page: {host}" if en else f"查看网页：{host}") if host else ("Read web page" if en else "读取网页内容")
        clean_lines = []
        for ln in det.splitlines():
            s = ln.strip()
            if not s or re.match(r"^(URL:|HTTP\s+\d|Status:|Title:|Content-Type:|Source:|\[|\{)", s, flags=re.I):
                continue
            clean_lines.append(s)
            if len(clean_lines) >= 2:
                break
        excerpt = " ".join(clean_lines)[:140]
        base = (f"Retrieved content from {host}." if en else f"已获取来自 {host} 的页面内容。") if host else ("Retrieved page content." if en else "已获取网页内容。")
        return title, (f"{base}\n{excerpt}" if excerpt else base)

    if core == "browser_session_open":
        return ("Open cloud browser" if en else "启动云端浏览器"), ("Prepared an isolated browser to view dynamic web pages." if en else "已开启云端浏览器以访问需要动态加载的网页。")
    if core == "browser_navigate":
        title = (f"Browse: {host}" if en else f"浏览器打开：{host}") if host else ("Navigate page" if en else "浏览器跳转网页")
        return title, ((f"Opened {host} in the browser." if en else f"已在浏览器中打开 {host}。") if host else ("Navigated to the target page." if en else "已跳转至目标页面。"))
    if core.startswith("browser_extract"):
        return ("Read page content" if en else "读取网页展示内容"), ("Extracted key information from the current page." if en else "已提取当前网页上的可见信息。")
    if core == "browser_click":
        return ("Click element" if en else "在页面执行点击操作"), ("Interacted with the page to view more details." if en else "已点击页面元素以展开或切换内容。")
    if core == "browser_type":
        return ("Enter text on page" if en else "在页面输入信息"), ("Filled in search or form input on the page." if en else "已在页面输入框中填入查询条件。")
    if core == "browser_screenshot":
        return ("Capture screenshot" if en else "截取页面画面"), ("Captured a snapshot of the current page state." if en else "已保存当前页面截图供查看。")
    if core.startswith("browser_"):
        return ("Browser action" if en else "云端浏览器操作"), ("Completed a browser interaction step." if en else "已完成浏览器交互步骤。")

    if core in ("memory_read", "memory_list", "memory_search"):
        q_short = query[:24]
        title = (f'Recall memory "{q_short}"' if en else f"调取长期记忆「{q_short}」") if q_short else ("Recall long-term memory" if en else "调取长期记忆")
        return title, ("Checked your saved preferences and notes." if en else "已查阅与当前问题相关的长期记忆。")
    if core == "memory_propose":
        return ("Propose memory update" if en else "提交长期记忆更新确认"), ("Waiting for your confirmation before saving." if en else "已发起记忆更新确认卡片，需由你批准后生效。")

    if core == "file_list":
        return ("Browse personal files" if en else "查看个人文件"), ("Checked folders in your Library and Temp Space." if en else "已查看你的长期资料库与临时空间目录。")
    if core == "file_read":
        p_short = path_arg.split("/")[-1][:36] if path_arg else ""
        title = (f"Read file: {p_short}" if en else f"读取文件：{p_short}") if p_short else ("Read personal file" if en else "读取个人文件")
        return title, ("Read content from your isolated file space." if en else "已读取你个人空间中的文件内容。")
    if core == "file_search":
        return ("Search personal files" if en else "搜索个人文件"), ("Searched your files for matching keywords." if en else "已在你的资料库和临时空间中检索相关文件。")
    if core == "file_write_temp":
        p_short = path_arg.split("/")[-1][:36] if path_arg else ""
        title = (f"Save draft: {p_short}" if en else f"写入临时文件：{p_short}") if p_short else ("Save temp file" if en else "写入临时文件")
        return title, ("Saved to your 24-hour Temp Space." if en else "已保存至当前会话的 24 小时临时空间。")
    if core == "file_download_image":
        raw_fn = str(inp.get("filename") or path_arg or "").strip()
        p_short = raw_fn.split("/")[-1][:36] if raw_fn else ""
        title = (
            (f"Save image: {p_short}" if en else f"保存图片：{p_short}")
            if p_short else
            ("Save image to Temp Space" if en else "保存图片至临时空间")
        )
        if err_flag:
            return title, (
                "Couldn't download this image directly; trying another source."
                if en else "该图片暂时无法直接下载到临时空间，助手将尝试其他来源。"
            )
        return title, (
            "Saved the image to your 24-hour Temp Space for reliable inline preview."
            if en else "已将图片保存到当前会话的 24 小时临时空间，可直接预览。"
        )
    if core == "file_save_to_vault":
        p_short = (str(inp.get("newName") or "") or path_arg.split("/")[-1])[:36]
        title = (f"Save to Library: {p_short}" if en else f"保存至长期资料库：{p_short}") if p_short else ("Save to Library" if en else "保存至长期资料库")
        return title, ("Archived permanently in your Library." if en else "已归档保存至长期资料库。")
    if core == "file_mkdir":
        return ("Create folder" if en else "新建文件夹"), ("Created a folder in your file space." if en else "已在个人文件空间中创建文件夹。")
    if core == "file_delete":
        return ("Delete file" if en else "删除文件"), ("Removed the selected item." if en else "已删除指定文件或文件夹。")

    if core == "doc_create":
        return (f"Create doc: {title_arg[:32]}" if (en and title_arg) else ("Create document" if en else (f"创建文档：{title_arg[:32]}" if title_arg else "创建文档"))), ("Created a new document in your workspace." if en else "已在工作区创建新文档。")
    if core == "doc_edit":
        return (f"Update doc: {title_arg[:32]}" if (en and title_arg) else ("Update document" if en else (f"更新文档：{title_arg[:32]}" if title_arg else "更新文档"))), ("Updated document content." if en else "已更新工作区文档内容。")
    if core == "doc_read":
        return (f"Read doc: {title_arg[:32]}" if (en and title_arg) else ("Read document" if en else (f"阅读文档：{title_arg[:32]}" if title_arg else "阅读文档"))), ("Read content from your workspace document." if en else "已阅读工作区文档内容。")
    if core == "doc_list":
        return ("List workspace docs" if en else "查看文档列表"), ("Checked documents in your workspace." if en else "已查看工作区文档列表。")
    if core == "doc_delete":
        return ("Delete document" if en else "删除文档"), ("Removed the workspace document." if en else "已删除指定工作区文档。")

    if core in ("sandbox_exec", "bash_exec"):
        return ("Run script" if en else "运行脚本"), (
            "The script didn't finish; trying another approach." if (en and err_flag)
            else "脚本未能顺利运行，助手将尝试其他方式。" if err_flag
            else "Script finished." if en
            else "已完成脚本运行。"
        )

    if core.startswith("schedule_"):
        return ("Manage schedule" if en else "管理定时任务"), ("Updated your scheduled tasks." if en else "已处理定时任务配置。")

    clean_title = raw_name.replace("_", " ").strip() or ("Step" if en else "处理步骤")
    if err_flag:
        return clean_title, ("This step couldn't complete; trying another approach." if en else "该步骤未能完成，助手已继续尝试其他方式。")
    plain_det = re.sub(r"\s+", " ", det).strip()[:160]
    if plain_det.startswith("{") or "McpToolError" in plain_det:
        plain_det = "Completed." if en else "已完成该步骤。"
    return clean_title, (plain_det or ("Completed." if en else "已完成该步骤。"))


async def _consume_dsh_event(
    ev: dict[str, Any],
    *,
    task_id: str,
    message_id: str,
    emit: EventCallback,
    coalescer: DeltaCoalescer,
    state: dict[str, Any],
    lang: str = "zh-CN",
) -> bool:
    """Process one DSH NDJSON event (shared by warm daemon and one-shot fallback).

    Returns True when a terminal `final` event is processed.
    """
    state.setdefault("turn_texts", [])
    state.setdefault("cur_turn_deltas", "")
    state.setdefault("emitted_any_text", False)

    etype = ev.get("type")
    if etype == "status":
        u = ev.get("usage")
        if isinstance(u, dict):
            dsh_usage = state["usage"]
            dsh_usage["prompt_tokens"] += int(u.get("inputTokens") or u.get("prompt_tokens") or 0)
            dsh_usage["completion_tokens"] += int(u.get("outputTokens") or u.get("completion_tokens") or 0)
            dsh_usage["total_tokens"] += int(u.get("totalTokens") or u.get("total_tokens") or 0)
    elif etype == "text" and ev.get("delta") is True:
        chunk = str(ev.get("text") or "")
        if chunk:
            if not state["cur_turn_deltas"] and state["emitted_any_text"]:
                await coalescer.push_text("\n\n")
            state["cur_turn_deltas"] += chunk
            state["emitted_any_text"] = True
            await coalescer.push_text(chunk)
    elif etype == "thinking" and ev.get("delta") is True:
        await coalescer.push_thinking(str(ev.get("text") or ""))
    elif etype == "text":
        # Non-delta end of ONE intermediate turn: NEVER emit stream="snapshot" here,
        # otherwise previously streamed turns get wiped until final!
        await coalescer.flush()
        turn_str = str(ev.get("text") or "").strip()
        if turn_str:
            if not state["cur_turn_deltas"]:
                prefix = "\n\n" if state["emitted_any_text"] else ""
                await coalescer.push_text(prefix + turn_str)
                await coalescer.flush()
                state["emitted_any_text"] = True
            state["turn_texts"].append(turn_str)
            state["final_text"] = "\n\n".join(state["turn_texts"])
        state["cur_turn_deltas"] = ""
    elif etype == "tool_call":
        await coalescer.flush()
        call_id = str(ev.get("callId") or f"step-{int(time.time()*1000)}")
        tool_name = str(ev.get("tool") or "tool")
        input_obj = ev.get("input") or {}
        input_preview = json.dumps(input_obj, ensure_ascii=False)[:1000]
        human_title, human_detail = _humanize_tool_step(tool_name, input_obj, "", False, lang)
        step_cat = _step_category(tool_name, str(input_obj.get("url") or "") if isinstance(input_obj, dict) else "")
        state.setdefault("active_calls", {})[call_id] = {
            "name": tool_name,
            "started_at": time.monotonic(),
            "input": input_preview[:240],
            "input_obj": input_obj,
            "step_category": step_cat,
        }
        await emit(
            {
                "type": "task.step",
                "taskId": task_id,
                "stepId": call_id,
                "title": tool_name,
                "humanTitle": human_title,
                "humanDetail": human_detail,
                "stepCategory": step_cat,
                "status": "running",
                "detail": human_detail,
                "ts": int(time.time() * 1000),
            }
        )
    elif etype == "tool_result":
        await coalescer.flush()
        call_id = str(ev.get("callId") or f"step-{int(time.time()*1000)}")
        call_info = state.setdefault("active_calls", {}).pop(call_id, None) or {}
        tool_name = str(call_info.get("name") or ev.get("tool") or "tool")
        dur_ms = int((time.monotonic() - call_info["started_at"]) * 1000) if "started_at" in call_info else 0
        err_val = ev.get("error")
        detail_str = str(err_val or ev.get("result") or "")[:1000]
        is_soft_err = bool(err_val) or any(tok in detail_str for tok in ("WEB_PROVIDER_ERROR", "CIRCUIT_OPEN", "HTTP 403", "KeyTestError", "McpToolError"))
        if is_soft_err:
            state["consecutive_tool_errors"] = int(state.get("consecutive_tool_errors") or 0) + 1
            state["total_tool_errors"] = int(state.get("total_tool_errors") or 0) + 1
        else:
            state["consecutive_tool_errors"] = 0
        human_title, human_detail = _humanize_tool_step(
            tool_name,
            call_info.get("input_obj"),
            detail_str,
            bool(err_val) or is_soft_err,
            lang,
        )
        raw_url_hint = ""
        if isinstance(call_info.get("input_obj"), dict):
            raw_url_hint = str(call_info["input_obj"].get("url") or "")
        if not raw_url_hint:
            m_u = re.search(r"URL:\s*(https?://\S+)", detail_str)
            if m_u:
                raw_url_hint = m_u.group(1).strip()
        step_cat = call_info.get("step_category") or _step_category(tool_name, raw_url_hint)
        if step_cat == "web" and "duckduckgo.com" in _extract_clean_host(raw_url_hint):
            step_cat = "search"
        raw_res_obj = ev.get("result")
        raw_res_str = (
            json.dumps(raw_res_obj, ensure_ascii=False)
            if isinstance(raw_res_obj, (dict, list))
            else str(raw_res_obj or "")
        )
        step_images: list[dict[str, str]] = []
        seen_img_urls: set[str] = set()
        def _push_step_img(u: str, a: str = "") -> None:
            uu = str(u or "").strip()
            if not uu or uu in seen_img_urls:
                return
            if not (uu.startswith("/api/mirror/files/raw?") or uu.startswith("https://") or uu.startswith("http://")):
                return
            seen_img_urls.add(uu)
            step_images.append({"url": uu, "alt": str(a or "").strip()[:80]})
        parsed_res_dict: dict[str, Any] = {}
        if isinstance(raw_res_obj, dict):
            parsed_res_dict = raw_res_obj
        elif raw_res_str.strip().startswith("{"):
            try:
                _p = json.loads(raw_res_str)
                if isinstance(_p, dict):
                    parsed_res_dict = _p
            except Exception:
                pass
        if parsed_res_dict:
            if parsed_res_dict.get("previewUrl"):
                _push_step_img(
                    str(parsed_res_dict["previewUrl"]),
                    str(parsed_res_dict.get("alt") or (call_info.get("input_obj") or {}).get("alt") or parsed_res_dict.get("name") or ""),
                )
            if parsed_res_dict.get("screenshotUrl"):
                _push_step_img(str(parsed_res_dict["screenshotUrl"]), human_title)
        for m_raw in re.finditer(r'"previewUrl"\s*:\s*"([^"]+)"', raw_res_str):
            _push_step_img(m_raw.group(1), str((call_info.get("input_obj") or {}).get("alt") or ""))
        for m_raw2 in re.finditer(r"(/api/mirror/files/raw\?[^\s\"'<>)]+)", raw_res_str):
            _push_step_img(m_raw2.group(1), str((call_info.get("input_obj") or {}).get("alt") or ""))
        if step_images:
            acc_imgs = state.setdefault("images", [])
            acc_urls = {str(x.get("url") or "") for x in acc_imgs if isinstance(x, dict)}
            for im in step_images:
                if im["url"] not in acc_urls and len(acc_imgs) < 12:
                    acc_imgs.append(im)
                    acc_urls.add(im["url"])

        script_cmd = ""
        script_lang = ""
        script_output = ""
        m_sc = re.match(r"^mcp__[^_]+__[^_]+__(.+)$", tool_name) or re.match(r"^mcp__[^_]+__(.+)$", tool_name)
        core_tool = (m_sc.group(1) if m_sc else tool_name).lower().replace("-", "_").replace(" ", "_")
        if step_cat == "script":
            script_cmd, script_lang, script_output = _extract_script_io(
                call_info.get("input_obj"),
                ev.get("result"),
                err_val,
            )
            is_bg_ack = bool(
                re.search(r'"jobId"\s*:\s*"', script_output) and re.search(r'"status"\s*:\s*"running"', script_output)
            )
            if core_tool == "sandbox_bg_script" or is_bg_ack:
                script_output = ""
            # sandbox_exec and sandbox_bg_script already stream & persist authoritative `run-*` logs via HTTP route
            if core_tool == "bash_exec" and not is_bg_ack:
                state.setdefault("script_logs", []).append(
                    {
                        "callId": call_id,
                        "tool": tool_name,
                        "language": script_lang,
                        "cmd": script_cmd,
                        "output": script_output,
                        "ok": not (err_val or is_soft_err),
                        "durationMs": dur_ms,
                        "ts": int(time.time() * 1000),
                    }
                )

        span_kind = "subagent" if ("subagent" in tool_name.lower() or "agent" in tool_name.lower()) else "tool"
        span_entry: dict[str, Any] = {
            "name": tool_name,
            "kind": span_kind,
            "callId": call_id,
            "durationMs": dur_ms,
            "status": "error" if (err_val or is_soft_err) else "done",
            "humanTitle": human_title,
            "humanDetail": human_detail,
            "stepCategory": step_cat,
            "isSubagent": span_kind == "subagent",
            "detail": human_detail[:240],
            "error": human_detail[:240] if (err_val or is_soft_err) else None,
        }
        if step_images:
            span_entry["images"] = step_images
        if step_cat == "script":
            span_entry["scriptCmd"] = script_cmd
            span_entry["scriptLang"] = script_lang
            span_entry["scriptOutput"] = script_output
        state.setdefault("spans", []).append(span_entry)
        step_ev: dict[str, Any] = {
            "type": "task.step",
            "taskId": task_id,
            "stepId": call_id,
            "title": f"{tool_name} · result",
            "humanTitle": human_title,
            "humanDetail": human_detail,
            "stepCategory": step_cat,
            "durationMs": dur_ms,
            "isSubagent": span_kind == "subagent",
            "status": "error" if (err_val or is_soft_err) else "done",
            "detail": human_detail,
            "ts": int(time.time() * 1000),
        }
        if step_images:
            step_ev["images"] = step_images
        if step_cat == "script":
            step_ev["scriptCmd"] = script_cmd
            step_ev["scriptLang"] = script_lang
            step_ev["scriptOutput"] = script_output
        await emit(step_ev)
    elif etype == "final":
        state["got_final"] = True
        await coalescer.flush()
        reason = ev.get("reason")
        if isinstance(reason, dict):
            kind = reason.get("kind")
            if kind == "cancelled":
                state["cancelled"] = True
            elif kind == "error":
                err_obj = reason.get("error")
                state["final_error"] = str(
                    err_obj.get("message") if isinstance(err_obj, dict) else err_obj or "DSH_ERROR"
                )
        final_str = str(ev.get("text") or "").strip()
        if final_str:
            state["final_text"] = final_str
        elif state.get("turn_texts"):
            state["final_text"] = "\n\n".join(state["turn_texts"])
        if state.get("final_text"):
            await emit(
                {
                    "type": "chat.message",
                    "role": "agent",
                    "taskId": task_id,
                    "messageId": message_id,
                    "text": state["final_text"],
                    "stream": "snapshot",
                    "final": True,
                    "ts": int(time.time() * 1000),
                }
            )
        return True
    return False


def _humanize_upstream_error(raw_error: str | None, lang: str = "zh-CN") -> str:
    """Convert raw upstream errors into polite, plain end-user messages (zero technical jargon)."""
    en = str(lang or "").lower().startswith("en")
    raw = str(raw_error or "").strip()
    code = ""
    msg = raw
    if raw:
        try:
            start = raw.find("{")
            end = raw.rfind("}")
            if start != -1 and end > start:
                parsed = json.loads(raw[start : end + 1])
                if isinstance(parsed, dict):
                    err_obj = parsed.get("error") if isinstance(parsed.get("error"), dict) else parsed
                    code = str(err_obj.get("code") or err_obj.get("type") or "").strip()
                    msg = str(err_obj.get("message") or raw).strip()
        except Exception:
            pass

    low = f"{code} {msg} {raw}".lower()
    if any(k in low for k in ("no_healthy_account", "temporarily unavailable", "service unavailable", "503", "502", "500")):
        return (
            "Sorry, this model is temporarily busy right now. Please try again shortly or switch to another model."
            if en
            else "抱歉，当前模型服务暂时繁忙，暂时无法回复，请稍后重试或切换其他模型。"
        )
    if any(k in low for k in ("429", "rate_limit", "rate limit", "too many requests")):
        return (
            "The service is experiencing high demand right now. Please wait a moment and try again, or switch models."
            if en
            else "当前使用人数较多，请稍等片刻后重试，或切换其他模型。"
        )
    if any(k in low for k in ("401", "403", "invalid_api_key", "unauthorized", "authentication", "missing_api_key")):
        return (
            "Sorry, this model service is currently unavailable. Please try again later or switch models."
            if en
            else "抱歉，当前模型服务暂未就绪，请稍后再试或切换其他模型。"
        )
    if any(k in low for k in ("timeout", "timed out", "connecterror", "connection refused", "connection reset", "failed to connect")):
        return (
            "The connection timed out before a response arrived. Please try again."
            if en
            else "网络连接超时，本次未能收到回复，请重试一次。"
        )
    if any(k in low for k in ("context_length", "maximum context", "too many tokens")):
        return (
            "This conversation has grown quite long. Try compacting the context or starting a new chat."
            if en
            else "当前对话内容较长，建议先压缩上下文或新建一个对话再继续。"
        )
    return (
        "Sorry, I couldn't complete this response. Please try again or switch models."
        if en
        else "抱歉，本次回复未能成功生成，请稍后重试或切换其他模型。"
    )


def _build_dsh_prompt(
    prompt: str,
    system_parts: list[str],
    history: list[dict[str, Any]] | None,
) -> str:
    prompt_sections: list[str] = list(system_parts) if system_parts else []
    if history:
        hist_lines: list[str] = []
        for h in history:
            role = h.get("role")
            content = str(h.get("content") or "").strip()
            if role in ("user", "assistant") and content:
                tag = "User" if role == "user" else "Assistant"
                hist_lines.append(f"{tag}: {content}")
        if hist_lines:
            prompt_sections.append("[Recent Conversation]\n" + "\n".join(hist_lines))
    prompt_sections.append(f"[Current User Request]\n{prompt}" if prompt_sections else prompt)
    return "\n\n".join(prompt_sections)


async def _run_via_dsh(
    *,
    engine: DshEngine,
    projector: McpProjector,
    ctx: TenantContext,
    task_id: str,
    message_id: str,
    prompt: str,
    system_parts: list[str],
    history: list[dict[str, Any]] | None = None,
    model_id: str | None,
    l3_mcps: list[McpServerSpec],
    emit: EventCallback,
    coalescer: DeltaCoalescer,
    cancel_event: asyncio.Event,
    started: float,
    proxy_base_url: str | None = None,
    proxy_tok: str | None = None,
    daemon: DshDaemonClient | None = None,
    daemon_proxy_base_url: str | None = None,
    runtime_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run L1 DSH via persistent warm daemon when eligible, else isolated one-shot DSH."""
    ws_dir = engine.ensure_workspace(ctx.tenant_id, ctx.user_id, ctx.conversation_id)
    full_prompt = _build_dsh_prompt(prompt, system_parts, history)

    has_enabled_l3_mcps = any(m.enabled for m in (l3_mcps or []))
    needs_bg_job = bool(
        re.search(
            r"(sandbox_bg_script|sandbox_bg_browser_flow|job_output|job_list|job_kill|后台任务|後台任務|后台脚本|後台腳本|挂后台|掛後台|后台执行|後台執行|后台运行|後台運行|自动唤醒|自動喚醒|background\s+(?:job|task|script|flow))",
            prompt or "",
            re.IGNORECASE,
        )
    )
    needs_tenant_browser = bool(BROWSER_MCP_INTENT_RE.search(prompt or "")) and not needs_bg_job
    needs_tenant_script = bool(SCRIPT_MCP_INTENT_RE.search(prompt or "")) and not needs_bg_job
    recent_hist_text = " ".join(str(h.get("content") or "") for h in (history or [])[-2:] if isinstance(h, dict))
    needs_tenant_workspace = (
        bool(TENANT_WORKSPACE_INTENT_RE.search(prompt or ""))
        or bool(TENANT_WORKSPACE_INTENT_RE.search(recent_hist_text))
    )
    can_use_daemon = (
        daemon is not None
        and bool(daemon_proxy_base_url)
        and bool(proxy_tok)
        and (not has_enabled_l3_mcps or needs_bg_job)
        and not needs_tenant_browser
        and not needs_tenant_script
        and not needs_tenant_workspace
    )

    if can_use_daemon and daemon is not None and daemon_proxy_base_url and proxy_tok:
        ready = await daemon.ensure_started(
            proxy_base_url=daemon_proxy_base_url,
            mcp_patch_factory=lambda: projector.project_ephemeral_patch(
                [],
                include_system=True,
                include_browser=False,
                include_script=False,
                include_docs=False,
            ),
            curl_enabled=projector.curl_mcp_enabled,
        )
        if ready:
            tagged_prompt = f"<!--mio-pt:{proxy_tok}-->\n{full_prompt}"
            state: dict[str, Any] = {
                "final_text": "",
                "got_final": False,
                "final_error": None,
                "cancelled": False,
                "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
            }
            async for ev in daemon.run_task_stream(
                task_id=task_id,
                cwd=str(ws_dir),
                prompt=tagged_prompt,
                cancel_event=cancel_event,
                conversation_key=f"{ctx.owner_key}:{ctx.conversation_id}",
                owner_key=ctx.owner_key,
                tenant_id=ctx.tenant_id,
                user_id=ctx.user_id,
                conversation_id=ctx.conversation_id,
            ):
                done = await _consume_dsh_event(
                    ev,
                    task_id=task_id,
                    message_id=message_id,
                    emit=emit,
                    coalescer=coalescer,
                    state=state,
                    lang=ctx.lang,
                )
                if (state.get("consecutive_tool_errors", 0) >= 8 or state.get("total_tool_errors", 0) >= 16) and not done:
                    cancel_event.set()
                    state["circuit_broken"] = True
                    fallback_msg = (
                        "外部检索工具连续多次受限或不可用，已自动熔断止损以避免无效消耗额度。"
                        "你可以让我改用浏览器沙盒直接访问目标网址，或提供具体链接。"
                    )
                    state["final_text"] = state.get("final_text") or fallback_msg
                    await emit(
                        {
                            "type": "chat.message",
                            "role": "agent",
                            "taskId": task_id,
                            "messageId": message_id,
                            "text": state["final_text"],
                            "suggestions": generate_followup_suggestions(prompt, state["final_text"], ctx.lang),
                            "stream": "snapshot",
                            "ts": int(time.time() * 1000),
                        }
                    )
                    break
                if done:
                    if state.get("final_text"):
                        await emit(
                            {
                                "type": "chat.suggestions",
                                "taskId": task_id,
                                "messageId": message_id,
                                "suggestions": generate_followup_suggestions(prompt, state["final_text"], ctx.lang),
                                "ts": int(time.time() * 1000),
                            }
                        )
                    break

            await coalescer.flush()
            if state["cancelled"] or cancel_event.is_set():
                await emit(
                    {
                        "type": "agent.phase",
                        "taskId": task_id,
                        "phase": "cancelled",
                        "final": True,
                        "ts": int(time.time() * 1000),
                    }
                )
                return {
                    "ok": False,
                    "error": "CANCELLED",
                    "usage": state["usage"] if state["usage"]["total_tokens"] > 0 else {},
                    "durationMs": int((time.monotonic() - started) * 1000),
                }

            ok = (not state["final_error"]) and state["got_final"]
            err_text = _humanize_upstream_error(state["final_error"], ctx.lang) if not ok else ""
            if not ok and not (state.get("final_text") or "").strip():
                state["final_text"] = err_text
                await emit(
                    {
                        "type": "chat.message",
                        "role": "agent",
                        "taskId": task_id,
                        "messageId": message_id,
                        "text": err_text,
                        "isError": True,
                        "stream": "snapshot",
                        "ts": int(time.time() * 1000),
                    }
                )
            phase_ev: dict[str, Any] = {
                "type": "agent.phase",
                "taskId": task_id,
                "phase": "done" if ok else "error",
                "final": True,
                "ts": int(time.time() * 1000),
            }
            if not ok:
                phase_ev["error"] = err_text
            await emit(phase_ev)
            return {
                "ok": ok,
                "finalText": state["final_text"],
                "lastTurnText": state["turn_texts"][-1] if state.get("turn_texts") else state.get("final_text", ""),
                "error": state["final_error"],
                "usage": state["usage"] if state["usage"]["total_tokens"] > 0 else {},
                "spans": state.get("spans") or [],
                "images": state.get("images") or [],
                "scriptLogs": state.get("script_logs") or [],
                "durationMs": int((time.monotonic() - started) * 1000),
            }

    # Isolated per-tenant one-shot DSH fallback (custom L3 MCPs, tenant browser MCP, or daemon unavailable)
    rt = engine.resolve_runtime()
    ephemeral_files: list[Path] = []
    patch_args: list[str] = []

    try:
        bridge_patch = engine.build_stream_bridge_patch(proxy_base_url=proxy_base_url)
        if bridge_patch:
            ephemeral_files.append(bridge_patch)
            patch_args.extend(["--patch", str(bridge_patch)])

        mcp_patch, warnings = projector.project_ephemeral_patch(
            l3_mcps,
            include_system=True,
            runtime_env=runtime_env,
        )
        for w in warnings:
            await emit({"type": "activity.log", "level": "warn", "message": w, "ts": int(time.time() * 1000)})
        if mcp_patch:
            ephemeral_files.append(mcp_patch)
            patch_args.extend(["--patch", str(mcp_patch)])

        cmd = [rt.bin_path, *patch_args, "--profile", "headless", "--json", "--add-dir", str(ws_dir), "-"]
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=str(ws_dir),
            env=engine.build_dsh_env(proxy_base_url=proxy_base_url, model_id=model_id),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        assert proc.stdin and proc.stdout
        proc.stdin.write(full_prompt.encode("utf-8"))
        await proc.stdin.drain()
        proc.stdin.close()

        state = {
            "final_text": "",
            "got_final": False,
            "final_error": None,
            "cancelled": False,
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        }
        while True:
            if cancel_event.is_set():
                proc.terminate()
                await coalescer.flush()
                await emit({"type": "agent.phase", "taskId": task_id, "phase": "cancelled", "final": True, "ts": int(time.time() * 1000)})
                return {"ok": False, "error": "CANCELLED", "durationMs": int((time.monotonic() - started) * 1000)}

            raw_line = await proc.stdout.readline()
            if not raw_line:
                break
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            done = await _consume_dsh_event(
                ev,
                task_id=task_id,
                message_id=message_id,
                emit=emit,
                coalescer=coalescer,
                state=state,
                lang=ctx.lang,
            )
            if done:
                break

        if proc.returncode is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=1.0 if state["got_final"] else 10.0)
            except asyncio.TimeoutError:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    proc.kill()
        await coalescer.flush()
        ok = (not state["final_error"]) and (state["got_final"] or proc.returncode == 0)
        err_text = _humanize_upstream_error(state["final_error"], ctx.lang) if not ok else ""
        if not ok and not (state.get("final_text") or "").strip():
            state["final_text"] = err_text
            await emit(
                {
                    "type": "chat.message",
                    "role": "agent",
                    "taskId": task_id,
                    "messageId": message_id,
                    "text": err_text,
                    "isError": True,
                    "stream": "snapshot",
                    "ts": int(time.time() * 1000),
                }
            )
        phase_ev = {
            "type": "agent.phase",
            "taskId": task_id,
            "phase": "done" if ok else "error",
            "final": True,
            "ts": int(time.time() * 1000),
        }
        if not ok:
            phase_ev["error"] = err_text
        await emit(phase_ev)
        return {
            "ok": ok,
            "finalText": state["final_text"],
            "lastTurnText": state["turn_texts"][-1] if state.get("turn_texts") else state.get("final_text", ""),
            "error": state["final_error"],
            "usage": state["usage"] if state["usage"]["total_tokens"] > 0 else {},
            "spans": state.get("spans") or [],
            "images": state.get("images") or [],
            "scriptLogs": state.get("script_logs") or [],
            "durationMs": int((time.monotonic() - started) * 1000),
        }
    finally:
        for p in ephemeral_files:
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
