#!/usr/bin/env python3
"""Final verification for the 8 upgraded items (v2.6)."""
import json
import subprocess
import sys
import urllib.request
import urllib.error
import http.cookiejar

BASE = "http://127.0.0.1:8790"
cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def req(method: str, path: str, body=None, headers=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    hdrs = {"Origin": BASE}
    if data is not None:
        hdrs["Content-Type"] = "application/json"
    if headers:
        hdrs.update(headers)
    r = urllib.request.Request(BASE + path, data=data, headers=hdrs, method=method)
    try:
        with opener.open(r, timeout=10) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return resp.status, json.loads(raw)
            except Exception:
                return resp.status, raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


def main():
    # 1. Guest login
    st, data = req("POST", "/api/auth/guest", {})
    assert st == 200 and data.get("ok"), f"guest login failed: {st} {data}"
    print("[PASS] Guest login")

    # 2. P5-05: Persona cards CRUD + activePersonaId + none
    st, p1 = req("GET", "/api/mirror/personas")
    assert st == 200 and p1.get("ok") and "activePersonaId" in p1, f"list personas failed: {p1}"
    st, created = req("POST", "/api/mirror/personas", {"name": "严谨代码评审", "markdown": "请严格按安全边界审查代码。"})
    assert st == 200 and created.get("ok") and created["persona"]["id"], f"create persona failed: {created}"
    pid = created["persona"]["id"]

    st, act = req("PUT", "/api/mirror/personas/active", {"personaId": pid})
    assert st == 200 and act.get("activePersonaId") == pid, f"set active failed: {act}"

    st, act_none = req("PUT", "/api/mirror/personas/active", {"personaId": "none"})
    assert st == 200 and act_none.get("activePersonaId") == "none", f"set none failed: {act_none}"

    # 3. P5-05: AI Persona Diff confirmation card -> atomic apply on approve
    st, apr = req("POST", "/api/mirror/approvals", {
        "kind": "persona_diff",
        "sessionId": "conv-test-p505",
        "title": "修改人格：严谨代码评审",
        "summary": "AI 提议根据你的要求追加性能检查条款",
        "personaDiff": {
            "personaId": pid,
            "personaName": "严谨代码评审",
            "before": "请严格按安全边界审查代码。",
            "after": "请严格按安全边界与性能复杂度审查代码。",
        },
    })
    assert st == 200 and apr.get("ok") and apr["approval"]["kind"] == "persona_diff", f"create persona_diff failed: {apr}"
    apr_id = apr["approval"]["id"]

    st, res = req("POST", f"/api/mirror/approvals/{apr_id}/resolve", {"decision": "approved"})
    assert st == 200 and res.get("ok") and res.get("appliedPersona") is True, f"resolve persona_diff failed: {res}"

    st, p2 = req("GET", "/api/mirror/personas")
    target_p = next((x for x in p2["personas"] if x["id"] == pid), None)
    assert target_p and "性能复杂度" in target_p["markdown"], f"persona diff not applied: {target_p}"
    print("[PASS] P5-05 Persona cards + activePersonaId + AI persona_diff atomic apply")

    # Clean up custom persona
    st, del_p = req("DELETE", f"/api/mirror/personas/{pid}")
    assert st == 200 and del_p.get("ok"), f"delete persona failed: {del_p}"
    req("PUT", "/api/mirror/personas/active", {"personaId": "default"})

    # 4. P5-03: Goals 2A-Lite subtasks + deterministic progress + auto-complete
    st, g1 = req("POST", "/api/mirror/goals", {
        "title": "完成 v2.6 验收",
        "subtasks": [
            {"id": "s1", "title": "修补后端", "done": True},
            {"id": "s2", "title": "实机验证", "done": False},
        ],
        "milestones": [{"id": "m1", "title": "Phase 5 收尾", "notes": "全部通过"}],
    })
    assert st == 200 and g1.get("ok") and len(g1["goal"]["subtasks"]) == 2, f"create goal failed: {g1}"
    gid = g1["goal"]["id"]
    st, g2 = req("PATCH", f"/api/mirror/goals/{gid}", {
        "subtasks": [
            {"id": "s1", "title": "修补后端", "done": True},
            {"id": "s2", "title": "实机验证", "done": True},
        ],
    })
    assert st == 200 and g2.get("ok") and g2["goal"]["completed"] is True, f"goal subtasks auto-complete failed: {g2}"
    req("DELETE", f"/api/mirror/goals/{gid}")
    print("[PASS] P5-03 Goals 2A-Lite subtasks + milestones + deterministic completion")

    # 5. P4-05: Frontend direct image URL policy (no backend proxy, SVG blocked, valid data:image allowed)
    js_check = r"""
import { isRenderableImageUrl } from './web/js/utils/markdown.js';
if (!isRenderableImageUrl('https://example.com/photo.jpg')) throw new Error('https blocked');
if (!isRenderableImageUrl('data:image/png;base64,iVBORw0KGgo=')) throw new Error('data png blocked');
if (isRenderableImageUrl('data:image/svg+xml;base64,PHN2Zz4=')) throw new Error('svg allowed!');
if (isRenderableImageUrl('javascript:alert(1)')) throw new Error('js allowed!');
console.log('P405_OK');
"""
    out = subprocess.check_output(["node", "--input-type=module", "-e", js_check], text=True)
    assert "P405_OK" in out, f"P4-05 check failed: {out}"
    print("[PASS] P4-05 Direct frontend <img> policy (https + data:image allowed, SVG & javascript blocked)")

    # 6. Cache busting & frontend contract checks (P3-04, P4-01, P4-02, P4-06, P5-04, P5-05)
    st, html = req("GET", "/")
    assert "20261223p12" in str(html), "index.html missing ?v=20261223p12"
    with open("web/js/editorial-app.js", encoding="utf-8") as f:
        app_js = f.read()
    with open("web/js/editorial-pages.js", encoding="utf-8") as f:
        pages_js = f.read()
    assert "personaSelectEl" not in app_js, "personaSelectEl still present in editorial-app.js!"
    assert "top-progress-bar" in app_js and "enhanceRawLinks" in app_js and "persona-diff-box" in app_js and "jumpToApproval" in app_js
    assert "persona-card-grid" in pages_js and "parent_span_id" in pages_js and "102400" in pages_js and "activity-filmstrip" in pages_js and "goal-progress-bar" in pages_js and "150" in pages_js
    print("[PASS] Frontend v20261223p12 contracts (P3-04, P4-01, P4-02, P4-06, P5-03, P5-04, P5-05)")
    print("ALL_V26_CHECKS_PASSED (6/6)")


if __name__ == "__main__":
    main()
