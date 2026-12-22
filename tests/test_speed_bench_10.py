"""10-Case Easy-to-Hard Latency Benchmark (Strict Max Concurrency = 2)."""

import asyncio
import json
import os
import re
import socket
import sys
import tempfile
import time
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


CASES = [
    (1, "L1 极简问答(思考关)", "1+1等于几？只回答数字。", {"enabled": False}, lambda t: "2" in t),
    (2, "L2 极简问答(默认)", "地球绕太阳公转一圈大约是多少天？一句话回答。", None, lambda t: "365" in t),
    (3, "L3 简短中译英", "把这句话翻译成自然英文：系统已支持多租户隔离与实时流式输出。", None, lambda t: any(w in t.lower() for w in ("multi-tenant", "stream", "isolation"))),
    (4, "L4 数学应用题", "餐厅有 8 张 4 人桌、6 张 6 人桌和 2 个 10 人包间，若上座率 75%，当前共有多少位客人？给出算式和结果。", None, lambda t: "66" in t),
    (5, "L5 严格 JSON 生成", "只输出一个合法 JSON 数组，包含一家粤菜餐厅的 3 道招牌菜（每项含 name, price, spicy 字段），不要多余说明。", None, lambda t: "[" in t and "name" in t and "price" in t),
    (6, "L6 Python TTL-LRU 代码", "用 Python 写一个支持 TTL 过期时间的线程安全 LRU 缓存类（含 get/set），代码简洁可直接运行。", None, lambda t: "class " in t and "def get" in t and "def set" in t),
    (7, "L7 架构对比分析", "从一致性、吞吐量、运维成本三个维度，对比用 Redis 和 MongoDB 存储 AI Agent 多轮会话历史的优缺点（200字以内）。", None, lambda t: "redis" in t.lower() and "mongodb" in t.lower()),
    (8, "L8 单步联网 (sys__curl /uuid)", "用 sys__curl 抓取 https://httpbin.org/uuid 并直接告诉我返回里的 uuid。", None, lambda t: bool(re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", t, re.I))),
    (9, "L9 网页抽取+概括 (sys__curl /html)", "用 sys__curl 抓取 https://httpbin.org/html，用 2 句话概括页面中的文学片段。", None, lambda t: "moby" in t.lower() or "白鲸" in t or "melville" in t.lower() or "梅尔维尔" in t),
    (10, "L10 双步联网汇总 (sys__curl x2)", "请分别用 sys__curl 抓取 https://httpbin.org/json 和 https://httpbin.org/uuid，然后用简短 JSON 汇总：slideshow 的 author 是谁，以及本次拿到的 uuid 是什么。", None, lambda t: "yours truly" in t.lower() and bool(re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", t, re.I))),
]


async def run_one(
    sem: asyncio.Semaphore,
    hc: httpx.AsyncClient,
    base: str,
    port: int,
    headers: dict[str, str],
    idx: int,
    name: str,
    prompt: str,
    thinking: dict | None,
    check_fn,
) -> dict:
    async with sem:
        conv_id = f"bench-{idx:02d}"
        ctrl = (
            await hc.post(
                f"{base}/api/mirror/sandbox/control",
                headers={**headers, "X-Conversation-Id": conv_id},
            )
        ).json()
        ws_url = f"ws://127.0.0.1:{port}{ctrl['wsPath']}"

        t0 = time.monotonic()
        ttft: float | None = None
        first_chat: float | None = None
        deltas = 0
        steps = 0
        final_text = ""

        async with websockets.connect(ws_url, subprotocols=[f"bearer.{ctrl['token']}"]) as ws:
            _ = await asyncio.wait_for(ws.recv(), timeout=10.0)
            payload: dict = {"prompt": prompt, "conversationId": conv_id, "lang": "zh-CN"}
            if thinking is not None:
                payload["thinking"] = thinking
            t0 = time.monotonic()
            resp = await hc.post(f"{base}/api/mirror/tasks", headers=headers, json=payload)
            assert resp.status_code == 200, resp.text

            deadline = t0 + 120.0
            while time.monotonic() < deadline:
                raw = await asyncio.wait_for(ws.recv(), timeout=max(5.0, deadline - time.monotonic()))
                ev = json.loads(raw)
                et = ev.get("type")
                now = time.monotonic()
                if et in ("thinking.delta", "reasoning.delta", "chat.delta") and ttft is None:
                    ttft = round(now - t0, 2)
                if et == "chat.delta":
                    deltas += 1
                    if first_chat is None:
                        first_chat = round(now - t0, 2)
                elif et == "task.step":
                    steps += 1
                elif et == "chat.message":
                    final_text = str(ev.get("text") or ev.get("content") or "").strip()
                elif et == "agent.phase" and ev.get("final"):
                    break

        total = round(time.monotonic() - t0, 2)
        ok = bool(final_text) and check_fn(final_text)
        res = {
            "idx": idx,
            "name": name,
            "ok": ok,
            "ttft": ttft if ttft is not None else total,
            "first_chat": first_chat if first_chat is not None else total,
            "total": total,
            "deltas": deltas,
            "steps": steps,
            "chars": len(final_text),
            "preview": final_text.replace("\n", " ")[:48],
        }
        mark = "PASS" if ok else "FAIL"
        print(
            f"[{idx:02d}/10] {mark} | {name} | TTFT={res['ttft']}s | FirstChat={res['first_chat']}s | Total={res['total']}s | steps={steps} deltas={deltas} chars={res['chars']}",
            flush=True,
        )
        return res


async def main():
    port = free_port()
    os.environ["MIRROR_PORT"] = str(port)
    sem = asyncio.Semaphore(2)  # Strict max 2 concurrent requests (upstream limit = 3)

    with tempfile.TemporaryDirectory() as td:
        app, kernel = create_mio_demo_app(data_dir=Path(td) / "data", serve_web=False)
        cfg = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
        server = uvicorn.Server(cfg)
        srv_task = asyncio.create_task(server.serve())
        for _ in range(50):
            if server.started:
                break
            await asyncio.sleep(0.1)

        base = f"http://127.0.0.1:{port}"
        warm_t0 = time.monotonic()
        warmed = await kernel.prewarm_daemon(port)
        warm_sec = round(time.monotonic() - warm_t0, 2)
        print(f"DSH_DAEMON_PREWARM: ready={warmed} warmup={warm_sec}s", flush=True)
        wall_t0 = time.monotonic()
        try:
            async with httpx.AsyncClient(timeout=40.0) as hc:
                ra = (await hc.post(f"{base}/api/auth/register", json={"userId": "bench", "password": "Password123!"})).json()
                ha = {"X-Session-Token": ra["token"]}

                tasks = [
                    run_one(sem, hc, base, port, ha, idx, name, prompt, thinking, check_fn)
                    for idx, name, prompt, thinking, check_fn in CASES
                ]
                results = await asyncio.gather(*tasks)
                results.sort(key=lambda x: x["idx"])
                q = (await hc.get(f"{base}/api/mirror/quota", headers=ha)).json()["quota"]
        finally:
            await kernel.stop()
            server.should_exit = True
            await srv_task

    wall = round(time.monotonic() - wall_t0, 2)
    passed = sum(1 for r in results if r["ok"])
    avg_ttft = round(sum(r["ttft"] for r in results) / len(results), 2)
    avg_total = round(sum(r["total"] for r in results) / len(results), 2)
    print(
        f"\nBENCH_10_SUMMARY: {passed}/10 PASSED | Wall={wall}s (max_conc=2) | AvgTTFT={avg_ttft}s | AvgTotal={avg_total}s | L3_Tasks={q['tasks']} | L3_EqTokens={q['usedEquivalentTokens']}",
        flush=True,
    )
    if passed != 10:
        sys.exit(1)


if __name__ == "__main__":
    asyncio.run(main())
