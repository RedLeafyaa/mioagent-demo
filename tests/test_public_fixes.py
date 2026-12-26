#!/usr/bin/env python3
"""End-to-end verification for public HTTPS fixes:
1. Per-user soul.md & memory.md real Markdown files + download endpoints
2. Control SSE fallback receiving live task.delta + task.done + persona & cross-session recall
3. Scheduled task 'Run Now' real execution + Inbox delivery
4. Browser sandbox POST /api/mirror/sessions (no longer 405)
"""
from __future__ import annotations

import asyncio
import json
import sys

import httpx


async def main() -> None:
    base = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8790"
    async with httpx.AsyncClient(timeout=90.0) as c:
        h = (await c.get(f"{base}/api/mirror/health")).json()
        assert h.get("ok") and h.get("dshDaemonRunning"), f"health failed: {h}"
        print(f"[1/5] HEALTH OK: daemon={h.get('dshDaemonRunning')}")

        g = (await c.post(f"{base}/api/auth/guest")).json()
        tok = g["token"]
        hdr = {"X-Session-Token": tok, "X-Conversation-Id": "conv-fix-verify", "X-Accept-Language": "zh-CN"}

        # 2. soul.md & memory.md
        await c.put(
            f"{base}/api/mirror/identity",
            headers=hdr,
            json={"displayName": "小喵", "soul": "你是专属测试助手小喵，每次回复结尾必须加上【喵爪认证】"},
        )
        await c.post(
            f"{base}/api/mirror/memory/items",
            headers=hdr,
            json={"text": "我的测试暗号是：蓝莓芝士2026"},
        )
        soul_md = (await c.get(f"{base}/api/mirror/identity/soul.md", headers=hdr)).text
        mem_md = (await c.get(f"{base}/api/mirror/memory/memory.md", headers=hdr)).text
        assert "【喵爪认证】" in soul_md, f"soul.md missing persona: {soul_md}"
        assert "蓝莓芝士2026" in mem_md, f"memory.md missing item: {mem_md}"
        print(f"[2/5] MD FILES OK: soul.md={soul_md.splitlines()[0]!r}, memory.md contains marker")

        # 3. Control SSE fallback receives live task.delta + task.done
        ctrl = (await c.post(f"{base}/api/mirror/sandbox/control", headers=hdr)).json()
        assert ctrl.get("ssePath"), f"missing ssePath: {ctrl}"
        events: list[dict] = []

        async def listen() -> None:
            async with c.stream("GET", base + ctrl["ssePath"]) as s:
                async for line in s.aiter_lines():
                    if line.startswith("data: "):
                        ev = json.loads(line[6:])
                        events.append(ev)
                        if ev.get("type") == "agent.phase" and ev.get("final"):
                            break

        lt = asyncio.create_task(listen())
        await asyncio.sleep(0.3)
        await c.post(
            f"{base}/api/mirror/tasks",
            headers=hdr,
            json={"prompt": "请告诉我我的测试暗号是什么？"},
        )
        await asyncio.wait_for(lt, timeout=60)
        types = [e.get("type") for e in events]
        msg_ev = next((e for e in reversed(events) if e.get("type") == "chat.message"), {})
        reply = str(msg_ev.get("content") or msg_ev.get("text") or "")
        print(f"[3/5] CONTROL SSE OK: chat_deltas={types.count('chat.delta')}, reply={reply!r}")
        assert "chat.delta" in types and "chat.message" in types, f"missing SSE events: {types}"
        assert "蓝莓芝士2026" in reply and "【喵爪认证】" in reply, f"persona/memory not applied: {reply}"

        # 4. Scheduled task Run Now + Inbox delivery
        sch = (
            await c.post(
                f"{base}/api/mirror/scheduled",
                headers=hdr,
                json={"title": "立即执行验证", "cron": "0 9 * * *", "prompt": "请只回复：定时任务正常"},
            )
        ).json()
        jid = sch["item"]["id"]
        run_res = (await c.post(f"{base}/api/mirror/scheduled/{jid}/run", headers=hdr)).json()
        inbox = (await c.get(f"{base}/api/mirror/inbox", headers=hdr)).json()
        await c.delete(f"{base}/api/mirror/scheduled/{jid}", headers=hdr)
        matched = any(x.get("jobId") == jid for x in inbox.get("items", []))
        print(f"[4/5] SCHEDULED RUN OK: ok={run_res.get('ok')}, inbox_delivered={matched}, out={str(run_res.get('output',''))[:60]!r}")
        assert run_res.get("ok") and matched, f"scheduled run failed: {run_res}"

        # 5. Browser sandbox POST /api/mirror/sessions (no longer 405)
        sess = await c.post(f"{base}/api/mirror/sessions", headers=hdr, json={"url": "https://example.com"})
        print(f"[5/5] BROWSER SESSION OK: status={sess.status_code}, ok={sess.json().get('ok')}")
        assert sess.status_code == 200 and sess.json().get("ok"), f"browser session failed: {sess.status_code} {sess.text}"
        sid = sess.json().get("sessionId")
        if sid:
            await c.delete(f"{base}/api/mirror/sessions/{sid}", headers=hdr)

        print("ALL_PUBLIC_FIXES_PASSED")


if __name__ == "__main__":
    asyncio.run(main())
