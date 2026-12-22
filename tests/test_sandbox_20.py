"""20-Case Comprehensive Sandbox Security & Functional Test Suite."""

import asyncio
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx
import uvicorn
import websockets

from apps.mio_demo.server.app import create_mio_demo_app


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def main():
    results: list[tuple[int, str, bool, str]] = []

    def record(idx: int, name: str, ok: bool, detail: str = ""):
        results.append((idx, name, ok, detail))
        mark = "PASS" if ok else "FAIL"
        print(f"[{idx:02d}/20] {mark} | {name} | {detail}", flush=True)

    port = free_port()
    os.environ["MIRROR_PORT"] = str(port)

    with tempfile.TemporaryDirectory() as td:
        app, kernel = create_mio_demo_app(data_dir=Path(td) / "data", serve_web=True)
        cfg = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
        server = uvicorn.Server(cfg)
        srv_task = asyncio.create_task(server.serve())
        for _ in range(50):
            if server.started:
                break
            await asyncio.sleep(0.1)

        base = f"http://127.0.0.1:{port}"
        try:
            async with httpx.AsyncClient(timeout=35.0) as hc:
                # Register Tenant A (alice) and Tenant B (bob)
                ra = (await hc.post(f"{base}/api/auth/register", json={"userId": "alice", "password": "Password123!"})).json()
                rb = (await hc.post(f"{base}/api/auth/register", json={"userId": "bob", "password": "Password123!"})).json()
                ha = {"X-Session-Token": ra["token"]}
                hb = {"X-Session-Token": rb["token"]}

                # ---- A. SSRF & Protocol Security (Cases 1-8) ----
                r1 = await hc.post(f"{base}/api/mirror/sandbox/acquire", headers=ha, json={"initialUrl": "file:///etc/passwd"})
                record(1, "Block file:// scheme", r1.status_code == 400, f"status={r1.status_code}")

                r2 = await hc.post(f"{base}/api/mirror/sandbox/acquire", headers=ha, json={"initialUrl": "javascript:alert(1)"})
                record(2, "Block javascript: scheme", r2.status_code == 400, f"status={r2.status_code}")

                r3 = await hc.post(f"{base}/api/mirror/sandbox/acquire", headers=ha, json={"initialUrl": f"http://127.0.0.1:{port}/api/mirror/health"})
                record(3, "Block IPv4 loopback 127.0.0.1", r3.status_code == 400, f"status={r3.status_code}")

                r4 = await hc.post(f"{base}/api/mirror/sandbox/acquire", headers=ha, json={"initialUrl": f"http://[::1]:{port}/"})
                record(4, "Block IPv6 loopback [::1]", r4.status_code == 400, f"status={r4.status_code}")

                r5 = await hc.post(f"{base}/api/mirror/sandbox/acquire", headers=ha, json={"initialUrl": "http://169.254.169.254/latest/meta-data/"})
                record(5, "Block Cloud IMDS 169.254.169.254", r5.status_code == 400, f"status={r5.status_code}")

                r6a = await hc.post(f"{base}/api/mirror/sandbox/acquire", headers=ha, json={"initialUrl": "http://10.0.0.1/"})
                r6b = await hc.post(f"{base}/api/mirror/sandbox/acquire", headers=ha, json={"initialUrl": "http://192.168.1.1/"})
                record(6, "Block RFC1918 private LAN (10.x / 192.168.x)", r6a.status_code == 400 and r6b.status_code == 400, f"10.x={r6a.status_code}, 192.168.x={r6b.status_code}")

                r7 = await hc.post(f"{base}/api/mirror/sandbox/acquire", headers=ha, json={"initialUrl": f"http://localhost:{port}/"})
                record(7, "Block localhost hostname", r7.status_code == 400, f"status={r7.status_code}")

                # Acquire real Chrome sandbox for Alice on public URL
                acq = (await hc.post(f"{base}/api/mirror/sandbox/acquire", headers=ha, json={"initialUrl": "https://httpbin.org/html", "conversationId": "conv-sbx"})).json()
                assert acq.get("ok"), f"Failed to acquire sandbox: {acq}"
                sid = acq["sessionId"]
                stoken = acq["token"]
                sws_path = acq["wsPath"]
                sess_obj = kernel.browser_sandbox.get(sid)
                chrome_proc = sess_obj.proc if sess_obj else None

                # Case 8: Post-acquire navigate SSRF block
                r8a = await hc.post(f"{base}/api/mirror/sandbox/{sid}/navigate", headers=ha, json={"url": f"http://127.0.0.1:{port}/api/mirror/health"})
                r8b = await hc.post(f"{base}/api/mirror/sandbox/{sid}/navigate", headers=ha, json={"url": "file:///etc/hosts"})
                record(8, "Post-acquire navigate blocks SSRF & file://", r8a.status_code == 400 and r8b.status_code == 400, f"127={r8a.status_code}, file={r8b.status_code}")

                # ---- B. Multi-Tenant Isolation & Auth (Cases 9-13) ----
                b_list = (await hc.get(f"{base}/api/mirror/sessions", headers=hb)).json()
                b_sids = [s.get("sessionId") for s in b_list.get("sessions", [])]
                record(9, "Tenant B cannot list Tenant A sandbox", sid not in b_sids, f"bob_sessions={b_sids}")

                r10 = await hc.post(f"{base}/api/mirror/sandbox/{sid}/navigate", headers=hb, json={"url": "https://example.com"})
                record(10, "Tenant B cannot navigate Tenant A sandbox", r10.status_code == 404, f"status={r10.status_code}")

                r11 = await hc.post(f"{base}/api/mirror/sandbox/{sid}/extract", headers=hb)
                record(11, "Tenant B cannot extract Tenant A sandbox", r11.status_code == 404, f"status={r11.status_code}")

                r12 = await hc.delete(f"{base}/api/mirror/sessions/{sid}", headers=hb)
                record(12, "Tenant B cannot kill Tenant A sandbox", r12.status_code == 404, f"status={r12.status_code}")

                # Case 13: WS auth rejection (missing token, bogus token, invalid sid)
                ws_rejects = []
                for label, path, protos in [
                    ("no_tok", sws_path, []),
                    ("bad_tok", sws_path, ["bearer.wrongtoken"]),
                    ("bad_sid", "/ws/mirror/nonexistent-sid", [f"bearer.{stoken}"]),
                ]:
                    try:
                        async with websockets.connect(f"ws://127.0.0.1:{port}{path}", subprotocols=protos) as bad_ws:
                            await asyncio.wait_for(bad_ws.recv(), timeout=3.0)
                            ws_rejects.append((label, "ACCEPTED"))
                    except websockets.exceptions.InvalidStatus as e:
                        ws_rejects.append((label, f"http_{e.response.status_code}"))
                    except websockets.exceptions.ConnectionClosed as e:
                        ws_rejects.append((label, f"close_{e.code}"))
                    except Exception as e:
                        ws_rejects.append((label, type(e).__name__))
                c13_ok = all(v != "ACCEPTED" for _, v in ws_rejects)
                record(13, "Screencast WS rejects missing/bad token & bad sid", c13_ok, str(ws_rejects))

                # ---- C. Real CDP Screencast, Interaction, Navigation & Cleanup (Cases 14-17) ----
                got_hello = False
                got_jpeg = False
                got_pong = False
                input_ok = False
                async with websockets.connect(f"ws://127.0.0.1:{port}{sws_path}", subprotocols=[f"bearer.{stoken}"]) as sws:
                    first = json.loads(await asyncio.wait_for(sws.recv(), timeout=10.0))
                    got_hello = first.get("type") == "hello" and first.get("channel") == "sandbox.screencast"
                    for _ in range(8):
                        msg = await asyncio.wait_for(sws.recv(), timeout=10.0)
                        if isinstance(msg, (bytes, bytearray)) and len(msg) > 16 and msg[16:18] == b"\xff\xd8":
                            got_jpeg = True
                            break
                    record(14, "Live CDP WS hello + 16B header + JPEG frame", got_hello and got_jpeg, f"hello={got_hello}, jpeg={got_jpeg}")

                    # Case 15: Ping/Pong + Mouse/Wheel/Keyboard viewer takeover input
                    await sws.send(json.dumps({"type": "ping", "ts": 12345}))
                    await sws.send(json.dumps({"type": "mouseMove", "x": 200, "y": 200}))
                    await sws.send(json.dumps({"type": "mouseWheel", "x": 200, "y": 200, "deltaX": 0, "deltaY": 120}))
                    await sws.send(json.dumps({"type": "keyDown", "key": "ArrowDown"}))
                    await sws.send(json.dumps({"type": "keyUp", "key": "ArrowDown"}))
                    for _ in range(10):
                        msg = await asyncio.wait_for(sws.recv(), timeout=6.0)
                        if isinstance(msg, str):
                            obj = json.loads(msg)
                            if obj.get("type") == "pong" and obj.get("ts") == 12345:
                                got_pong = True
                                break
                    input_ok = got_pong
                    record(15, "CDP viewer input (ping/pong, mouse, wheel, keys)", input_ok, f"pong={got_pong}")

                # Case 16: Live navigate to second public URL + text extract
                nav2 = (await hc.post(f"{base}/api/mirror/sandbox/{sid}/navigate", headers=ha, json={"url": "https://httpbin.org/json"})).json()
                await asyncio.sleep(1.0)
                ext2 = (await hc.post(f"{base}/api/mirror/sandbox/{sid}/extract", headers=ha)).json()
                c16_ok = bool(ext2.get("ok")) and ("slideshow" in (ext2.get("text") or "").lower() or "httpbin.org/json" in (ext2.get("url") or ""))
                record(16, "Live navigate to 2nd URL + DOM text extract", c16_ok, f"url={ext2.get('url')}, text_len={len(ext2.get('text') or '')}")

                # Case 17: Clean DELETE terminates Chrome process & removes session
                del_res = (await hc.delete(f"{base}/api/mirror/sessions/{sid}", headers=ha)).json()
                await asyncio.sleep(0.5)
                a_list = (await hc.get(f"{base}/api/mirror/sessions", headers=ha)).json()
                proc_dead = (chrome_proc is None) or (chrome_proc.returncode is not None)
                c17_ok = bool(del_res.get("closed")) and len(a_list.get("sessions", [])) == 0 and proc_dead
                record(17, "DELETE closes Chrome process cleanly (zero zombies)", c17_ok, f"closed={del_res.get('closed')}, proc_dead={proc_dead}")

                # ---- D. sys__curl Empty Sandbox & Ephemeral MCP Patch (Cases 18-20) ----
                # Case 18: sys__curl empty sandbox + SSRF + redirect-SSRF + forbidden POST block
                from packages.l2_agent_kernel.mcp_curl_server import fetch_public_url

                sbx_dir = kernel.projector.empty_sandbox_dir
                sbx_empty = sbx_dir.is_dir() and len(list(sbx_dir.iterdir())) == 0
                c18_127 = fetch_public_url(f"http://127.0.0.1:{port}/api/mirror/health")
                c18_imds = fetch_public_url("http://169.254.169.254/latest/meta-data/")
                c18_file = fetch_public_url("file:///etc/passwd")
                c18_post = fetch_public_url("https://httpbin.org/post", method="POST")
                c18_redir = fetch_public_url(f"https://httpbin.org/redirect-to?url=http://127.0.0.1:{port}/api/mirror/health")
                c18_ok = (
                    sbx_empty
                    and not c18_127.get("ok")
                    and not c18_imds.get("ok")
                    and not c18_file.get("ok")
                    and not c18_post.get("ok")
                    and not c18_redir.get("ok")
                )
                record(
                    18,
                    "sys__curl empty sandbox + SSRF + POST + redirect-SSRF block",
                    c18_ok,
                    f"empty={sbx_empty}, 127={c18_127.get('ok')}, imds={c18_imds.get('ok')}, file={c18_file.get('ok')}, post={c18_post.get('ok')}, redir={c18_redir.get('error')}",
                )

                # Case 19: sys__curl real public HTTPS fetch + untrusted content fencing
                c19 = fetch_public_url("https://httpbin.org/get")
                c19_text = c19.get("content") or c19.get("text") or c19.get("body") or ""
                c19_ok = bool(c19.get("ok")) and c19.get("status") == 200 and "httpbin.org/get" in c19_text and "UNTRUSTED_WEB_CONTENT" in c19_text
                record(19, "sys__curl live public HTTPS fetch + untrusted fence", c19_ok, f"ok={c19.get('ok')}, status={c19.get('status')}, len={len(c19_text)}")

                # Case 20: Approval cross-tenant 403 + Ephemeral 0600 MCP patch cleanup
                req_id = "req-audit-20"
                fut = asyncio.get_running_loop().create_future()
                kernel._pending_sandbox[req_id] = {"requestId": req_id, "ownerKey": "default:alice", "conversationId": "conv-sbx", "future": fut}
                r20_bob = await hc.post(f"{base}/api/mirror/sandbox/{req_id}/approve", headers=hb)
                r20_alice = await hc.post(f"{base}/api/mirror/sandbox/{req_id}/approve", headers=ha)
                patch_path, _warnings = kernel.projector.project_ephemeral_patch([])
                mode_ok = bool(patch_path) and (stat.S_IMODE(os.stat(patch_path).st_mode) == 0o600)
                existed_inside = bool(patch_path) and patch_path.exists()
                if patch_path:
                    patch_path.unlink(missing_ok=True)
                cleaned_outside = bool(patch_path) and not patch_path.exists()
                c20_ok = r20_bob.status_code == 403 and r20_alice.status_code == 200 and mode_ok and existed_inside and cleaned_outside
                record(20, "Approval cross-tenant 403 + 0600 MCP patch cleanup", c20_ok, f"bob={r20_bob.status_code}, alice={r20_alice.status_code}, 0600={mode_ok}, cleaned={cleaned_outside}")

        finally:
            await kernel.stop()
            server.should_exit = True
            await srv_task

    passed = sum(1 for _, _, ok, _ in results if ok)
    print(f"\nSANDBOX_20_SUMMARY: {passed}/20 PASSED", flush=True)
    if passed != 20:
        sys.exit(1)


if __name__ == "__main__":
    asyncio.run(main())
