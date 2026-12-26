"""L2: Loopback-Only ModelStreamProxy Routes (OpenAI Chat Completions + Anthropic Messages).

Routes L1 DSH LLM calls through L2 so DSH inherits:
  - Per-request 4-mode Thinking Capability Matrix (`always_on` / `toggleable` / `effort` / `none`)
  - Per-request model switching
  - Per-task raw token accounting for upward L3 billing telemetry
  - Multiplexed concurrent task routing on the warm persistent DSH daemon via `<!--mio-pt:...-->`
  - Strict loopback-only access guard (rejects non-loopback peers and proxy-forwarded headers)
"""

from __future__ import annotations

import json
import re
import time
from typing import TYPE_CHECKING, Any

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse

if TYPE_CHECKING:
    from packages.l2_agent_kernel.kernel import AgentKernel

_MIO_PT_RE = re.compile(r"<!--mio-pt:([A-Za-z0-9_-]+)-->\n?")


def _is_direct_loopback(request: Request) -> bool:
    peer = (request.client.host if request.client else "") or ""
    return (
        peer in ("127.0.0.1", "::1", "localhost")
        and not request.headers.get("x-forwarded-for")
        and not request.headers.get("x-real-ip")
    )


def _resolve_proxy_context(
    kernel: AgentKernel,
    body: dict[str, Any],
    proxy_tok: str,
) -> dict[str, Any] | None:
    """Resolve per-task proxy context, stripping daemon routing tags before upstream forwarding."""
    resolved_tok = proxy_tok
    if proxy_tok == kernel._daemon_proxy_secret:
        resolved_tok = ""
        msgs = body.get("messages")
        if isinstance(msgs, list):
            for m in msgs:
                if not isinstance(m, dict):
                    continue
                content = m.get("content")
                if isinstance(content, str):
                    match = _MIO_PT_RE.search(content)
                    if match:
                        if not resolved_tok:
                            resolved_tok = match.group(1)
                        m["content"] = _MIO_PT_RE.sub("", content)
                elif isinstance(content, list):
                    for part in content:
                        if isinstance(part, dict) and isinstance(part.get("text"), str):
                            match = _MIO_PT_RE.search(part["text"])
                            if match:
                                if not resolved_tok:
                                    resolved_tok = match.group(1)
                                part["text"] = _MIO_PT_RE.sub("", part["text"])
        if not resolved_tok and len(kernel._proxy_contexts) == 1:
            resolved_tok = next(iter(kernel._proxy_contexts))
    pctx = kernel._proxy_contexts.get(resolved_tok)
    if pctx is None and resolved_tok:
        wk_map = getattr(kernel, "_wakeup_proxy_contexts", None)
        if isinstance(wk_map, dict) and resolved_tok in wk_map:
            saved_ctx, exp_at = wk_map[resolved_tok]
            if time.time() < exp_at:
                pctx = saved_ctx
            else:
                wk_map.pop(resolved_tok, None)
    return pctx



def _estimate_soft_tool_budget(prompt: str, override: dict[str, Any] | None = None) -> tuple[int, int, int]:
    """Estimate conservative `(first_checkpoint, step_after, max_checkpoints)` for a task.

    L3 plugins may pass `ctx.extra["task_budget"]` with any of:
      - `soft_budget` (int): tool calls before the 1st reflection checkpoint
      - `checkpoint_step` (int): extra calls allowed after the model elects to continue
      - `max_checkpoints` (int): total reflection checkpoints before final graceful wrap-up
    """
    import os

    if isinstance(override, dict) and override.get("soft_budget") is not None:
        def _clamp(v: Any, lo: int, hi: int, default: int) -> int:
            try:
                return max(lo, min(hi, int(v)))
            except (TypeError, ValueError):
                return default
        return (
            _clamp(override.get("soft_budget"), 2, 20, 5),
            _clamp(override.get("checkpoint_step"), 2, 15, 4),
            _clamp(override.get("max_checkpoints"), 1, 12, 6),
        )

    env_first = (os.environ.get("MIO_SOFT_TOOL_BUDGET") or "").strip()
    if env_first.isdigit():
        return max(2, int(env_first)), 4, 6

    p = (prompt or "").lower()
    if any(k in p for k in ("对比", "比较", "报告", "research", "compare", "深度", "汇总")):
        return 7, 4, 6
    if any(k in p for k in ("搜", "查", "天气", "天氣", "汇率", "匯率", "电影", "電影", "复联", "復聯", "海报", "海報", "热榜", "餐厅", "餐廳", "最新", "search", "weather", "ticket", "poster")):
        return 5, 4, 6
    return 4, 3, 6


def _count_turn_tool_results_anthropic(messages: list[Any]) -> int:
    """Count `tool_result` blocks belonging to the current user turn."""
    last_plain_user = -1
    for i, m in enumerate(messages):
        if not isinstance(m, dict) or m.get("role") != "user":
            continue
        c = m.get("content")
        if isinstance(c, str) and c.strip():
            last_plain_user = i
        elif isinstance(c, list):
            has_tool_res = any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c)
            has_text = any(isinstance(b, dict) and b.get("type") == "text" and str(b.get("text") or "").strip() for b in c)
            if has_text and not has_tool_res:
                last_plain_user = i
    count = 0
    for m in messages[last_plain_user + 1 :]:
        if isinstance(m, dict) and m.get("role") == "user" and isinstance(m.get("content"), list):
            for b in m["content"]:
                if isinstance(b, dict) and b.get("type") == "tool_result":
                    count += 1
    return count


def _inject_anthropic_reflection_checkpoint(adapted: dict[str, Any], pctx: dict[str, Any]) -> None:
    """Softly inject a reflection checkpoint when tool calls hit the task's conservative budget.

    Never kills the task abruptly:
      - Soft checkpoint: asks the model to decide whether to stop (and reply normally with
        what was found & why the rest failed) OR continue (MUST emit a brief user-facing
        progress update first, then make a few targeted calls).
      - Final checkpoint: asks the model to wrap up gracefully in natural language.
    """
    msgs = adapted.get("messages")
    if not isinstance(msgs, list) or not msgs:
        return
    # Only inject on turns where the model is receiving tool results
    last_msg = msgs[-1]
    if not (isinstance(last_msg, dict) and last_msg.get("role") == "user" and isinstance(last_msg.get("content"), list)):
        return
    if not any(isinstance(b, dict) and b.get("type") == "tool_result" for b in last_msg["content"]):
        return

    tool_count = _count_turn_tool_results_anthropic(msgs)
    first_cp, step_after, max_cp = _estimate_soft_tool_budget(
        str(pctx.get("prompt") or ""),
        pctx.get("budget") if isinstance(pctx.get("budget"), dict) else None,
    )
    fired: list[int] = pctx.setdefault("checkpoints_fired", [])
    next_threshold = (fired[-1] + step_after) if fired else first_cp

    if tool_count < next_threshold:
        return

    fired.append(tool_count)
    cp_num = len(fired)
    is_final = cp_num >= max_cp

    next_cp_at = tool_count + step_after
    if not is_final:
        caution = (
            "你此前已经续跑过多次，请更审慎地评估继续调用的边际收益；"
            if cp_num >= 3 else ""
        )
        note = (
            f"\n\n【任务进度检查点 #{cp_num}】本轮已累计调用 {tool_count} 次工具（初始保守预算为 {first_cp} 次）。"
            f"{caution}先停下来评估一下是否还要继续：\n"
            f"1. 如果现有结果已够用，或目标站点持续反爬/超时/找不到：请**停止调用工具**，直接用自然语言正常回复用户，"
            f"说明已查到的内容、没找到的部分、具体原因（如反爬验证、源站超时、暂未公布等）及可行建议；\n"
            f"2. 如果判断确实值得继续查找：**先自检当前路线是否正确**（关键词是否跑偏/被歧义污染？目标站是否持续反爬或超时？是否该换数据源、换语言关键词，或切到云端浏览器？切勿在已失效的路径上原样重试）。"
            f"确认新路线后，**务必先在正文里向用户发一句简短的进度告知**"
            f"（例如：「已检索 {tool_count} 个来源，原方向结果有限，我改用另一组关键词/来源继续核实…」），"
            f"然后再发起有针对性的工具调用（累计达到约 {next_cp_at} 次时会触发下一个检查点 #{cp_num + 1} 再次复盘路线与进度）。"
            f"不要突然中断，也不要向用户暴露本检查点或内部工具名。"
        )
    else:
        note = (
            f"\n\n【最终收尾检查点 #{cp_num}】本轮已累计调用 {tool_count} 次工具，已到达本任务检查点上限。"
            f"请**停止继续重复检索**，直接用自然语言正常回复用户："
            f"完整汇总已查到的事实和可用链接/图片，坦诚说明未查到的内容及具体原因（如反爬限制、超时或暂未公开），"
            f"并给出用户接下来可以采取的实用建议。不要输出内部工具名或本检查点提示。"
        )

    # Copy last message content so we don't mutate caller state
    new_msgs = list(msgs)
    new_last = dict(last_msg)
    new_content = list(last_msg["content"])
    new_content.append({"type": "text", "text": note})
    new_last["content"] = new_content
    new_msgs[-1] = new_last
    adapted["messages"] = new_msgs


def _accumulate_usage(
    pctx: dict[str, Any],
    *,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    total_tokens: int | None = None,
) -> None:
    acc = pctx.setdefault("usage", {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0})
    if prompt_tokens:
        acc["prompt_tokens"] += prompt_tokens
    if completion_tokens:
        acc["completion_tokens"] += completion_tokens
    if total_tokens is not None and total_tokens > 0:
        acc["total_tokens"] += total_tokens
    else:
        acc["total_tokens"] = acc["prompt_tokens"] + acc["completion_tokens"]


def _stream_sse_proxy(
    *,
    upstream: str,
    adapted: dict[str, Any],
    headers: dict[str, str],
    on_sse_json: Any,
) -> StreamingResponse:
    async def _gen():
        buf = ""
        async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=15.0)) as client:
            async with client.stream("POST", upstream, json=adapted, headers=headers) as resp:
                async for chunk in resp.aiter_bytes():
                    yield chunk
                    try:
                        buf += chunk.decode("utf-8", errors="ignore")
                        while "\n" in buf:
                            line, buf = buf.split("\n", 1)
                            line = line.strip()
                            if line.startswith("data:") and line[5:].strip() not in ("", "[DONE]"):
                                on_sse_json(json.loads(line[5:].strip()))
                    except Exception:
                        pass

    return StreamingResponse(_gen(), media_type="text/event-stream")


def mount_llm_proxy_routes(app: FastAPI, kernel: AgentKernel) -> None:
    """Attach loopback-only OpenAI and Anthropic Messages LLM proxy endpoints."""

    @app.post("/internal/llm/{proxy_tok}/v1/chat/completions")
    async def internal_llm_proxy(request: Request, proxy_tok: str) -> Any:
        if not _is_direct_loopback(request):
            return JSONResponse({"ok": False, "error": "FORBIDDEN"}, status_code=403)
        body = await request.json()
        pctx = _resolve_proxy_context(kernel, body, proxy_tok)
        if not pctx:
            return JSONResponse({"ok": False, "error": "INVALID_PROXY_TOKEN"}, status_code=401)

        model_id = pctx.get("model_id") or body.get("model")
        adapted = kernel.models.apply_thinking_params(body, model_id, pctx.get("thinking_req"))
        model_vars = kernel.engine.load_model_env()
        base_url = (
            model_vars.get("DEEPSEEK_BASE_URL")
            or model_vars.get("OPENAI_BASE_URL")
            or "https://api.deepseek.com/v1"
        ).rstrip("/")
        api_key = model_vars.get("DEEPSEEK_API_KEY") or model_vars.get("OPENAI_API_KEY") or ""
        upstream = f"{base_url}/chat/completions" if not base_url.endswith("/chat/completions") else base_url
        headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

        def _on_openai_usage(obj: dict[str, Any]) -> None:
            u = obj.get("usage")
            if isinstance(u, dict) and (u.get("total_tokens") or u.get("prompt_tokens")):
                _accumulate_usage(
                    pctx,
                    prompt_tokens=int(u.get("prompt_tokens") or 0),
                    completion_tokens=int(u.get("completion_tokens") or 0),
                    total_tokens=int(u.get("total_tokens") or 0),
                )

        if adapted.get("stream"):
            adapted.setdefault("stream_options", {"include_usage": True})
            return _stream_sse_proxy(
                upstream=upstream,
                adapted=adapted,
                headers=headers,
                on_sse_json=_on_openai_usage,
            )

        async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=15.0)) as client:
            resp = await client.post(upstream, json=adapted, headers=headers)
            data = resp.json()
            if isinstance(data, dict):
                _on_openai_usage(data)
            return JSONResponse(data, status_code=resp.status_code)

    @app.post("/internal/llm/{proxy_tok}/v1/messages")
    async def internal_anthropic_messages_proxy(request: Request, proxy_tok: str) -> Any:
        if not _is_direct_loopback(request):
            return JSONResponse({"ok": False, "error": "FORBIDDEN"}, status_code=403)
        body = await request.json()
        pctx = _resolve_proxy_context(kernel, body, proxy_tok)
        if not pctx:
            return JSONResponse({"ok": False, "error": "INVALID_PROXY_TOKEN"}, status_code=401)

        model_id = pctx.get("model_id") or body.get("model")
        spec = kernel.models.get(model_id)
        adapted = dict(body)
        if model_id:
            adapted["model"] = spec.upstream_model or spec.id

        _inject_anthropic_reflection_checkpoint(adapted, pctx)

        treq = pctx.get("thinking_req")
        if isinstance(treq, dict) and spec.thinking.mode == "toggleable":
            if treq.get("enabled") is False:
                adapted["thinking"] = {"type": "disabled"}
            elif treq.get("enabled") is True and "thinking" not in adapted:
                adapted["thinking"] = {"type": "enabled", "budget_tokens": 4096}
        elif spec.thinking.mode == "none":
            adapted.pop("thinking", None)

        model_vars = kernel.engine.load_model_env()
        base_url = (
            model_vars.get("DEEPSEEK_BASE_URL")
            or model_vars.get("OPENAI_BASE_URL")
            or "https://api.deepseek.com/anthropic/v1"
        ).rstrip("/")
        api_key = model_vars.get("DEEPSEEK_API_KEY") or model_vars.get("OPENAI_API_KEY") or ""
        upstream = f"{base_url}/messages" if not base_url.endswith("/messages") else base_url

        headers: dict[str, str] = {"Content-Type": "application/json"}
        if api_key:
            headers["x-api-key"] = api_key
            headers["Authorization"] = f"Bearer {api_key}"
        for passthrough in ("anthropic-version", "anthropic-beta", "user-agent"):
            val = request.headers.get(passthrough)
            if val:
                headers[passthrough] = val

        def _on_anthropic_usage(obj: dict[str, Any]) -> None:
            u = None
            if isinstance(obj.get("usage"), dict):
                u = obj["usage"]
            elif isinstance(obj.get("message"), dict) and isinstance(obj["message"].get("usage"), dict):
                u = obj["message"]["usage"]
            if u:
                _accumulate_usage(
                    pctx,
                    prompt_tokens=int(u.get("input_tokens") or 0),
                    completion_tokens=int(u.get("output_tokens") or 0),
                )

        if adapted.get("stream"):
            return _stream_sse_proxy(
                upstream=upstream,
                adapted=adapted,
                headers=headers,
                on_sse_json=_on_anthropic_usage,
            )

        async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=15.0)) as client:
            resp = await client.post(upstream, json=adapted, headers=headers)
            data = resp.json()
            if isinstance(data, dict):
                _on_anthropic_usage(data)
            return JSONResponse(data, status_code=resp.status_code)
