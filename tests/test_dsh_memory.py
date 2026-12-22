"""Verify unified DSH-default execution + multi-turn conversation memory continuity + token metering."""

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


async def run_test() -> None:
    port = 18812
    with tempfile.TemporaryDirectory() as tmp:
        server = subprocess.Popen(
            [sys.executable, str(REPO_ROOT / "boot.py"), "--layer=l3", f"--port={port}", f"--data-dir={tmp}"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        try:
            base = f"http://127.0.0.1:{port}"
            async with httpx.AsyncClient(timeout=15.0) as client:
                for _ in range(40):
                    try:
                        if (await client.get(f"{base}/api/mirror/health")).status_code == 200:
                            break
                    except Exception:
                        pass
                    await asyncio.sleep(0.2)

                # Guest auth
                r_auth = await client.post(f"{base}/api/auth/guest")
                auth = r_auth.json()
                tok = auth["token"]
                uid = auth["userId"]
                conv_id = "conv-dsh-mem-1"
                hdrs = {"X-Session-Token": tok, "X-User-Id": uid, "X-Conversation-Id": conv_id}

                # WS control
                r_ws = await client.post(f"{base}/api/mirror/sandbox/control", headers=hdrs)
                ws_tok = r_ws.json()["token"]
                ws_url = f"ws://127.0.0.1:{port}/ws/mirror/control/{conv_id}"

                async with websockets.connect(ws_url, subprotocols=[f"bearer.{ws_tok}"]) as ws:
                    await ws.recv()  # hello

                    async def ask(prompt: str) -> tuple[dict, list[dict]]:
                        t0 = time.monotonic()
                        r = await client.post(
                            f"{base}/api/mirror/tasks",
                            headers=hdrs,
                            json={"prompt": prompt, "conversationId": conv_id, "lang": "en"},
                        )
                        meta = r.json()
                        print(f"TASK_META ({time.monotonic()-t0:.2f}s):", meta, flush=True)
                        events: list[dict] = []
                        while True:
                            msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=25.0))
                            events.append(msg)
                            if msg.get("type") == "agent.phase" and msg.get("final"):
                                break
                        deltas = [e.get("delta", "") for e in events if e.get("type") == "chat.delta"]
                        snaps = [e.get("text", "") for e in events if e.get("type") == "chat.message"]
                        print(f"DONE ({time.monotonic()-t0:.2f}s): deltas={len(deltas)} snap={snaps[-1][:120] if snaps else ''}", flush=True)
                        return meta, events

                    m1, _ = await ask("Remember this exact secret code word: EMERALD-7742. Reply OK.")
                    assert m1.get("useDsh") is True, f"Expected DSH default, got {m1}"

                    m2, ev2 = await ask("What was the exact secret code word I just told you? Reply with only the code word.")
                    assert m2.get("useDsh") is True
                    snaps2 = [e.get("text", "") for e in ev2 if e.get("type") == "chat.message"]
                    reply2 = snaps2[-1] if snaps2 else ""
                    assert "EMERALD-7742" in reply2.upper(), f"DSH did not remember Turn 1! Got: {reply2}"

                    # Verify backend conversation history & quota
                    hist = (await client.get(f"{base}/api/mirror/conversations/{conv_id}/history", headers=hdrs)).json()
                    quota = (await client.get(f"{base}/api/mirror/quota", headers=hdrs)).json()["quota"]
                    print("HISTORY_LEN:", len(hist["messages"]), "QUOTA:", quota, flush=True)
                    assert len(hist["messages"]) == 4, hist
                    assert quota["tasks"] == 2 and quota["usedRawTokens"] > 0, quota
                    print("DSH_DEFAULT_AND_MEMORY_LINKAGE_PASSED", flush=True)
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except Exception:
                server.kill()


if __name__ == "__main__":
    asyncio.run(run_test())
