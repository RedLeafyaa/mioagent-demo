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
import os
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

from packages.l1_dsh_engine.engine import DshEngine
from packages.l2_agent_kernel.mcp_projector import McpProjector, McpServerSpec
from packages.l2_agent_kernel.models import ModelRegistry, stream_openai_compatible_chat
from packages.l2_agent_kernel.plugins import TenantContext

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
        await emit(
            {
                "type": "chat.message",
                "role": "agent",
                "taskId": task_id,
                "messageId": message_id,
                "text": "尚未設定模型 API Key（請檢查 `dsh-standalone/config/model.env`）。",
                "stream": "snapshot",
                "ts": int(time.time() * 1000),
            }
        )
        await emit({"type": "agent.phase", "taskId": task_id, "phase": "error", "final": True, "ts": int(time.time() * 1000)})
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
                await emit(
                    {
                        "type": "chat.message",
                        "role": "agent",
                        "taskId": task_id,
                        "messageId": message_id,
                        "text": f"**Error:** {err_msg}",
                        "stream": "snapshot",
                        "ts": int(time.time() * 1000),
                    }
                )
                await emit({"type": "agent.phase", "taskId": task_id, "phase": "error", "final": True, "ts": int(time.time() * 1000)})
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
        await emit(
            {
                "type": "chat.message",
                "role": "agent",
                "taskId": task_id,
                "messageId": message_id,
                "text": f"**Error:** {exc}",
                "stream": "snapshot",
                "ts": int(time.time() * 1000),
            }
        )
        await emit({"type": "agent.phase", "taskId": task_id, "phase": "error", "final": True, "ts": int(time.time() * 1000)})
        return {"ok": False, "error": str(exc), "durationMs": int((time.monotonic() - started) * 1000)}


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
    runtime_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Spawn L1 DSH with V109 stream bridge + ephemeral MCP patch; read NDJSON line-by-line."""
    rt = engine.resolve_runtime()
    ws_dir = engine.ensure_workspace(ctx.tenant_id, ctx.user_id, ctx.conversation_id)
    ephemeral_files: list[Path] = []
    patch_args: list[str] = []

    try:
        bridge_patch = engine.build_stream_bridge_patch()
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
        full_prompt = "\n\n".join(prompt_sections)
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

        final_text = ""
        got_final = False
        final_error: str | None = None
        dsh_usage: dict[str, int] = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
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

            etype = ev.get("type")
            if etype == "status":
                u = ev.get("usage")
                if isinstance(u, dict):
                    dsh_usage["prompt_tokens"] += int(u.get("inputTokens") or u.get("prompt_tokens") or 0)
                    dsh_usage["completion_tokens"] += int(u.get("outputTokens") or u.get("completion_tokens") or 0)
                    dsh_usage["total_tokens"] += int(u.get("totalTokens") or u.get("total_tokens") or 0)
            elif etype == "text" and ev.get("delta") is True:
                await coalescer.push_text(str(ev.get("text") or ""))
            elif etype == "thinking" and ev.get("delta") is True:
                await coalescer.push_thinking(str(ev.get("text") or ""))
            elif etype == "text":
                await coalescer.flush()
                final_text = str(ev.get("text") or "")
                await emit(
                    {
                        "type": "chat.message",
                        "role": "agent",
                        "taskId": task_id,
                        "messageId": message_id,
                        "text": final_text,
                        "stream": "snapshot",
                        "ts": int(time.time() * 1000),
                    }
                )
            elif etype == "tool_call":
                await coalescer.flush()
                await emit(
                    {
                        "type": "task.step",
                        "taskId": task_id,
                        "stepId": ev.get("callId") or f"step-{int(time.time()*1000)}",
                        "title": str(ev.get("tool") or "tool"),
                        "status": "running",
                        "detail": json.dumps(ev.get("input") or {}, ensure_ascii=False)[:1000],
                        "ts": int(time.time() * 1000),
                    }
                )
            elif etype == "tool_result":
                await coalescer.flush()
                await emit(
                    {
                        "type": "task.step",
                        "taskId": task_id,
                        "stepId": ev.get("callId") or f"step-{int(time.time()*1000)}",
                        "title": "tool result",
                        "status": "error" if ev.get("error") else "done",
                        "detail": str(ev.get("error") or ev.get("result") or "")[:1000],
                        "ts": int(time.time() * 1000),
                    }
                )
            elif etype == "final":
                got_final = True
                await coalescer.flush()
                reason = ev.get("reason")
                if isinstance(reason, dict) and reason.get("kind") == "error":
                    err_obj = reason.get("error")
                    final_error = str(err_obj.get("message") if isinstance(err_obj, dict) else err_obj or "DSH_ERROR")
                if ev.get("text"):
                    final_text = str(ev["text"])
                    await emit(
                        {
                            "type": "chat.message",
                            "role": "agent",
                            "taskId": task_id,
                            "messageId": message_id,
                            "text": final_text,
                            "stream": "snapshot",
                            "ts": int(time.time() * 1000),
                        }
                    )
                break

        if proc.returncode is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=1.0 if got_final else 10.0)
            except asyncio.TimeoutError:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    proc.kill()
        await coalescer.flush()
        ok = (not final_error) and (got_final or proc.returncode == 0)
        await emit(
            {
                "type": "agent.phase",
                "taskId": task_id,
                "phase": "done" if ok else "error",
                "final": True,
                "ts": int(time.time() * 1000),
            }
        )
        return {
            "ok": ok,
            "finalText": final_text,
            "error": final_error,
            "usage": dsh_usage if dsh_usage["total_tokens"] > 0 else {},
            "durationMs": int((time.monotonic() - started) * 1000),
        }
    finally:
        for p in ephemeral_files:
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
