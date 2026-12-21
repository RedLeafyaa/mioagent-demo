"""Real Headless Chrome Interactive E2E Verification of Auth Gate, Guest IP Mode,
Quota Ring, Account Register/Login/Logout, and Live UI Chat Streaming."""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import httpx
import websockets

REPO_ROOT = Path(__file__).resolve().parents[1]
CHROME_BIN = Path("/home/aoi/chrome-install/opt/google/chrome/chrome")


async def run_e2e() -> None:
    port = 18808
    cdp_port = 19231
    with tempfile.TemporaryDirectory() as tmp:
        server = subprocess.Popen(
            [sys.executable, str(REPO_ROOT / "boot.py"), "--layer=l4", f"--port={port}", f"--data-dir={tmp}"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        chrome = None
        try:
            base = f"http://127.0.0.1:{port}"
            async with httpx.AsyncClient(timeout=5.0) as client:
                for _ in range(40):
                    try:
                        if (await client.get(f"{base}/api/mirror/health")).status_code == 200:
                            break
                    except Exception:
                        pass
                    await asyncio.sleep(0.2)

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
                        f"{base}/",
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                ws_url = None
                async with httpx.AsyncClient(timeout=2.0) as client:
                    for _ in range(30):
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
                        await asyncio.sleep(0.15)
                assert ws_url, "CDP not ready"

                http_errors: list[tuple[int, str]] = []
                js_errors: list[str] = []

                async with websockets.connect(ws_url, max_size=4 * 1024 * 1024) as ws:
                    cid = 0

                    async def call(method: str, params: dict | None = None) -> dict:
                        nonlocal cid
                        cid += 1
                        my_id = cid
                        await ws.send(json.dumps({"id": my_id, "method": method, "params": params or {}}))
                        while True:
                            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=15.0))
                            if msg.get("id") == my_id:
                                return msg.get("result") or {}
                            m = msg.get("method")
                            p = msg.get("params") or {}
                            if m == "Network.responseReceived":
                                resp = p.get("response") or {}
                                st = int(resp.get("status") or 0)
                                if st >= 400:
                                    http_errors.append((st, str(resp.get("url") or "")))
                            elif m == "Runtime.exceptionThrown":
                                js_errors.append(str(((p.get("exceptionDetails") or {}).get("exception") or {}).get("description") or p))
                            elif m == "Runtime.consoleAPICalled" and p.get("type") == "error":
                                js_errors.append(" ".join(str(a.get("value") or a.get("description") or "") for a in p.get("args") or []))

                    async def eval_js(expr: str) -> object:
                        res = await call("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True})
                        val = (res.get("result") or {}).get("value")
                        return json.loads(val) if isinstance(val, str) and val.startswith(("{", "[")) else val

                    await call("Network.enable")
                    await call("Runtime.enable")
                    await call("Page.enable")
                    await call("Page.reload", {"ignoreCache": True})
                    await asyncio.sleep(1.5)

                    # FLOW 1: First-visit Auth Gate Modal appears automatically AND blocks Escape bypass
                    await eval_js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 'esc'")
                    await asyncio.sleep(0.2)
                    f1 = await eval_js("""JSON.stringify({
                        hasAuthGate: !!document.querySelector('.auth-gate-box'),
                        hasGuestBtn: !!document.querySelector('.auth-guest-btn'),
                        hasCloseX: !!document.querySelector('.modal-head .icon-btn'),
                        guestText: (document.querySelector('.auth-guest-title')?.textContent || '').trim(),
                        modalTitle: (document.querySelector('.modal-title, .modal-head')?.textContent || '').trim()
                    })""")
                    print("FLOW 1 (Blocking Auth Gate after Escape):", f1)
                    assert f1["hasAuthGate"] and f1["hasGuestBtn"] and not f1["hasCloseX"], f"Auth gate bypassable: {f1}"

                    # FLOW 2: Click 免帳號使用 -> modal closes -> reload -> stays authenticated (NO popup!)
                    await eval_js("document.querySelector('.auth-guest-btn').click(); 'clicked'")
                    await asyncio.sleep(1.0)
                    f2a = await eval_js("""JSON.stringify({
                        gateStillOpen: !!document.querySelector('.auth-gate-box'),
                        accountName: (document.querySelector('.account-name')?.textContent || '').trim()
                    })""")
                    print("FLOW 2a (After Guest Click):", f2a)
                    assert not f2a["gateStillOpen"] and f2a["accountName"].startswith("guest_"), f2a

                    await call("Page.reload", {"ignoreCache": True})
                    await asyncio.sleep(1.5)
                    f2b = await eval_js("""JSON.stringify({
                        gateReopened: !!document.querySelector('.auth-gate-box'),
                        accountName: (document.querySelector('.account-name')?.textContent || '').trim()
                    })""")
                    print("FLOW 2b (After Reload as Guest):", f2b)
                    assert not f2b["gateReopened"] and f2b["accountName"].startswith("guest_"), f2b

                    # FLOW 3: Open Settings -> verify Claude-style Circular Quota Ring (100%)
                    await eval_js("document.querySelector('.account-btn').click(); 'opened'")
                    await asyncio.sleep(0.8)
                    f3 = await eval_js("""JSON.stringify({
                        hasQuotaRing: !!document.querySelector('.quota-ring-svg'),
                        ringLabel: (document.querySelector('.quota-ring-label')?.textContent || '').trim(),
                        badgeText: (document.querySelector('.quota-badge')?.textContent || '').trim(),
                        bodyText: (document.querySelector('.modal-body')?.textContent || '').slice(0, 260)
                    })""")
                    print("FLOW 3 (Settings + Quota Ring):", f3)
                    assert f3["hasQuotaRing"] and f3["ringLabel"] == "100%", f3

                    # FLOW 4: Upgrade to Account (Register 'alice') -> Reload -> Verify logged in -> Logout
                    await eval_js("""(() => {
                        const btns = Array.from(document.querySelectorAll('.modal-body button'));
                        const b = btns.find(x => (x.textContent || '').includes('登入 / 註冊'));
                        if (b) b.click();
                        return !!b;
                    })()""")
                    await asyncio.sleep(0.5)
                    await eval_js("""(() => {
                        const btns = Array.from(document.querySelectorAll('.auth-tabs button'));
                        const regTab = btns.find(x => (x.textContent || '').includes('註冊'));
                        if (regTab) regTab.click();
                        return !!regTab;
                    })()""")
                    await asyncio.sleep(0.3)
                    await eval_js("""(() => {
                        const ins = document.querySelectorAll('.auth-gate-box input');
                        ins[0].value = 'alice';
                        ins[1].value = 'AlicePass123';
                        const submit = document.querySelector('.auth-gate-box .btn-primary:not(.btn-sm)');
                        if (submit) submit.click();
                        return !!submit;
                    })()""")
                    await asyncio.sleep(1.0)
                    f4a = await eval_js("""JSON.stringify({
                        gateOpen: !!document.querySelector('.auth-gate-box'),
                        accountName: (document.querySelector('.account-name')?.textContent || '').trim()
                    })""")
                    print("FLOW 4a (After Register alice):", f4a)
                    assert not f4a["gateOpen"] and f4a["accountName"] == "alice", f4a

                    # Open Settings as alice -> verify 退出登入 button -> click it -> verify Auth Gate returns
                    await eval_js("document.querySelector('.account-btn').click(); 'opened'")
                    await asyncio.sleep(0.6)
                    f4b = await eval_js("""(() => {
                        const btns = Array.from(document.querySelectorAll('.modal-body button'));
                        const lo = btns.find(x => (x.textContent || '').includes('退出登入'));
                        if (lo) lo.click();
                        return !!lo;
                    })()""")
                    await asyncio.sleep(0.8)
                    f4c = await eval_js("""JSON.stringify({
                        hadLogoutBtn: """ + ("true" if f4b else "false") + """,
                        gateReturnedAfterLogout: !!document.querySelector('.auth-gate-box')
                    })""")
                    print("FLOW 4b (After Logout):", f4c)
                    assert f4c["hadLogoutBtn"] and f4c["gateReturnedAfterLogout"], f4c

                    # FLOW 5: Login back as alice -> Send real chat -> Verify streaming answer renders & quota updates
                    await eval_js("""(() => {
                        const ins = document.querySelectorAll('.auth-gate-box input');
                        ins[0].value = 'alice';
                        ins[1].value = 'AlicePass123';
                        const submit = document.querySelector('.auth-gate-box .btn-primary:not(.btn-sm)');
                        if (submit) submit.click();
                        return !!submit;
                    })()""")
                    await asyncio.sleep(1.0)
                    await eval_js("""(() => {
                        const ta = document.querySelector('textarea');
                        ta.value = '請用一句繁體中文說你好';
                        ta.dispatchEvent(new Event('input', { bubbles: true }));
                        const sendBtn = document.querySelector('.btn-send');
                        if (sendBtn) sendBtn.click();
                        return !!sendBtn;
                    })()""")
                    await asyncio.sleep(7.0)
                    f5 = await eval_js("""JSON.stringify({
                        msgRows: document.querySelectorAll('.msg-row').length,
                        bubbles: Array.from(document.querySelectorAll('.msg-bubble')).map(b => (b.textContent || '').trim().slice(0, 60))
                    })""")
                    print("FLOW 5 (Live UI Chat as alice):", f5)
                    assert f5["msgRows"] >= 2 and any(len(b) > 2 for b in f5["bubbles"][1:]), f"Chat did not stream reply: {f5}"

                    # FLOW 6: Open Settings after real chat -> verify quota records task & equivalent tokens while ring stays 100%
                    await eval_js("document.querySelector('.account-btn').click(); 'opened'")
                    await asyncio.sleep(0.8)
                    f6 = await eval_js("""JSON.stringify({
                        ringLabel: (document.querySelector('.quota-ring-label')?.textContent || '').trim(),
                        quotaText: (document.querySelector('.quota-card')?.textContent || '').trim()
                    })""")
                    print("FLOW 6 (Quota Ring after real chat):", f6)
                    assert f6["ringLabel"] == "100%" and "共 1 次任務" in f6["quotaText"], f6

                    print("HTTP_4XX_5XX:", len(http_errors), http_errors)
                    print("JS_ERRORS:", len(js_errors), js_errors[:5])
                    assert len(http_errors) == 0, f"Unexpected HTTP errors: {http_errors}"
                    assert len(js_errors) == 0, f"Unexpected JS errors: {js_errors}"
                    print("ALL_BROWSER_UI_E2E_PASSED")
        finally:
            if chrome and chrome.poll() is None:
                chrome.terminate()
                try:
                    chrome.wait(timeout=5)
                except Exception:
                    chrome.kill()
            server.terminate()
            try:
                server.wait(timeout=5)
            except Exception:
                server.kill()


if __name__ == "__main__":
    asyncio.run(run_e2e())
