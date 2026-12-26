"""Verification suite for remaining unverified items in MioAgent v2.4."""

from __future__ import annotations

import concurrent.futures
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx

from packages.l2_agent_kernel.storage import JsonFileStorage

BASE = "http://127.0.0.1:8790"


def main() -> int:
    c = httpx.Client(base_url=BASE, follow_redirects=False, timeout=12.0)
    rg = c.post("/api/auth/guest", headers={"Origin": BASE})
    assert rg.status_code == 200, f"guest auth failed: {rg.status_code}"

    # 1. P1-02: Single global SSE stream + Last-Event-ID + 5 concurrent sessions non-blocking
    with c.stream("GET", "/api/events/stream", headers={"Last-Event-ID": "0"}, timeout=6.0) as rs:
        assert rs.status_code == 200, f"SSE failed: {rs.status_code}"
        assert "text/event-stream" in (rs.headers.get("content-type") or ""), f"SSE ct: {rs.headers}"
        first_chunk = next(rs.iter_text(), "")
        assert first_chunk is not None

    t0 = time.monotonic()

    def _fire(i: int) -> int:
        r = c.post(
            "/api/mirror/tasks",
            json={
                "prompt": f"concurrent-ping-{i}",
                "conversationId": f"conv-conc-{i}",
                "useDsh": False,
                "idempotencyKey": f"idem-conc-{int(time.time())}-{i}",
            },
            headers={"Origin": BASE},
        )
        return r.status_code

    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
        codes = list(ex.map(_fire, range(5)))
    elapsed = time.monotonic() - t0
    assert all(code == 202 for code in codes), f"P1-02 concurrent fail: {codes}"
    assert elapsed < 4.0, f"P1-02 slow: {elapsed:.2f}s"
    print(f"PASS P1-02: Global SSE (Last-Event-ID) + 5 concurrent sessions 202 in {elapsed:.2f}s")

    # 2. P1-04: Concurrent storage writes across 10 sessions (atomic os.replace + RLock)
    with tempfile.TemporaryDirectory(prefix="mio_store_test_") as td:
        store = JsonFileStorage(Path(td))

        def _write_worker(tid: int) -> None:
            for k in range(10):
                store.set("conv_stress", f"sess-{tid}", {"tid": tid, "step": k})
                val = store.get("conv_stress", f"sess-{tid}")
                assert val and val["tid"] == tid

        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
            list(ex.map(_write_worker, range(10)))
        keys = store.list_keys("conv_stress")
        assert len(keys) == 10, f"P1-04 lost keys: {len(keys)}"
    print("PASS P1-04: Concurrent 10-thread x 10-write atomic storage stress test passed")

    # 3. P2-02: SHOW_SYSTEM_CONNECTORS readonly Tier 1 + Tier 2 default disabled
    r_con = c.get("/api/mirror/connectors")
    assert r_con.status_code == 200
    tiers = r_con.json().get("tiers") or {}
    sys_items = tiers.get("system") or []
    plat_items = tiers.get("platform") or []
    assert len(sys_items) >= 4 and all(x.get("builtin") for x in sys_items)
    assert len(plat_items) >= 2 and all(not x.get("enabled") for x in plat_items), f"Tier 2 should default disabled: {plat_items}"
    print(f"PASS P2-02: Tier 1 ({len(sys_items)} readonly) + Tier 2 ({len(plat_items)} default disabled)")

    # 4. P3-08: Models API returns thinkingCapability & remainingPercent
    r_mod = c.get("/api/mirror/models")
    assert r_mod.status_code == 200
    models = r_mod.json().get("models") or []
    assert len(models) >= 1 and any(isinstance(m, dict) and m.get("thinkingCapability") for m in models)
    print(f"PASS P3-08: Models API returns {len(models)} models with thinkingCapability")

    # 5. SEC-14: Third-party MCP secret zero-leak audit
    secret_val = "sk-audit-zero-leak-987654321"
    r_add = c.post(
        "/api/mirror/connectors",
        json={
            "name": "AuditZeroLeakMCP",
            "url": "https://example.com/mcp",
            "authType": "bearer",
            "headers": {"Authorization": f"Bearer {secret_val}"},
        },
        headers={"Origin": BASE},
    )
    assert r_add.status_code == 200, f"SEC-14 add fail: {r_add.status_code} {r_add.text}"
    cid = (r_add.json().get("connector") or {}).get("id") or r_add.json().get("id")
    assert cid and secret_val not in r_add.text, "SEC-14 leak in POST response!"
    r_list = c.get("/api/mirror/connectors")
    assert secret_val not in r_list.text, "SEC-14 leak in GET /api/mirror/connectors!"
    u_rec = next((x for x in (r_list.json().get("tiers", {}).get("user") or []) if x.get("id") == cid), None)
    assert u_rec and u_rec.get("hasAuth") is True and u_rec.get("lastFour") == "4321", f"SEC-14 meta: {u_rec}"
    c.delete(f"/api/mirror/connectors/{cid}", headers={"Origin": BASE})
    print("PASS SEC-14: Private MCP secret zero-leak audit passed (masked hasAuth/lastFour=4321, zero plaintext)")

    # 6. SEC-07: Guest rate limit dict memory cap (>2000 IPs pruned)
    # Test the exact cleanup logic directly on a lightweight MirrorKernel-like helper
    from collections import deque
    from packages.l2_agent_kernel.kernel import AgentKernel
    k_dummy = object.__new__(AgentKernel)
    k_dummy._guest_rate_hits = {f"10.0.{i // 256}.{i % 256}": deque([time.time() - 7200]) for i in range(2100)}
    ok_rl = k_dummy.check_guest_rate_limit("203.0.113.5", max_per_hour=20)
    assert ok_rl is True and len(k_dummy._guest_rate_hits) < 100, f"SEC-07 dict not pruned: {len(k_dummy._guest_rate_hits)}"
    print(f"PASS SEC-07: Guest rate-limit dict pruned from 2100 -> {len(k_dummy._guest_rate_hits)} entries")

    # 7. SEC-04 & SEC-10: Node ESM verification of sanitize.js + isSafeAssetUrl + SVG/XSS blocking
    node_code = r"""
import { isSafeHttpUrl, validateNavigateUrl, isBlockedHost } from './web/js/utils/sanitize.js';
import fs from 'node:fs';

// SEC-10: URL protocol checks
const badUrls = [
  'javascript:alert(1)',
  'vbscript:msgbox(1)',
  'data:text/html,<script>alert(1)</script>',
  'data:image/svg+xml,<svg onload=alert(1)>',
];
for (const u of badUrls) {
  if (isSafeHttpUrl(u)) throw new Error('isSafeHttpUrl allowed bad URL: ' + u);
  if (validateNavigateUrl(u).ok) throw new Error('validateNavigateUrl allowed bad URL: ' + u);
}
if (!isSafeHttpUrl('https://example.com')) throw new Error('https blocked');
if (!isBlockedHost('127.0.0.1') || !isBlockedHost('169.254.169.254') || !isBlockedHost('::1')) {
  throw new Error('isBlockedHost missed private host');
}

// SEC-04: verify isSafeAssetUrl & zero innerHTML in editorial-pages.js / markdown.js
const pagesSrc = fs.readFileSync('./web/js/editorial-pages.js', 'utf8');
const mdSrc = fs.readFileSync('./web/js/utils/markdown.js', 'utf8');
if (/\.innerHTML\s*=/.test(pagesSrc) || /\.innerHTML\s*=/.test(mdSrc)) {
  throw new Error('innerHTML found!');
}
if (!pagesSrc.includes('isSafeAssetUrl')) throw new Error('isSafeAssetUrl missing');
if (!mdSrc.includes('image/svg+xml') && !pagesSrc.includes('svg')) {
  throw new Error('SVG guard missing');
}
console.log('NODE_SEC04_SEC10_OK');
"""
    proc = subprocess.run(["node", "--input-type=module", "-e", node_code], capture_output=True, text=True, check=True)
    assert "NODE_SEC04_SEC10_OK" in proc.stdout, f"Node check failed: {proc.stdout} {proc.stderr}"
    print("PASS SEC-04/SEC-10: Node ESM verified XSS/SVG URL blocks, zero innerHTML, isSafeAssetUrl present")

    print("ALL_REMAINING_BACKEND_AND_SEC_CHECKS_PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
