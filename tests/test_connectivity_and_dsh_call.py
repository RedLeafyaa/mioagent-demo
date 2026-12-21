"""Live Internet Connectivity & Real DSH -> L2 MCP Tool-Calling Verification.

Tests:
  1. L2 `sys__curl` MCP over real JSON-RPC 2.0 stdio subprocess against multiple public sites
  2. L2 Browser Sandbox (`BrowserSandboxManager`) against multiple public sites + live CDP frames
  3. L1 DSH (`use_dsh=True`) actually loading L2's Cordis `- insert:` patch, discovering and
     calling `sys__curl` (`curl_fetch`) to fetch a real public URL, and streaming live deltas!
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from packages.l1_dsh_engine.engine import DshEngine
from packages.l2_agent_kernel.browser_sandbox import BrowserSandboxManager
from packages.l2_agent_kernel.mcp_projector import McpProjector
from packages.l2_agent_kernel.models import ModelRegistry
from packages.l2_agent_kernel.plugins import TenantContext
from packages.l2_agent_kernel.streaming import run_streaming_task


def test_sys_curl_stdio_rpc() -> None:
    print("=== 1. L2 sys__curl MCP (Real JSON-RPC 2.0 stdio) Multi-Site Connectivity ===")
    script = REPO_ROOT / "packages" / "l2_agent_kernel" / "mcp_curl_server.py"
    proc = subprocess.Popen(
        [sys.executable, str(script)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdin and proc.stdout

    def rpc(method: str, params: dict[str, Any] | None = None, req_id: int = 1) -> dict[str, Any]:
        payload = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}
        proc.stdin.write(json.dumps(payload) + "\n")
        proc.stdin.flush()
        line = proc.stdout.readline()
        return json.loads(line)

    try:
        init = rpc("initialize", {"protocolVersion": "2025-03-26"}, 1)
        tools = rpc("tools/list", {}, 2)["result"]["tools"]
        print(f"  MCP Server: {init['result']['serverInfo']} | Tools: {[t['name'] for t in tools]}")

        urls = [
            "https://example.com",
            "https://www.baidu.com",
            "https://cn.bing.com",
            "https://httpbin.org/get",
        ]
        for idx, url in enumerate(urls, start=10):
            t0 = time.monotonic()
            res = rpc("tools/call", {"name": "curl_fetch", "arguments": {"url": url, "maxChars": 800}}, idx)["result"]
            dt = time.monotonic() - t0
            is_err = res.get("isError", False)
            txt = (res.get("content") or [{}])[0].get("text", "")
            first_line = txt.splitlines()[1] if len(txt.splitlines()) > 1 else txt[:80]
            print(f"  [{'FAIL' if is_err else 'OK  '}] {url:26s} ({dt:.2f}s) -> {first_line[:75]}")
    finally:
        proc.terminate()
        proc.wait(timeout=5)


async def test_browser_sandbox_multi_site() -> None:
    print("\n=== 2. L2 Browser Sandbox (Headless Chrome + CDP) Multi-Site Connectivity ===")
    mgr = BrowserSandboxManager(max_sessions=2)
    sess = await mgr.create_session(owner_key="default:net_test", conversation_id="conv-net")
    try:
        for url in ("https://example.com", "https://www.baidu.com", "https://cn.bing.com"):
            t0 = time.monotonic()
            await mgr.navigate(sess.session_id, url)
            await asyncio.sleep(1.8)
            info = await mgr.extract_page_text(sess.session_id, max_chars=200)
            dt = time.monotonic() - t0
            has_frame = bool(sess.last_frame and len(sess.last_frame) > 16 and sess.last_frame[16:18] == b"\xff\xd8")
            print(
                f"  [{'OK  ' if info.get('title') else 'WARN'}] {url:24s} ({dt:.2f}s) "
                f"title={info.get('title')!r} | live_jpeg={has_frame} (seq={sess.seq})"
            )
    finally:
        await mgr.close_all()


async def test_real_dsh_calling_sys_curl() -> None:
    print("\n=== 3. L1 DSH Live Invocation of L2 sys__curl MCP (use_dsh=True) ===")
    engine = DshEngine(repo_root=REPO_ROOT)
    rt = engine.resolve_runtime()
    print(f"  DSH Runtime: bin={rt.bin_path} | version={rt.version} | exists={rt.exists}")
    if not rt.exists:
        print("  SKIP: DSH binary missing")
        return

    with tempfile.TemporaryDirectory() as tmp:
        projector = McpProjector(engine, curl_mcp_enabled=True, empty_sandbox_dir=Path(tmp) / "empty")
        registry = ModelRegistry()
        ctx = TenantContext(tenant_id="default", user_id="dsh_net_tester", conversation_id="conv-dsh-1")
        cancel_ev = asyncio.Event()

        tool_calls: list[dict[str, Any]] = []
        delta_count = 0
        final_text = ""

        async def on_event(ev: dict[str, Any]) -> None:
            nonlocal delta_count, final_text
            t = ev.get("type")
            if t == "chat.delta":
                delta_count += 1
            elif t == "task.step":
                tool_calls.append(ev)
                print(f"  [DSH STEP] status={ev.get('status')} tool={ev.get('tool')} summary={str(ev.get('summary') or '')[:90]}")
            elif t == "chat.message":
                final_text = str(ev.get("text") or "")

        t0 = time.monotonic()
        res = await run_streaming_task(
            engine=engine,
            projector=projector,
            registry=registry,
            ctx=ctx,
            task_id="task-dsh-net",
            prompt="請呼叫工具 curl_fetch 抓取 https://example.com 並用一句繁體中文回報該網頁的標題與用途（不要自己憑記憶回答，必須實際呼叫工具）。",
            system_parts=[],
            model_id="deepseek-v4.1-flash",
            thinking_req=None,
            l3_mcps=[],
            emit=on_event,
            cancel_event=cancel_ev,
            use_dsh=True,
        )
        dt = time.monotonic() - t0
        print(f"  DSH Result: ok={res.get('ok')} elapsed={dt:.2f}s | live_deltas={delta_count} | tool_steps={len(tool_calls)}")
        print(f"  DSH Final Answer: {final_text[:200]!r}")


if __name__ == "__main__":
    test_sys_curl_stdio_rpc()
    asyncio.run(test_browser_sandbox_multi_site())
    asyncio.run(test_real_dsh_calling_sys_curl())
