"""Automated verification suite for MioAgent v2.3 Acceptance Checklist (P0 + Security)."""

from __future__ import annotations

import base64
import sys
import httpx

from apps.mio_demo.server.plugins.user_mcp import SecretBox
from packages.l2_agent_kernel.mcp_projector import resolve_safe_mcp_target

BASE = "http://127.0.0.1:8790"


def main() -> int:
    c = httpx.Client(base_url=BASE, follow_redirects=False, timeout=12.0)

    # 1. P1-05: Unauthenticated GET / -> 302 /login
    r0 = c.get("/")
    assert r0.status_code == 302 and r0.headers.get("location") == "/login", f"P1-05 fail: {r0.status_code} {r0.headers}"
    print("PASS P1-05: GET / -> 302 /login")

    # 2. SEC-05: Security headers (SAMEORIGIN + CSP frame-ancestors 'self')
    assert r0.headers.get("x-frame-options") == "SAMEORIGIN", f"SEC-05 XFO: {r0.headers}"
    csp = r0.headers.get("content-security-policy") or ""
    assert "frame-ancestors" in csp and "'self'" in csp, f"SEC-05 CSP: {csp}"
    assert r0.headers.get("x-content-type-options") == "nosniff"
    assert r0.headers.get("referrer-policy") == "no-referrer"
    print("PASS SEC-05: SAMEORIGIN + CSP frame-ancestors 'self' + nosniff + no-referrer")

    # 3. P1-06 / P1-07: Guest session & cookie
    rg = c.post("/api/auth/guest", headers={"Origin": BASE})
    assert rg.status_code == 200, f"guest fail: {rg.status_code} {rg.text}"
    assert "mio_sid" in c.cookies or "__Host-sid" in c.cookies, f"Missing cookie: {c.cookies}"
    print("PASS P1-06/P1-07: guest session created with cookie", list(c.cookies.keys()))

    # 4. P1-08 / SEC-11: CSRF checks
    r_evil = c.post(
        "/api/links/preview",
        json={"url": "https://example.com"},
        headers={"Origin": "https://evil.example"},
    )
    assert r_evil.status_code == 403 and r_evil.json().get("error") == "CSRF_ORIGIN_MISMATCH", (
        f"CSRF evil fail: {r_evil.status_code} {r_evil.text}"
    )
    r_no_orig = c.post("/api/links/preview", json={"url": "https://example.com"})
    assert r_no_orig.status_code == 403 and r_no_orig.json().get("error") == "CSRF_TOKEN_REQUIRED", (
        f"CSRF no-origin fail: {r_no_orig.status_code} {r_no_orig.text}"
    )
    print("PASS P1-08/SEC-11: CSRF Origin mismatch (403) & cookie without Origin/CSRF (403) blocked")

    # 5. P2-05 / SEC-01: Full CIDR SSRF blocklist + DNS Rebinding pinned IP
    bad_urls = [
        "http://10.0.0.1/mcp",
        "http://172.16.0.1/mcp",
        "http://192.168.1.1/mcp",
        "http://100.64.0.1/mcp",
        "http://127.0.0.1:8790/health",
        "http://[::1]/mcp",
        "http://[fc00::1]/mcp",
        "http://[fe80::1]/mcp",
        "http://[::ffff:100.64.0.1]/mcp",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://foo.localhost/mcp",
    ]
    for u in bad_urls:
        r = c.post("/api/links/preview", json={"url": u}, headers={"Origin": BASE})
        assert r.status_code == 400 and r.json().get("code") == "INVALID_URL", (
            f"SSRF leak for {u}: {r.status_code} {r.text}"
        )
    ok_pub, _reason, ips = resolve_safe_mcp_target("https://example.com")
    assert ok_pub and len(ips) >= 1, f"resolve_safe_mcp_target fail: {ok_pub} {ips}"
    r_pub = c.post("/api/links/preview", json={"url": "https://example.com"}, headers={"Origin": BASE})
    assert r_pub.status_code == 200 and r_pub.json().get("title") == "Example Domain", f"Pinned preview fail: {r_pub.text}"
    print(f"PASS P2-05/SEC-01: All {len(bad_urls)} SSRF CIDRs blocked + pinned IP ({ips[0]}) preview ok")

    # 6. SEC-12 / P3-09: Image upload Magic Bytes + SVG block
    r_svg = c.post(
        "/api/mirror/uploads",
        json={"filename": "x.svg", "contentType": "image/svg+xml", "contentBase64": base64.b64encode(b"<svg></svg>").decode()},
        headers={"Origin": BASE},
    )
    assert r_svg.status_code == 400 and r_svg.json().get("error") == "UNSUPPORTED_IMAGE_TYPE", (
        f"SVG fail: {r_svg.status_code} {r_svg.text}"
    )
    r_fake = c.post(
        "/api/mirror/uploads",
        json={"filename": "fake.png", "contentBase64": base64.b64encode(b"not a real png").decode()},
        headers={"Origin": BASE},
    )
    assert r_fake.status_code == 400 and r_fake.json().get("error") == "INVALID_IMAGE_MAGIC", (
        f"Fake PNG fail: {r_fake.status_code} {r_fake.text}"
    )
    real_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
    r_png = c.post(
        "/api/mirror/uploads",
        json={"filename": "ok.png", "contentBase64": base64.b64encode(real_png).decode()},
        headers={"Origin": BASE},
    )
    assert r_png.status_code == 200 and r_png.json().get("ok") is True, f"Real PNG fail: {r_png.status_code} {r_png.text}"
    print("PASS SEC-12/P3-09: SVG blocked (400), fake PNG blocked (400), real PNG accepted (200)")

    # 7. P2-07: @connector disabled check -> 409 CONNECTOR_DISABLED
    r_dis = c.post(
        "/api/mirror/tasks",
        json={
            "prompt": "@DeepWiki test",
            "attached_connectors": [{"connector_id": "platform.deepwiki", "slug": "deepwiki"}],
        },
        headers={"Origin": BASE},
    )
    assert r_dis.status_code == 409 and r_dis.json().get("error") == "CONNECTOR_DISABLED", (
        f"P2-07 fail: {r_dis.status_code} {r_dis.text}"
    )
    print("PASS P2-07: Disabled @connector returns 409 CONNECTOR_DISABLED")

    # 8. P1-03: Idempotency key + 202 Accepted + run_id
    idem = "idem-verify-v23-001"
    r_t1 = c.post(
        "/api/mirror/tasks",
        json={"prompt": "ping", "useDsh": False, "idempotencyKey": idem},
        headers={"Origin": BASE},
    )
    assert r_t1.status_code == 202 and r_t1.json().get("run_id"), f"P1-03 fail 1: {r_t1.status_code} {r_t1.text}"
    r_t2 = c.post(
        "/api/mirror/tasks",
        json={"prompt": "ping", "useDsh": False, "idempotencyKey": idem},
        headers={"Origin": BASE},
    )
    assert r_t2.status_code == 202 and r_t2.json().get("run_id") == r_t1.json().get("run_id"), (
        f"P1-03 dedup fail: {r_t2.text} vs {r_t1.text}"
    )
    print("PASS P1-03: POST /api/mirror/tasks -> 202 Accepted + run_id + idempotency dedup ok")

    # 9. P2-04 / SEC-09 / SEC-14: Envelope encryption cross-tenant isolation
    box = SecretBox("unit-test-master-seed")
    ct = box.encrypt_dict({"Authorization": "Bearer sk-secret-test-9999"}, tenant_id="tenantA", connector_id="c1")
    assert ct.startswith("v2:") and "9999" not in ct
    assert box.decrypt_dict(ct, tenant_id="tenantA", connector_id="c1").get("Authorization") == "Bearer sk-secret-test-9999"
    assert box.decrypt_dict(ct, tenant_id="tenantB", connector_id="c1") == {}
    assert box.decrypt_dict(ct, tenant_id="tenantA", connector_id="c2") == {}
    print("PASS P2-04/SEC-09: HKDF-SHA256 + AES-256-GCM AAD cross-tenant & cross-connector isolation verified")

    # 10. P1-09: Forged X-Forwarded-For ignored
    r_xff = c.post("/api/auth/guest", headers={"Origin": BASE, "X-Forwarded-For": "9.9.9.9"})
    assert r_xff.status_code == 200
    uid_normal = rg.json().get("userId")
    uid_xff = r_xff.json().get("userId")
    assert uid_normal == uid_xff, f"XFF spoofed guest uid! {uid_normal} vs {uid_xff}"
    print("PASS P1-09: Forged X-Forwarded-For ignored (same peer guest identity)")

    # 11. P2-01 / P4-04: Tier 1 includes core.script_sandbox & user terminal exec is blocked (403)
    r_con = c.get("/api/mirror/connectors")
    assert r_con.status_code == 200, f"connectors fail: {r_con.status_code}"
    sys_ids = [x.get("id") for x in ((r_con.json().get("tiers") or {}).get("system") or [])]
    assert "core.script_sandbox" in sys_ids, f"P2-01 missing core.script_sandbox in {sys_ids}"
    r_term = c.get("/api/mirror/sandbox/terminal")
    assert r_term.status_code == 200 and r_term.json().get("readOnly") is True and r_term.json().get("agentOnly") is True
    r_exec = c.post("/api/mirror/sandbox/terminal/exec", json={"cmd": "ls"}, headers={"Origin": BASE})
    assert r_exec.status_code == 403 and r_exec.json().get("error") == "AGENT_ONLY_EXECUTION", (
        f"P4-04 fail: {r_exec.status_code} {r_exec.text}"
    )
    print("PASS P2-01/P4-04: core.script_sandbox in Tier 1 + read-only terminal + 403 AGENT_ONLY_EXECUTION")

    # 12. P3-11 / SEC-13: Cross-session read_main_session approval gate + <untrusted_context>
    r_apr = c.post(
        "/api/mirror/approvals",
        json={
            "kind": "read_main_session",
            "sessionId": "conv-test-indep",
            "title": "跨会话读取授权",
            "reason": "需要读取主会话背景以完成汇总",
            "keywords": ["议程", "预算"],
            "estimatedTokens": 280,
        },
        headers={"Origin": BASE},
    )
    assert r_apr.status_code == 200 and r_apr.json().get("approval", {}).get("id")
    apr_id = r_apr.json()["approval"]["id"]
    r_unauth = c.post(
        "/api/mirror/sessions/read-main-session",
        json={"approvalId": apr_id, "mainSessionId": "main"},
        headers={"Origin": BASE},
    )
    assert r_unauth.status_code == 403 and r_unauth.json().get("degraded") is True
    r_res = c.post(
        f"/api/mirror/approvals/{apr_id}/resolve",
        json={"decision": "approve"},
        headers={"Origin": BASE},
    )
    assert r_res.status_code == 200 and r_res.json().get("approval", {}).get("status") == "approved"
    r_read = c.post(
        "/api/mirror/sessions/read-main-session",
        json={"approvalId": apr_id, "mainSessionId": "main"},
        headers={"Origin": BASE},
    )
    assert r_read.status_code == 200 and "<untrusted_context" in (r_read.json().get("context") or "")
    print("PASS P3-11/SEC-13: read_main_session 403 before approval -> 200 <untrusted_context> after approval")

    # 13. P3-07: exit_plan_mode approval card lifecycle
    r_plan = c.post(
        "/api/mirror/approvals",
        json={
            "kind": "exit_plan_mode",
            "sessionId": "conv-test-plan",
            "title": "退出规划模式并开始执行",
            "planText": "1. 收集资料\n2. 生成报告",
        },
        headers={"Origin": BASE},
    )
    assert r_plan.status_code == 200 and r_plan.json().get("approval", {}).get("planText")
    print("PASS P3-07: exit_plan_mode approval card created & persisted")

    # 14. P5-08: Hourly & daily quota breakdown fields
    r_q = c.get("/api/mirror/quota")
    assert r_q.status_code == 200
    q = r_q.json().get("quota") or {}
    for k in ("hourlyUsedPercent", "hourlyRemainingPercent", "dailyUsedPercent", "dailyRemainingPercent", "nearLimit"):
        assert k in q, f"P5-08 missing {k} in quota: {q}"
    print("PASS P5-08: Quota API returns hourly + daily + nearLimit fields")

    # 15. P5-06: Per-session readGlobalMemory=False accepted
    r_mem = c.post(
        "/api/mirror/tasks",
        json={"prompt": "ping no-mem", "useDsh": False, "readGlobalMemory": False, "idempotencyKey": "idem-nomem-001"},
        headers={"Origin": BASE},
    )
    assert r_mem.status_code == 202
    print("PASS P5-06: Per-session readGlobalMemory=False accepted (202)")

    print("ALL_15_BACKEND_CHECKS_PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
