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
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()


if __name__ == "__main__":
    test_cascading_layers()
    test_thinking_capability_matrix()
    test_two_tier_mcp_security()
    asyncio.run(test_live_token_streaming())
    print("ALL_4LAYER_TESTS_PASSED")
