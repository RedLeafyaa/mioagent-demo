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
    return kernel._proxy_contexts.get(resolved_tok)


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
