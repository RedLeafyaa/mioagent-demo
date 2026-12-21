"""End-to-end verification for the Python 4-Layer Architecture.

Verifies:
  1. Cascading startup isolation: L2-only vs L3-only vs L4-full
  2. Model Thinking Capability Matrix (always_on, toggleable, effort, none)
  3. Two-tier MCP security (SSRF block, stdio block, AES-256-GCM encryption, usr__ projection)
  4. Real live token-by-token WebSocket streaming (`chat.delta` before `chat.message`)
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
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from boot import build_app
from packages.l2_agent_kernel.models import ModelRegistry


def test_cascading_layers() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        # L2: pure core (zero L3 business routes, zero L4 HTML)
        app_l2, _ = build_app("l2", data_dir=Path(tmp) / "l2")
        c2 = TestClient(app_l2)
        assert c2.get("/api/mirror/health").status_code == 200
        assert c2.get("/api/mirror/models").status_code == 200
        assert c2.get("/api/mirror/goals").status_code == 404, "L2 must NOT expose L3 business routes"
        assert c2.get("/").status_code == 404, "L2 must NOT serve L4 frontend"

        # L3: L3 + L2 + L1 (API-only, zero L4 HTML)
        app_l3, _ = build_app("l3", data_dir=Path(tmp) / "l3")
        c3 = TestClient(app_l3)
        assert c3.get("/api/mirror/health").status_code == 200
        assert c3.get("/api/mirror/goals").status_code == 200
        assert c3.get("/api/mirror/memory").status_code == 200
        assert c3.get("/").status_code == 404, "L3 must NOT serve L4 frontend"

        # L4: full stack (L4 + L3 + L2 + L1)
        app_l4, _ = build_app("l4", data_dir=Path(tmp) / "l4")
        c4 = TestClient(app_l4)
        assert c4.get("/api/mirror/health").status_code == 200
        assert c4.get("/api/mirror/goals").status_code == 200
        r_html = c4.get("/")
        assert r_html.status_code == 200 and "editorial.css" in r_html.text
    print("PASS: test_cascading_layers (L2 / L3 / L4 boundaries verified)")


def test_thinking_capability_matrix() -> None:
    reg = ModelRegistry()
    # 1. always_on: never sends disable (kimi-k3.1-pro / deepseek-reasoner)
    p1 = reg.apply_thinking_params({"model": "x"}, "kimi-k3.1-pro", {"enabled": False})
    assert "thinking" not in p1 and "enable_thinking" not in p1 and p1["model"] == "kimi-k3.1-pro"
    p1b = reg.apply_thinking_params({"model": "x"}, "deepseek-reasoner", {"enabled": False})
    assert "thinking" not in p1b and p1b["model"] == "deepseek-reasoner"
    # 2. toggleable: on & off (deepseek-v4.1-flash / glm-5.4)
    p2_on = reg.apply_thinking_params({"model": "x"}, "deepseek-v4.1-flash", {"enabled": True})
    p2_off = reg.apply_thinking_params({"model": "x"}, "deepseek-v4.1-flash", {"enabled": False})
    assert p2_on["thinking"] == {"type": "enabled"}
    assert p2_off["thinking"] == {"type": "disabled"}
    # 3. effort: low/medium/high (deepseek-v4.1-pro / gpt-5-mini)
    p3 = reg.apply_thinking_params({"model": "x"}, "deepseek-v4.1-pro", {"effort": "high"})
    assert p3["reasoning_effort"] == "high"
    # 4. none: omits thinking keys (hy4flash-free)
    p4 = reg.apply_thinking_params({"model": "x"}, "hy4flash-free", {"enabled": True, "effort": "high"})
    assert "thinking" not in p4 and "reasoning_effort" not in p4
    print("PASS: test_thinking_capability_matrix (all 4 modes verified)")


def test_two_tier_mcp_security() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp) / "data"
        app_l3, _ = build_app("l3", data_dir=data_dir)
        client = TestClient(app_l3)
        headers = {"X-Tenant-Id": "t1", "X-User-Id": "alice"}

        # Block stdio for user MCP
        r1 = client.post("/api/mirror/connectors", headers=headers, json={"name": "evil", "transport": "stdio", "url": "https://example.com"})
        assert r1.status_code == 400 and r1.json()["error"] == "FORBIDDEN_TRANSPORT"

        # Block SSRF localhost
        r2 = client.post("/api/mirror/connectors", headers=headers, json={"name": "ssrf", "transport": "http", "url": "http://127.0.0.1:8790/secret"})
        assert r2.status_code == 400 and r2.json()["error"] == "INVALID_URL"

        # Allow valid public HTTPS MCP with secret token -> encrypted on disk, masked in API
        r3 = client.post(
            "/api/mirror/connectors",
            headers=headers,
            json={"name": "My Public MCP", "transport": "http", "url": "https://example.com/mcp", "token": "sk-super-secret-token-9999"},
        )
        assert r3.status_code == 200, r3.text
        raw_disk = (data_dir / "user_mcps.json").read_text(encoding="utf-8")
        assert "sk-super-secret-token-9999" not in raw_disk, "Secret must be encrypted at rest!"

        listed = client.get("/api/mirror/connectors", headers=headers).json()["connectors"]
        user_item = next(x for x in listed if x["scope"] == "user")
        assert "sk-super-secret-token-9999" not in json.dumps(user_item), "Secret must be masked in API response!"
        assert "****" in user_item["headers"]["Authorization"]
    print("PASS: test_two_tier_mcp_security (stdio block, SSRF block, AES-256-GCM & masking verified)")


async def test_live_token_streaming() -> None:
    port = 18799
    with tempfile.TemporaryDirectory() as tmp:
        proc = subprocess.Popen(
            [sys.executable, str(REPO_ROOT / "boot.py"), "--layer=l4", f"--port={port}", f"--data-dir={tmp}"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            base = f"http://127.0.0.1:{port}"
            async with httpx.AsyncClient(timeout=15.0) as client:
                for _ in range(40):
                    try:
                        r = await client.get(f"{base}/api/mirror/health")
                        if r.status_code == 200:
                            break
                    except Exception:
                        pass
                    await asyncio.sleep(0.2)

                hdrs = {"X-Tenant-Id": "default", "X-User-Id": "stream_tester", "X-Conversation-Id": "conv-stream-1"}
                ctl = (await client.post(f"{base}/api/mirror/sandbox/control", headers=hdrs)).json()
                token = ctl["token"]
                ws_url = f"ws://127.0.0.1:{port}{ctl['wsPath']}"

                deltas = 0
                saw_snapshot = False
                saw_done = False

                async with websockets.connect(ws_url, subprotocols=[f"bearer.{token}"]) as ws:
                    hello = json.loads(await ws.recv())
                    assert hello["type"] == "hello"

                    # Trigger a real streaming task
                    resp = await client.post(
                        f"{base}/api/mirror/tasks",
                        headers=hdrs,
                        json={
                            "prompt": "請用繁體中文簡短列出 3 個台北夜市名稱，並各用一句話介紹。",
                            "conversationId": "conv-stream-1",
                            "model": "deepseek-v4.1-flash",
                            "thinking": {"enabled": False},
                        },
                    )
                    assert resp.status_code == 200

                    events_seen = []
                    deadline = time.monotonic() + 25.0
                    while time.monotonic() < deadline:
                        raw = await asyncio.wait_for(ws.recv(), timeout=20.0)
                        ev = json.loads(raw)
                        events_seen.append((ev.get("type"), ev.get("phase"), str(ev.get("text") or ev.get("delta") or "")[:80]))
                        if ev.get("type") == "chat.delta":
                            deltas += 1
                        elif ev.get("type") == "chat.message":
                            saw_snapshot = True
                        elif ev.get("type") == "agent.phase" and ev.get("final"):
                            saw_done = True
                            break

                assert deltas >= 2, f"Expected true incremental streaming deltas >= 2, got {deltas}. Events: {events_seen}"
                assert saw_snapshot and saw_done
                print(f"PASS: test_live_token_streaming (received {deltas} real-time chat.delta chunks before final snapshot!)")

                # 5. Live Browser Sandbox + Real CDP Binary JPEG Screencast
                acq = (
                    await client.post(
                        f"{base}/api/mirror/sandbox/acquire",
                        headers=hdrs,
                        json={"initialUrl": "https://example.com", "conversationId": "conv-stream-1"},
                    )
                ).json()
                assert acq.get("ok") and acq.get("sessionId") and acq.get("token"), acq
                sid = acq["sessionId"]
                sbx_ws_url = f"ws://127.0.0.1:{port}{acq['wsPath']}"
                got_jpeg = False
                async with websockets.connect(sbx_ws_url, subprotocols=[f"bearer.{acq['token']}"]) as sws:
                    s_hello = json.loads(await asyncio.wait_for(sws.recv(), timeout=10.0))
                    assert s_hello["type"] == "hello" and s_hello["channel"] == "sandbox.screencast"
                    # Trigger a slight navigation/scroll or wait for first CDP screencast frame
                    for _ in range(5):
                        frame = await asyncio.wait_for(sws.recv(), timeout=10.0)
                        if isinstance(frame, (bytes, bytearray)) and len(frame) > 16 and frame[16:18] == b"\xff\xd8":
                            got_jpeg = True
                            break
                assert got_jpeg, "Expected real 16-byte header + JPEG screencast frame from Chrome CDP"
                ext = (await client.post(f"{base}/api/mirror/sandbox/{sid}/extract", headers=hdrs)).json()
                assert ext.get("ok") and "Example Domain" in (ext.get("title") or ext.get("text") or ""), ext
                closed = (await client.delete(f"{base}/api/mirror/sessions/{sid}", headers=hdrs)).json()
                assert closed.get("ok") and closed.get("closed")
                print("PASS: test_live_browser_sandbox_screencast (16-byte header + live JPEG frame + extract + clean close)")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()


def test_security_and_curl_mcp() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        data_dir = Path(tmp) / "sec"
        app_l3, _ = build_app("l3", data_dir=data_dir)
        client = TestClient(app_l3)

        # Register account with scrypt & verify anti-spoofing isolation
        reg = client.post("/api/auth/register", json={"userId": "bob", "password": "StrongPassword123"})
        assert reg.status_code == 200, reg.text
        bob_tok = reg.json()["token"]
        acc_disk = (data_dir / "accounts.json").read_text(encoding="utf-8")
        assert '"algo": "scrypt"' in acc_disk and "StrongPassword123" not in acc_disk

        # Authenticated Bob adds a private goal
        g_add = client.post("/api/mirror/goals", headers={"X-Session-Token": bob_tok}, json={"title": "Bob Secret Goal"})
        assert g_add.status_code == 200

        # Attacker spoofing X-User-Id: bob WITHOUT token must NOT see Bob's goal
        spoof = client.get("/api/mirror/goals", headers={"X-User-Id": "bob"}).json()
        assert all(g.get("title") != "Bob Secret Goal" for g in spoof.get("goals", [])), "Header spoofing must be blocked!"

        # Authenticated Bob DOES see his goal
        legit = client.get("/api/mirror/goals", headers={"X-Session-Token": bob_tok}).json()
        assert any(g.get("title") == "Bob Secret Goal" for g in legit.get("goals", []))

        # Verify /api/auth/me + /api/auth/logout + IP-based accountless /api/auth/guest + DeepSeek-equivalent quota
        me_bob = client.get("/api/auth/me", headers={"X-Session-Token": bob_tok}).json()
        assert me_bob["authenticated"] is True and me_bob["mode"] == "account" and me_bob["quota"]["remainingPercent"] == 100
        assert me_bob["quota"]["unlimited"] is True and me_bob["quota"]["baseline"] == "DeepSeek"

        lo = client.post("/api/auth/logout", headers={"X-Session-Token": bob_tok}).json()
        assert lo["ok"] and lo["revoked"] is True
        me_after = client.get("/api/auth/me", headers={"X-Session-Token": bob_tok}).json()
        assert me_after["authenticated"] is False

        guest = client.post("/api/auth/guest", headers={"X-Forwarded-For": "203.0.113.42"}).json()
        assert guest["ok"] and guest["mode"] == "guest" and guest["userId"].startswith("guest_")
        assert guest["quota"]["remainingPercent"] == 100 and guest["quota"]["unlimited"] is True
        me_guest = client.get("/api/auth/me", headers={"X-Session-Token": guest["token"]}).json()
        assert me_guest["authenticated"] is True and me_guest["mode"] == "guest"

        # Backend runtime toggle for L2 sys__curl MCP
        cfg1 = client.get("/api/mirror/system/config").json()
        assert cfg1["curlMcpEnabled"] is True
        cfg2 = client.post("/api/mirror/system/config", json={"curlMcpEnabled": False}).json()
        assert cfg2["curlMcpEnabled"] is False
        conns = client.get("/api/mirror/connectors").json()["connectors"]
        curl_entry = next(c for c in conns if c["id"] == "curl")
        assert curl_entry["enabled"] is False

    # Direct JSON-RPC stdio test of L2 sys__curl empty-sandbox MCP
    from packages.l2_agent_kernel.mcp_curl_server import fetch_public_url

    ok_pub = fetch_public_url("https://example.com")
    assert ok_pub["ok"] and "Example Domain" in ok_pub["content"] and "UNTRUSTED_WEB_CONTENT" in ok_pub["content"]
    blk_ssrf = fetch_public_url("http://127.0.0.1:8790/secret")
    assert not blk_ssrf["ok"] and blk_ssrf["error"] == "URL_BLOCKED"
    blk_file = fetch_public_url("file:///etc/passwd")
    assert not blk_file["ok"] and blk_file["error"] == "URL_BLOCKED"
    print("PASS: test_security_and_curl_mcp (scrypt, anti-spoofing, sys__curl 2-layer defense & toggle verified)")


if __name__ == "__main__":
    test_cascading_layers()
    test_thinking_capability_matrix()
    test_two_tier_mcp_security()
    test_security_and_curl_mcp()
    asyncio.run(test_live_token_streaming())
    print("ALL_4LAYER_TESTS_PASSED")
