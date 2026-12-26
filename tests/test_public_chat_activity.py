#!/usr/bin/env python3
"""Headless Chrome CDP E2E test focused on Chat (对话) and Activity (动态)
directly against the live public HTTPS URL https://agentdemo.mioai.cloud/.
"""
from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx
import websockets

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))
from packages.l2_agent_kernel.browser_sandbox import find_chrome_binary

CHROME_BIN = Path(find_chrome_binary() or "/usr/bin/google-chrome")
TARGET_URL = sys.argv[1] if len(sys.argv) > 1 else "https://agentdemo.mioai.cloud/"


async def run() -> None:
    cdp_port = 19244
    with tempfile.TemporaryDirectory() as prof:
        chrome = subprocess.Popen(
            [
                str(CHROME_BIN),
                "--headless=new",
                "--no-sandbox",
                "--disable-gpu",
                "--disable-dev-shm-usage",
                "--window-size=1440,900",
                f"--user-data-dir={prof}",
                f"--remote-debugging-port={cdp_port}",
                TARGET_URL,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            ws_url = None
            async with httpx.AsyncClient(timeout=2.0) as client:
                for _ in range(40):
                    try:
                        r = await client.get(f"http://127.0.0.1:{cdp_port}/json/list")
                        for t in r.json():
                            if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                                ws_url = t["webSocketDebuggerUrl"]
                                break
                        if ws_url:
                            break
                    except Exception:
                        pass
                    await asyncio.sleep(0.2)
            assert ws_url, "CDP not ready"

            msg_id = 0
            pending: dict[int, asyncio.Future] = {}
            http_errors: list[tuple[int, str]] = []
            js_errors: list[str] = []
            ws_events: list[str] = []
            sse_urls: list[str] = []

            async with websockets.connect(ws_url, max_size=4 * 1024 * 1024) as ws:
                async def reader() -> None:
                    async for raw in ws:
                        data = json.loads(raw)
                        if "id" in data and data["id"] in pending:
                            pending.pop(data["id"]).set_result(data)
                        elif data.get("method") == "Network.responseReceived":
                            resp = data["params"]["response"]
                            status = resp.get("status", 0)
                            url = resp.get("url", "")
                            if "/control/events" in url:
                                sse_urls.append(f"{status} {url[:90]}")
                            if status >= 400 and "favicon" not in url:
                                http_errors.append((status, url))
                        elif data.get("method") == "Network.webSocketCreated":
                            ws_events.append(f"OPEN:{data['params'].get('url','')[:80]}")
                        elif data.get("method") == "Network.webSocketClosed":
                            ws_events.append("CLOSED")
                        elif data.get("method") == "Runtime.exceptionThrown":
                            desc = data["params"]["exceptionDetails"].get("exception", {}).get("description") or data["params"]["exceptionDetails"].get("text", "")
                            js_errors.append(str(desc)[:200])

                rtask = asyncio.create_task(reader())

                async def cdp(method: str, params: dict | None = None) -> dict:
                    nonlocal msg_id
                    msg_id += 1
                    mid = msg_id
                    fut = asyncio.get_running_loop().create_future()
                    pending[mid] = fut
                    await ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
                    return await asyncio.wait_for(fut, timeout=20.0)

                async def eval_js(expr: str):
                    res = await cdp("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True})
                    return res.get("result", {}).get("result", {}).get("value")

                await cdp("Network.enable")
                await cdp("Runtime.enable")
                await asyncio.sleep(3.0)

                # 1. Inspect assets & Auth Gate
                meta = await eval_js("""(() => {
                    const css = [...document.querySelectorAll('link[rel=stylesheet]')].map(l => l.getAttribute('href'));
                    const js = [...document.querySelectorAll('script[src]')].map(s => s.getAttribute('src'));
                    const guest = document.querySelector('.auth-guest-btn');
                    const rect = guest ? guest.getBoundingClientRect() : null;
                    const sub = guest ? guest.querySelector('.auth-guest-sub')?.getBoundingClientRect() : null;
                    return {
                        url: location.href,
                        css,
                        js,
                        hasGuestBtn: !!guest,
                        guestHeight: rect ? Math.round(rect.height) : 0,
                        subClipsBottom: (rect && sub) ? (sub.bottom > rect.bottom - 2) : null,
                    };
                })()""")
                print("1_ASSETS_AND_GATE:", json.dumps(meta, ensure_ascii=False))

                # Click guest button if gate shown
                await eval_js("document.querySelector('.auth-guest-btn')?.click()")
                await asyncio.sleep(1.5)

                # Switch to zh-CN if available
                await eval_js("""(() => {
                    const btns = [...document.querySelectorAll('button')];
                    const sc = btns.find(b => (b.textContent || '').trim() === '简' || (b.textContent || '').trim() === '简体');
                    if (sc) sc.click();
                })()""")
                await asyncio.sleep(0.5)

                # Check thinking button text + open Inspector 'live' (动态) tab
                ui_state = await eval_js("""(() => {
                    const pills = [...document.querySelectorAll('.tool-pill, button')].map(b => (b.textContent || '').trim()).filter(t => t.includes('思考') || t.includes('Thinking'));
                    const liveToggle = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('面板') || (b.textContent || '').includes('Panel') || (b.getAttribute('aria-label') || '').includes('inspector'));
                    if (liveToggle) liveToggle.click();
                    return { thinkingLabels: pills, clickedPanel: !!liveToggle };
                })()""")
                await asyncio.sleep(0.5)
                print("2_UI_LANG_AND_PANEL:", json.dumps(ui_state, ensure_ascii=False))

                # Ensure '动态' / 'Live' inspector tab is active
                await eval_js("""(() => {
                    const tab = [...document.querySelectorAll('.inspector-tab, button')].find(b => ['动态', '動態', 'Live', 'Activity'].includes((b.textContent || '').trim()));
                    if (tab) tab.click();
                })()""")
                await asyncio.sleep(0.5)

                # 3. Set persona & memory via UI API client with current session token
                await eval_js("""(async () => {
                    const tok = sessionStorage.getItem('muse.mirror.sessionToken.v1') || localStorage.getItem('muse.mirror.sessionToken.v1') || '';
                    const hdr = { 'Content-Type': 'application/json' };
                    if (tok) hdr['X-Session-Token'] = tok;
                    await fetch('/api/mirror/identity', { method: 'PUT', headers: hdr, body: JSON.stringify({ displayName: '小喵', soul: '你是专属测试助手小喵，每次回复结尾必须加上【喵爪认证】' }) });
                    await fetch('/api/mirror/memory/items', { method: 'POST', headers: hdr, body: JSON.stringify({ text: '我的测试暗号是：蓝莓芝士2026' }) });
                })()""")

                # Helper to send a chat message via real UI composer
                async def send_and_watch(prompt: str, max_wait_s: int = 55) -> dict:
                    await eval_js(f"""(() => {{
                        const ta = document.querySelector('textarea');
                        if (!ta) return false;
                        ta.value = {json.dumps(prompt, ensure_ascii=False)};
                        ta.dispatchEvent(new Event('input', {{ bubbles: true }}));
                        const send = document.querySelector('.composer-send, button[type=submit]');
                        if (send) send.click();
                        else ta.dispatchEvent(new KeyboardEvent('keydown', {{ key: 'Enter', bubbles: true }}));
                        return true;
                    }})()""")
                    t0 = time.monotonic()
                    saw_running = False
                    final_snap = {}
                    while time.monotonic() - t0 < max_wait_s:
                        await asyncio.sleep(1.5)
                        snap = await eval_js("""(() => {
                            const status = document.querySelector('.topbar-status, .status-pill, [class*=status]')?.textContent?.trim() || '';
                            const sendBtn = document.querySelector('.composer-send')?.textContent?.trim() || '';
                            const msgs = [...document.querySelectorAll('.msg, .message, [class*=msg-row]')].map(m => m.innerText.trim().slice(0, 300));
                            const insp = document.querySelector('.inspector, aside.inspector, [class*=inspector]')?.innerText?.trim().slice(0, 500) || '';
                            return { status, sendBtn, msgCount: msgs.length, lastMsg: msgs[msgs.length - 1] || '', inspector: insp };
                        })()""")
                        if '执行' in (snap.get('status') or '') or '停止' in (snap.get('sendBtn') or '') or 'running' in (snap.get('inspector') or ''):
                            saw_running = True
                        if saw_running and '执行' not in (snap.get('status') or '') and '停止' not in (snap.get('sendBtn') or ''):
                            final_snap = snap
                            break
                        final_snap = snap
                    final_snap["elapsed_s"] = round(time.monotonic() - t0, 1)
                    final_snap["saw_running"] = saw_running
                    return final_snap

                # 4. Turn 1: Persona + cross-session memory recall
                r1 = await send_and_watch("请告诉我我的测试暗号是什么？", max_wait_s=45)
                print("3_CHAT_TURN1:", json.dumps(r1, ensure_ascii=False))

                # 5. Turn 2: MCP live fetch https://example.com
                r2 = await send_and_watch("请用工具访问 https://example.com 并告诉我页面标题", max_wait_s=55)
                print("4_CHAT_TURN2_MCP:", json.dumps(r2, ensure_ascii=False))

                print("5_NETWORK_SUMMARY:", json.dumps({"ws_events": ws_events[:6], "sse_urls": sse_urls[:4], "http_errors": http_errors[:10], "js_errors": js_errors[:10]}, ensure_ascii=False))
                rtask.cancel()
        finally:
            chrome.terminate()
            try:
                chrome.wait(timeout=5)
            except Exception:
                chrome.kill()


if __name__ == "__main__":
    asyncio.run(run())
