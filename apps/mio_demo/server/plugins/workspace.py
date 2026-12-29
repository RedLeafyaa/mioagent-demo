"""L3 Plugin: Demo Workspace (Goals, Scheduled, Inbox, Skills, Library, Docs, Usage, Auth)."""

from __future__ import annotations

import asyncio
import base64
import datetime
from collections import deque
import hashlib
import hmac
import re
import secrets
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse
from zoneinfo import ZoneInfo

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse

from packages.l1_dsh_engine.engine import sanitize_segment
from packages.l2_agent_kernel.mcp_projector import resolve_safe_mcp_target
from packages.l2_agent_kernel.plugins import KernelPlugin, TenantContext
from packages.l2_agent_kernel.user_files import clean_filename, conv_slug, normalize_rel_path

SAFE_UID_RE = re.compile(r"^[A-Za-z0-9_.-]{3,64}$")
MAX_IMPORT_BYTES = 1024 * 1024  # 1 MB
GUEST_STORAGE_BYTES = 20 * 1024 * 1024      # 20 MB total quota for guest
ACCOUNT_STORAGE_BYTES = 100 * 1024 * 1024   # 100 MB total quota for account
MAX_SKILL_FETCH_BYTES = 256 * 1024          # 256 KB max remote SKILL.md
MAX_FETCH_IMAGE_BYTES = 10 * 1024 * 1024    # 10 MB max fetched remote image
_INLINE_IMAGE_MEDIA = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}

BUILTIN_PUBLIC_SKILLS: list[dict[str, Any]] = [
    {
        "id": "sk-builtin-research-brief",
        "name": "深度调研简报",
        "description": "当用户需要对比多家产品、调研市场或整理公开资料时，自动按「核心结论 → 关键对比表 → 来源链接」输出结构化简报。",
        "content": (
            "# 深度调研简报\n\n"
            "1. 先给出 3 条以内的核心结论，避免铺垫。\n"
            "2. 对多个方案/产品/地点用 Markdown 表格横向对比核心维度。\n"
            "3. 每条关键事实注明来源与查询时间；查不到的信息明确写「未公开」，严禁编造。\n"
        ),
        "category": "research",
        "origin": "builtin",
        "builtin": True,
        "version": "1.0.0",
        "sourceUrl": "",
    },
    {
        "id": "sk-builtin-travel-planner",
        "name": "行程与订位攻略",
        "description": "规划旅行日程、核查酒店/演出/餐厅实时信息并给出含时间线与预算区间的可执行方案。",
        "content": (
            "# 行程与订位攻略\n\n"
            "1. 优先核验真实营业时间、交通动线与预约渠道。\n"
            "2. 按天/时段拆解行程，标注每站交通耗时与备选方案。\n"
            "3. 关键订票/订位链接与注意事项单独汇总在文末。\n"
        ),
        "category": "travel",
        "origin": "builtin",
        "builtin": True,
        "version": "1.0.0",
        "sourceUrl": "",
    },
    {
        "id": "sk-builtin-daily-digest",
        "name": "每日资讯汇总",
        "description": "适合定时任务或每日简报：按主题聚类、去重并提炼 5~8 条高价值要点，附原文链接。",
        "content": (
            "# 每日资讯汇总\n\n"
            "1. 过滤重复与水文，保留最具信息增量的 5~8 条动态。\n"
            "2. 每条采用「一句话标题 + 2 句核心影响 + 原文链接」格式。\n"
            "3. 结尾附「今日值得关注的 1 个趋势」。\n"
        ),
        "category": "productivity",
        "origin": "builtin",
        "builtin": True,
        "version": "1.0.0",
        "sourceUrl": "",
    },
    {
        "id": "sk-builtin-writing-polish",
        "name": "公文与邮件润色",
        "description": "改写邮件、方案与汇报文档，支持商务正式、简洁直给或温和协作三种语气。",
        "content": (
            "# 公文与邮件润色\n\n"
            "1. 先明确核心诉求与受众，把结论和行动项前置。\n"
            "2. 删去冗余套话与重复修饰，保留关键数据与截止时间。\n"
            "3. 输出最终可直接发送的成稿，必要时附 1 条语气微调建议。\n"
        ),
        "category": "writing",
        "origin": "builtin",
        "builtin": True,
        "version": "1.0.0",
        "sourceUrl": "",
    },
]


def _normalize_github_raw_url(raw_url: str) -> str:
    u = str(raw_url or "").strip().rstrip("/")
    m = re.match(r"^https://github\.com/([^/]+)/([^/]+)/blob/([^/]+)/(.*)$", u, re.I)
    if m:
        return f"https://raw.githubusercontent.com/{m.group(1)}/{m.group(2)}/{m.group(3)}/{m.group(4)}"
    mt = re.match(r"^https://github\.com/([^/]+)/([^/]+)/tree/([^/]+)/(.*)$", u, re.I)
    if mt:
        sub = mt.group(4).rstrip("/")
        if not sub.lower().endswith(".md"):
            sub = f"{sub}/SKILL.md"
        return f"https://raw.githubusercontent.com/{mt.group(1)}/{mt.group(2)}/{mt.group(3)}/{sub}"
    return u


def _parse_skill_markdown(raw_text: str, fallback_name: str = "") -> tuple[str, str, str]:
    txt = str(raw_text or "").replace("\r\n", "\n").strip()
    name = ""
    desc = ""
    body = txt
    if txt.startswith("---\n"):
        end_idx = txt.find("\n---", 4)
        if end_idx > 0:
            fm = txt[4:end_idx]
            body = txt[end_idx + 4 :].lstrip("\n")
            for line in fm.splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    kl = k.strip().lower()
                    vv = v.strip().strip('"').strip("'")
                    if kl == "name" and vv:
                        name = vv[:80]
                    elif kl == "description" and vv:
                        desc = vv[:300]
    if not name:
        for line in body.splitlines():
            s = line.strip()
            if s.startswith("# "):
                name = s[2:].strip()[:80]
                break
    if not name:
        name = (fallback_name or "Imported Skill")[:80]
    if not desc:
        for line in body.splitlines():
            s = line.strip()
            if s and not s.startswith("#") and not s.startswith("```"):
                desc = s[:260]
                break
    return name, desc, body[:40000]


def _bump_patch_version(ver: str) -> str:
    parts = str(ver or "1.0.0").split(".")
    try:
        nums = [int(x) for x in parts[:3]]
        while len(nums) < 3:
            nums.append(0)
        nums[2] += 1
        return f"{nums[0]}.{nums[1]}.{nums[2]}"
    except Exception:
        return "1.0.1"


def _now_in_tz(tz_name: str) -> datetime.datetime:
    try:
        if tz_name:
            return datetime.datetime.now(ZoneInfo(tz_name))
    except Exception:
        pass
    return datetime.datetime.now()


def _cron_field_matches(field: str, value: int, min_v: int, max_v: int) -> bool:
    for part in field.split(","):
        part = part.strip()
        if not part:
            continue
        step = 1
        if "/" in part:
            base, step_s = part.split("/", 1)
            try:
                step = max(1, int(step_s))
            except ValueError:
                continue
        else:
            base = part
        if base == "*":
            if (value - min_v) % step == 0:
                return True
        elif "-" in base:
            lo_s, hi_s = base.split("-", 1)
            try:
                lo, hi = int(lo_s), int(hi_s)
            except ValueError:
                continue
            if lo <= value <= hi and (value - lo) % step == 0:
                return True
        else:
            try:
                if int(base) == value:
                    return True
            except ValueError:
                continue
    return False


def _cron_matches(expr: str, dt: datetime.datetime) -> bool:
    parts = (expr or "").strip().split()
    if len(parts) != 5:
        return False
    # Standard 5-field cron: minute hour day-of-month month day-of-week (0=Sun..6=Sat)
    dow = (dt.weekday() + 1) % 7
    return (
        _cron_field_matches(parts[0], dt.minute, 0, 59)
        and _cron_field_matches(parts[1], dt.hour, 0, 23)
        and _cron_field_matches(parts[2], dt.day, 1, 31)
        and _cron_field_matches(parts[3], dt.month, 1, 12)
        and _cron_field_matches(parts[4], dow, 0, 6)
    )


def _hash_password(password: str, salt: bytes | None = None) -> tuple[str, str]:
    s = salt or secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=s, n=16384, r=8, p=1, dklen=32)
    return s.hex(), dk.hex()


def _verify_password(password: str, salt_hex: str, expected_hex: str) -> bool:
    try:
        _, dk_hex = _hash_password(password, bytes.fromhex(salt_hex))
        return hmac.compare_digest(dk_hex, expected_hex)
    except Exception:
        return False


class WorkspacePlugin(KernelPlugin):
    name = "l3-workspace"

    def __init__(self, *, billing: Any = None) -> None:
        self._kernel: Any = None
        self._billing = billing
        self._scheduler_task: asyncio.Task[Any] | None = None
        self._running_jobs: set[str] = set()
        self._auth_rate_hits: dict[str, deque[float]] = {}

    async def on_startup(self, kernel: Any) -> None:
        self._kernel = kernel
        if self._scheduler_task is None or self._scheduler_task.done():
            self._scheduler_task = asyncio.create_task(self._scheduler_loop())

    async def on_shutdown(self) -> None:
        if self._scheduler_task and not self._scheduler_task.done():
            self._scheduler_task.cancel()
            try:
                await self._scheduler_task
            except asyncio.CancelledError:
                pass
        self._scheduler_task = None

    def _check_auth_rate_limit(self, key: str, *, max_attempts: int = 15, window_sec: float = 600.0) -> bool:
        now = time.time()
        if len(self._auth_rate_hits) > 2000:
            for k in [k for k, dq in self._auth_rate_hits.items() if not dq or (now - dq[-1]) > window_sec]:
                self._auth_rate_hits.pop(k, None)
        dq = self._auth_rate_hits.setdefault(key, deque())
        while dq and (now - dq[0]) > window_sec:
            dq.popleft()
        if len(dq) >= max_attempts:
            return False
        dq.append(now)
        return True

    def _quota_bytes_for(self, owner_key: str) -> tuple[int, str]:
        _, _, uid = owner_key.partition(":")
        is_guest = (not uid) or uid == "anon" or uid.startswith("guest_")
        return (GUEST_STORAGE_BYTES, "guest") if is_guest else (ACCOUNT_STORAGE_BYTES, "account")

    def _upload_dir(self, owner_key: str) -> Path:
        d = self._kernel.data_dir / "uploads" / sanitize_segment(owner_key, "anon")
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _calc_used_bytes(self, owner_key: str, items: list[dict[str, Any]]) -> int:
        up_dir = self._kernel.data_dir / "uploads" / sanitize_segment(owner_key, "anon")
        disk_total = 0
        if up_dir.is_dir():
            for p in up_dir.iterdir():
                if p.is_file():
                    try:
                        disk_total += p.stat().st_size
                    except OSError:
                        pass
        meta_total = sum(int(it.get("bytes") or it.get("size") or 0) for it in items if isinstance(it, dict))
        return max(disk_total, meta_total)

    def _load_shared_skills(self) -> list[dict[str, Any]]:
        raw = self._kernel.storage.get("shared_skills", "catalog", None)
        catalog: list[dict[str, Any]] = list(raw) if isinstance(raw, list) else []
        by_id = {str(x.get("id")): x for x in catalog if isinstance(x, dict) and x.get("id")}
        changed = False
        now_ms = int(time.time() * 1000)
        for bi in BUILTIN_PUBLIC_SKILLS:
            if bi["id"] not in by_id:
                rec = {
                    **bi,
                    "contentHash": hashlib.sha256(bi["content"].encode("utf-8")).hexdigest()[:16],
                    "createdAt": now_ms,
                    "updatedAt": now_ms,
                    "lastCheckedAt": 0,
                    "hasUpdate": False,
                }
                catalog.append(rec)
                by_id[bi["id"]] = rec
                changed = True
        if changed:
            self._kernel.storage.set("shared_skills", "catalog", catalog)
        return catalog

    def _save_shared_skills(self, catalog: list[dict[str, Any]]) -> None:
        self._kernel.storage.set("shared_skills", "catalog", catalog)

    def _user_skill_prefs(self, owner_key: str) -> dict[str, Any]:
        prefs = self._kernel.storage.get("user_skill_prefs", owner_key, None)
        if not isinstance(prefs, dict):
            prefs = {"enabled": [b["id"] for b in BUILTIN_PUBLIC_SKILLS[:2]], "disabled": []}
        prefs.setdefault("enabled", [])
        prefs.setdefault("disabled", [])
        return prefs

    async def _fetch_remote_skill(self, raw_url: str, *, etag: str = "", last_modified: str = "") -> dict[str, Any]:
        url = _normalize_github_raw_url(raw_url)
        ok, reason, pinned_ips = resolve_safe_mcp_target(url)
        if not ok:
            return {"ok": False, "error": "INVALID_URL", "message": reason}
        parsed = urlparse(url)
        domain = parsed.hostname or ""
        pin_ip = pinned_ips[0]
        ip_host = f"[{pin_ip}]" if ":" in pin_ip else pin_ip
        port_part = f":{parsed.port}" if parsed.port else ""
        path_part = parsed.path or "/"
        if parsed.query:
            path_part += f"?{parsed.query}"
        pinned_url = f"{parsed.scheme}://{ip_host}{port_part}{path_part}"
        req_headers = {"User-Agent": "MioAgentSkillFetcher/1.0", "Host": parsed.netloc or domain}
        if etag:
            req_headers["If-None-Match"] = etag
        if last_modified:
            req_headers["If-Modified-Since"] = last_modified
        req_ext = {"sni_hostname": domain} if parsed.scheme == "https" else {}
        try:
            async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
                async with client.stream("GET", pinned_url, headers=req_headers, extensions=req_ext) as resp:
                    if resp.status_code == 304:
                        return {"ok": True, "notModified": True, "url": url}
                    if resp.status_code >= 400:
                        return {"ok": False, "error": f"HTTP_{resp.status_code}", "message": f"远程地址返回 HTTP {resp.status_code}"}
                    chunks: list[bytes] = []
                    total = 0
                    async for ch in resp.aiter_bytes(8192):
                        chunks.append(ch)
                        total += len(ch)
                        if total > MAX_SKILL_FETCH_BYTES:
                            return {"ok": False, "error": "SKILL_TOO_LARGE", "message": "技能文件超过 256 KB 上限"}
                    text = b"".join(chunks).decode("utf-8", errors="ignore")
                    fallback_name = Path(parsed.path).stem or domain
                    name, desc, content = _parse_skill_markdown(text, fallback_name=fallback_name)
                    content_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()[:16]
                    return {
                        "ok": True,
                        "notModified": False,
                        "url": url,
                        "name": name,
                        "description": desc,
                        "content": content,
                        "contentHash": content_hash,
                        "etag": str(resp.headers.get("etag") or ""),
                        "lastModified": str(resp.headers.get("last-modified") or ""),
                    }
        except Exception as exc:
            mg = re.match(r"^https://raw\.githubusercontent\.com/([^/]+)/([^/]+)/([^/]+)/(.*)$", url, re.I)
            if mg:
                api_url = f"https://api.github.com/repos/{mg.group(1)}/{mg.group(2)}/contents/{mg.group(4)}?ref={mg.group(3)}"
                try:
                    async with httpx.AsyncClient(timeout=12.0, follow_redirects=True) as client:
                        ar = await client.get(api_url, headers={"User-Agent": "MioAgentSkillFetcher/1.0", "Accept": "application/vnd.github.raw+json"})
                    if ar.status_code == 200 and ar.text.strip():
                        text = ar.text[:MAX_SKILL_FETCH_BYTES]
                        fallback_name = Path(urlparse(url).path).stem or "remote-skill"
                        name, desc, content = _parse_skill_markdown(text, fallback_name=fallback_name)
                        return {
                            "ok": True, "notModified": False, "url": url, "name": name or fallback_name, "description": desc,
                            "content": content, "contentHash": hashlib.sha256(content.encode("utf-8")).hexdigest()[:16],
                            "etag": str(ar.headers.get("etag") or ""), "lastModified": str(ar.headers.get("last-modified") or ""),
                        }
                except Exception:
                    pass
            return {"ok": False, "error": "FETCH_FAILED", "message": f"无法拉取远程技能：{exc}"}

    async def before_prompt(self, ctx: TenantContext, prompt_parts: list[str]) -> list[str]:
        if not self._kernel:
            return prompt_parts
        parts = list(prompt_parts)
        catalog = self._load_shared_skills()
        prefs = self._user_skill_prefs(ctx.owner_key)
        enabled_set = set(prefs.get("enabled") or [])
        active_skills = [s for s in catalog if s.get("id") in enabled_set]
        if not active_skills:
            return parts
        use_en = ctx.lang == "en"
        header = "[Enabled Shared Skills]" if use_en else "[已启用的公共技能目录]"
        lines = [f"- {s.get('name')}: {s.get('description') or ''}" for s in active_skills[:16]]
        parts.append(f"{header}\n" + "\n".join(lines))
        user_prompt = str(ctx.extra.get("prompt") or "").strip().lower()
        if user_prompt:
            loaded_bodies: list[str] = []
            for s in active_skills:
                sname = str(s.get("name") or "").strip().lower()
                sid = str(s.get("id") or "").strip().lower()
                sdesc = str(s.get("description") or "").strip().lower()
                body = str(s.get("content") or s.get("prompt") or "").strip()
                if not body:
                    continue
                hit = (sname and sname in user_prompt) or (sid and sid in user_prompt)
                if not hit and sdesc:
                    kws = [w for w in re.findall(r"[a-z0-9]{3,}|[\u4e00-\u9fff]{2,}", sname + " " + sdesc)]
                    overlap = sum(1 for w in set(kws) if w in user_prompt)
                    hit = overlap >= 2
                if hit:
                    loaded_bodies.append(f"### Skill: {s.get('name')} (v{s.get('version') or '1.0.0'})\n{body[:4000]}")
                if len(loaded_bodies) >= 2:
                    break
            if loaded_bodies:
                body_hdr = "[Loaded Skill Instructions]" if use_en else "[已按需加载的技能规范]"
                parts.append(f"{body_hdr}\n" + "\n\n".join(loaded_bodies))
        return parts

    async def _execute_scheduled_job(self, owner_key: str, job_id: str, *, trigger: str = "cron") -> dict[str, Any]:
        if not self._kernel:
            return {"ok": False, "error": "KERNEL_NOT_READY"}
        lock_key = f"{owner_key}:{job_id}"
        if lock_key in self._running_jobs:
            return {"ok": False, "error": "ALREADY_RUNNING"}
        self._running_jobs.add(lock_key)
        try:
            items = self._kernel.storage.get("scheduled", owner_key, [])
            job = next((x for x in items if x.get("id") == job_id), None)
            if not job:
                return {"ok": False, "error": "JOB_NOT_FOUND"}
            tenant_id, _, user_id = owner_key.partition(":")
            target_mode = str(job.get("targetMode") or "new_reuse")
            now_ms = int(time.time() * 1000)
            recreated_notice = ""

            if target_mode == "main":
                target_conv_id = "main"
            elif target_mode == "new_each":
                target_conv_id = f"conv-sch-{job_id}-{secrets.token_hex(3)}"
            else:
                # new_reuse: reuse bound conversation if still alive; auto-recreate if deleted!
                bound_id = str(job.get("boundConversationId") or "").strip()
                was_deleted = bool(job.get("boundConversationDeleted"))
                if bound_id and not was_deleted:
                    target_conv_id = bound_id
                else:
                    target_conv_id = f"conv-sch-{job_id}-{secrets.token_hex(3)}"
                    if was_deleted:
                        recreated_notice = "原复用会话已被删除，系统已自动新建会话并重新绑定继续执行。"

            ctx = TenantContext(
                tenant_id=tenant_id or "default",
                user_id=user_id or "anon",
                conversation_id=target_conv_id,
                lang="zh-CN",
            )
            if self._billing is not None:
                mode = "guest" if (ctx.user_id.startswith("guest_") or ctx.user_id == "anon") else "account"
                q_ok, q_reason = self._billing.check_quota_allowed(owner_key, mode=mode)
                if not q_ok:
                    return {"ok": False, "error": "QUOTA_EXCEEDED", "message": q_reason}
            prompt = str(job.get("prompt") or "").strip()
            result = await self._kernel.run_background_prompt(ctx, prompt)
            ok = bool(result.get("ok"))
            output_text = str(result.get("finalText") or result.get("error") or "").strip()
            tz_now = _now_in_tz(str(job.get("timezone") or ""))

            # Append into target conversation history so user can open it directly
            conv_key = f"{owner_key}:{target_conv_id}"
            conv_hist = self._kernel.storage.get("conversations", conv_key, [])
            if not isinstance(conv_hist, list):
                conv_hist = []
            conv_hist.append({"role": "user", "text": f"[定时任务 · {job.get('title') or job_id}] {prompt}", "ts": now_ms})
            conv_hist.append({"role": "assistant", "text": (f"{recreated_notice}\n\n{output_text}" if recreated_notice else output_text) or ("执行成功" if ok else "执行失败"), "ts": now_ms + 1})
            self._kernel.storage.set("conversations", conv_key, conv_hist[-80:])

            # Re-read latest scheduled list before writing back
            latest_items = self._kernel.storage.get("scheduled", owner_key, [])
            auto_paused_now = False
            for it in latest_items:
                if it.get("id") == job_id:
                    it["lastRunAt"] = now_ms
                    it["lastStatus"] = "done" if ok else "error"
                    it["lastTrigger"] = trigger
                    it["lastOutput"] = output_text[:600]
                    it["lastConversationId"] = target_conv_id
                    if target_mode == "new_reuse":
                        it["boundConversationId"] = target_conv_id
                        it["boundConversationDeleted"] = False
                    it["runCount"] = int(it.get("runCount") or 0) + 1
                    it["lastRunMinute"] = tz_now.strftime("%Y-%m-%d %H:%M")
                    if str(it.get("frequency") or "") == "once" and trigger == "cron":
                        it["enabled"] = False
                    if ok:
                        it["consecutiveFailures"] = 0
                    else:
                        fails = int(it.get("consecutiveFailures") or 0) + 1
                        it["consecutiveFailures"] = fails
                        if fails >= 3:
                            it["enabled"] = False
                            it["autoPaused"] = True
                            auto_paused_now = True
            self._kernel.storage.set("scheduled", owner_key, latest_items)

            # Deliver result into user's Inbox
            inbox = self._kernel.storage.get("inbox", owner_key, [])
            body_txt = (f"{recreated_notice}\n\n" if recreated_notice else "") + (output_text[:1200] or ("执行成功" if ok else "执行失败"))
            inbox.insert(
                0,
                {
                    "id": f"inb-{secrets.token_hex(5)}",
                    "title": f"[定时任务] {job.get('title') or job_id}",
                    "body": body_txt,
                    "kind": "scheduled",
                    "category": "results",
                    "jobId": job_id,
                    "conversationId": target_conv_id,
                    "status": "done" if ok else "error",
                    "read": False,
                    "createdAt": now_ms,
                },
            )
            if auto_paused_now:
                inbox.insert(
                    0,
                    {
                        "id": f"inb-{secrets.token_hex(5)}",
                        "title": f"[定时任务已自动暂停] {job.get('title') or job_id}",
                        "body": f"该定时任务已连续失败 3 次，系统已自动暂停以避免无效重试。最近错误：{output_text[:300] or '执行失败'}",
                        "kind": "scheduled_paused",
                        "category": "pending",
                        "jobId": job_id,
                        "status": "paused",
                        "read": False,
                        "createdAt": now_ms + 1,
                    },
                )
            self._kernel.storage.set("inbox", owner_key, inbox[:100])
            try:
                await self._kernel.ws_hub.broadcast_owner(
                    owner_key,
                    {
                        "type": "inbox_updated",
                        "autoPaused": auto_paused_now,
                        "jobId": job_id,
                        "conversationId": target_conv_id,
                        "recreated": bool(recreated_notice),
                    },
                )
            except Exception:
                pass
            return {
                "ok": ok,
                "jobId": job_id,
                "conversationId": target_conv_id,
                "recreated": bool(recreated_notice),
                "status": "done" if ok else "error",
                "autoPaused": auto_paused_now,
                "output": output_text[:600],
            }
        finally:
            self._running_jobs.discard(lock_key)

    async def _scheduler_loop(self) -> None:
        while True:
            try:
                await asyncio.sleep(30)
                if not self._kernel:
                    continue
                for owner_key in self._kernel.storage.list_keys("scheduled"):
                    items = self._kernel.storage.get("scheduled", owner_key, [])
                    if not isinstance(items, list):
                        continue
                    for job in items:
                        if not isinstance(job, dict) or not job.get("enabled", True):
                            continue
                        tz_now = _now_in_tz(str(job.get("timezone") or ""))
                        minute_key = tz_now.strftime("%Y-%m-%d %H:%M")
                        if job.get("lastRunMinute") == minute_key:
                            continue
                        freq = str(job.get("frequency") or "").strip().lower()
                        should_run = False
                        if freq == "once":
                            run_date = str(job.get("runDate") or "").strip()
                            run_time = str(job.get("runTime") or "").strip()[:5]
                            if run_date and run_time and minute_key == f"{run_date} {run_time}":
                                should_run = True
                        elif _cron_matches(str(job.get("cron") or ""), tz_now):
                            should_run = True
                        if should_run:
                            jid = str(job.get("id") or "")
                            if jid:
                                asyncio.create_task(self._execute_scheduled_job(owner_key, jid, trigger="cron"))
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(5)

    def _get_quota(self, owner_key: str, *, mode: str = "guest") -> dict[str, Any] | None:
        if self._billing is None:
            return None
        return self._billing.get_quota_status(owner_key, mode=mode)

    async def on_task_event(self, ctx: TenantContext, event: dict[str, Any]) -> None:
        # Customer billing & quota accounting is handled by L3 BillingPlugin.
        return

    def register_routes(self, app: FastAPI, kernel: Any) -> None:
        self._kernel = kernel

        # ---- Shared Public Skills (deduplicated registry + update checks) ----
        @app.get("/api/mirror/skills")
        async def list_skills(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            catalog = self._load_shared_skills()
            prefs = self._user_skill_prefs(ctx.owner_key)
            enabled_set = set(prefs.get("enabled") or [])
            # Count active subscribers across users
            sub_counts: dict[str, int] = {}
            for ok_key in kernel.storage.list_keys("user_skill_prefs"):
                up = kernel.storage.get("user_skill_prefs", ok_key, {})
                for sid in (up.get("enabled") or []) if isinstance(up, dict) else []:
                    sub_counts[str(sid)] = sub_counts.get(str(sid), 0) + 1
            out = []
            for s in catalog:
                sid = str(s.get("id") or "")
                out.append({
                    **s,
                    "enabled": sid in enabled_set,
                    "subscribers": max(1 if sid in enabled_set else 0, sub_counts.get(sid, 0)),
                    "canDelete": not bool(s.get("builtin")) and (str(s.get("createdBy") or "") == ctx.owner_key or sub_counts.get(sid, 0) <= 1),
                })
            return {"ok": True, "skills": out, "shared": True}

        @app.post("/api/mirror/skills/preview-url")
        async def preview_skill_url(request: Request) -> JSONResponse:
            await kernel.resolve_ctx(request)
            body = await request.json()
            raw_url = str(body.get("url") or "").strip()
            if not raw_url:
                return JSONResponse({"ok": False, "error": "URL_REQUIRED", "message": "请输入技能链接（SKILL.md 或 GitHub 地址）"}, status_code=400)
            res = await self._fetch_remote_skill(raw_url)
            if not res.get("ok"):
                return JSONResponse(res, status_code=400)
            norm_url = res["url"]
            catalog = self._load_shared_skills()
            existing = next((x for x in catalog if str(x.get("sourceUrl") or "") == norm_url), None)
            return JSONResponse({
                "ok": True,
                "preview": {
                    "name": res["name"],
                    "description": res["description"],
                    "content": res["content"],
                    "sourceUrl": norm_url,
                    "contentHash": res["contentHash"],
                    "etag": res.get("etag") or "",
                    "lastModified": res.get("lastModified") or "",
                    "alreadyExists": bool(existing),
                    "existingId": existing.get("id") if existing else "",
                    "existingVersion": existing.get("version") if existing else "",
                },
            })

        @app.post("/api/mirror/skills")
        async def add_skill(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            catalog = self._load_shared_skills()
            prefs = self._user_skill_prefs(ctx.owner_key)
            now_ms = int(time.time() * 1000)
            source_url = _normalize_github_raw_url(str(body.get("sourceUrl") or body.get("url") or "").strip())
            name = str(body.get("name") or "").strip()[:80]
            description = str(body.get("description") or "").strip()[:300]
            content = str(body.get("content") or body.get("prompt") or "").strip()[:40000]

            # If only URL is provided, fetch & parse automatically
            fetched_meta: dict[str, Any] = {}
            if source_url and not content:
                fetched_meta = await self._fetch_remote_skill(source_url)
                if not fetched_meta.get("ok"):
                    return JSONResponse(fetched_meta, status_code=400)
                source_url = fetched_meta["url"]
                name = name or fetched_meta["name"]
                description = description or fetched_meta["description"]
                content = fetched_meta["content"]

            if not name:
                return JSONResponse({"ok": False, "error": "NAME_REQUIRED", "message": "请输入技能名称"}, status_code=400)

            # Deduplicate in public shared registry by canonical sourceUrl or exact name+origin
            existing = None
            if source_url:
                existing = next((x for x in catalog if str(x.get("sourceUrl") or "") == source_url), None)
            if existing is not None:
                # Re-use existing public skill; update content if newer hash provided
                new_hash = hashlib.sha256((content or existing.get("content") or "").encode("utf-8")).hexdigest()[:16]
                if content and new_hash != existing.get("contentHash"):
                    existing["content"] = content
                    existing["description"] = description or existing.get("description") or ""
                    existing["contentHash"] = new_hash
                    existing["version"] = _bump_patch_version(existing.get("version") or "1.0.0")
                    existing["updatedAt"] = now_ms
                    existing["hasUpdate"] = False
                    self._save_shared_skills(catalog)
                sid = str(existing["id"])
                if sid not in prefs["enabled"]:
                    prefs["enabled"].append(sid)
                prefs["disabled"] = [x for x in prefs["disabled"] if x != sid]
                kernel.storage.set("user_skill_prefs", ctx.owner_key, prefs)
                return JSONResponse({"ok": True, "skill": {**existing, "enabled": True}, "reusedShared": True})

            item = {
                "id": f"sk-{secrets.token_hex(5)}",
                "name": name,
                "description": description or name,
                "content": content or description or name,
                "prompt": content or description or name,
                "category": str(body.get("category") or ("remote" if source_url else "custom"))[:32],
                "origin": "remote" if source_url else "custom",
                "builtin": False,
                "sourceUrl": source_url,
                "version": "1.0.0",
                "contentHash": hashlib.sha256((content or description or name).encode("utf-8")).hexdigest()[:16],
                "etag": str(body.get("etag") or fetched_meta.get("etag") or ""),
                "lastModified": str(body.get("lastModified") or fetched_meta.get("lastModified") or ""),
                "createdBy": ctx.owner_key,
                "createdAt": now_ms,
                "updatedAt": now_ms,
                "lastCheckedAt": now_ms if source_url else 0,
                "hasUpdate": False,
            }
            catalog.insert(0, item)
            self._save_shared_skills(catalog)
            if item["id"] not in prefs["enabled"]:
                prefs["enabled"].append(item["id"])
            kernel.storage.set("user_skill_prefs", ctx.owner_key, prefs)
            return JSONResponse({"ok": True, "skill": {**item, "enabled": True}, "reusedShared": False})

        @app.post("/api/mirror/skills/{skill_id}/toggle")
        async def toggle_skill(request: Request, skill_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            en_flag = bool(body.get("enabled"))
            prefs = self._user_skill_prefs(ctx.owner_key)
            if en_flag:
                if skill_id not in prefs["enabled"]:
                    prefs["enabled"].append(skill_id)
                prefs["disabled"] = [x for x in prefs["disabled"] if x != skill_id]
            else:
                prefs["enabled"] = [x for x in prefs["enabled"] if x != skill_id]
                if skill_id not in prefs["disabled"]:
                    prefs["disabled"].append(skill_id)
            kernel.storage.set("user_skill_prefs", ctx.owner_key, prefs)
            return {"ok": True, "enabled": en_flag}

        @app.put("/api/mirror/skills/{skill_id}")
        async def update_skill(request: Request, skill_id: str) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            catalog = self._load_shared_skills()
            target = next((x for x in catalog if x.get("id") == skill_id), None)
            if not target:
                return JSONResponse({"ok": False, "error": "SKILL_NOT_FOUND"}, status_code=404)
            if target.get("builtin"):
                return JSONResponse({"ok": False, "error": "BUILTIN_READONLY", "message": "内置公共技能不可修改内容"}, status_code=403)
            if "name" in body and str(body["name"]).strip():
                target["name"] = str(body["name"]).strip()[:80]
            if "description" in body:
                target["description"] = str(body["description"] or "").strip()[:300]
            if "content" in body or "prompt" in body:
                new_content = str(body.get("content") if "content" in body else body.get("prompt") or "").strip()[:40000]
                target["content"] = new_content
                target["prompt"] = new_content
                target["contentHash"] = hashlib.sha256(new_content.encode("utf-8")).hexdigest()[:16]
            target["version"] = _bump_patch_version(target.get("version") or "1.0.0")
            target["updatedAt"] = int(time.time() * 1000)
            self._save_shared_skills(catalog)
            return JSONResponse({"ok": True, "skill": target})

        @app.post("/api/mirror/skills/{skill_id}/check-update")
        async def check_skill_update(request: Request, skill_id: str) -> JSONResponse:
            await kernel.resolve_ctx(request)
            try:
                body = await request.json()
            except Exception:
                body = {}
            apply_now = bool(body.get("apply"))
            catalog = self._load_shared_skills()
            target = next((x for x in catalog if x.get("id") == skill_id), None)
            if not target:
                return JSONResponse({"ok": False, "error": "SKILL_NOT_FOUND"}, status_code=404)
            src = str(target.get("sourceUrl") or "").strip()
            if not src:
                return JSONResponse({"ok": True, "hasUpdate": False, "message": "非远程链接技能，无需在线检查"})
            res = await self._fetch_remote_skill(
                src,
                etag="" if apply_now else str(target.get("etag") or ""),
                last_modified="" if apply_now else str(target.get("lastModified") or ""),
            )
            now_ms = int(time.time() * 1000)
            target["lastCheckedAt"] = now_ms
            if not res.get("ok"):
                self._save_shared_skills(catalog)
                return JSONResponse(res, status_code=400)
            if res.get("notModified") or res.get("contentHash") == target.get("contentHash"):
                target["hasUpdate"] = False
                self._save_shared_skills(catalog)
                return JSONResponse({"ok": True, "hasUpdate": False, "version": target.get("version")})
            if apply_now:
                target["name"] = res["name"] or target["name"]
                target["description"] = res["description"] or target["description"]
                target["content"] = res["content"]
                target["prompt"] = res["content"]
                target["contentHash"] = res["contentHash"]
                target["etag"] = res.get("etag") or ""
                target["lastModified"] = res.get("lastModified") or ""
                target["version"] = _bump_patch_version(target.get("version") or "1.0.0")
                target["updatedAt"] = now_ms
                target["hasUpdate"] = False
                self._save_shared_skills(catalog)
                return JSONResponse({"ok": True, "updated": True, "hasUpdate": False, "skill": target})
            target["hasUpdate"] = True
            self._save_shared_skills(catalog)
            return JSONResponse({
                "ok": True,
                "hasUpdate": True,
                "currentVersion": target.get("version"),
                "latestHash": res.get("contentHash"),
                "latestDescription": res.get("description"),
            })

        @app.post("/api/mirror/skills/check-updates")
        async def check_all_skill_updates(request: Request) -> dict[str, Any]:
            await kernel.resolve_ctx(request)
            catalog = self._load_shared_skills()
            checked = 0
            updates = 0
            now_ms = int(time.time() * 1000)
            for s in catalog:
                src = str(s.get("sourceUrl") or "").strip()
                if not src:
                    continue
                checked += 1
                res = await self._fetch_remote_skill(src, etag=str(s.get("etag") or ""), last_modified=str(s.get("lastModified") or ""))
                s["lastCheckedAt"] = now_ms
                if res.get("ok") and not res.get("notModified") and res.get("contentHash") != s.get("contentHash"):
                    s["hasUpdate"] = True
                    updates += 1
                elif res.get("ok"):
                    s["hasUpdate"] = False
            self._save_shared_skills(catalog)
            return {"ok": True, "checked": checked, "updatesFound": updates}

        @app.delete("/api/mirror/skills/{skill_id}")
        async def delete_skill(request: Request, skill_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            prefs = self._user_skill_prefs(ctx.owner_key)
            prefs["enabled"] = [x for x in prefs["enabled"] if x != skill_id]
            kernel.storage.set("user_skill_prefs", ctx.owner_key, prefs)
            catalog = self._load_shared_skills()
            target = next((x for x in catalog if x.get("id") == skill_id), None)
            if target and not target.get("builtin"):
                # Only remove from public catalog if no other users still enable it
                other_users = 0
                for ok_key in kernel.storage.list_keys("user_skill_prefs"):
                    if ok_key == ctx.owner_key:
                        continue
                    up = kernel.storage.get("user_skill_prefs", ok_key, {})
                    if isinstance(up, dict) and skill_id in (up.get("enabled") or []):
                        other_users += 1
                if other_users == 0:
                    catalog = [x for x in catalog if x.get("id") != skill_id]
                    self._save_shared_skills(catalog)
            return {"ok": True}

        # ---- Scheduled ----
        @app.get("/api/mirror/scheduled")
        async def list_scheduled(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "items": kernel.storage.get("scheduled", ctx.owner_key, [])}

        @app.post("/api/mirror/scheduled")
        async def add_scheduled(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            if ctx.user_id == "anon":
                return JSONResponse({"ok": False, "error": "AUTH_REQUIRED", "message": "请先登录或开启试用后再创建定时任务"}, status_code=401)
            body = await request.json()
            items = kernel.storage.get("scheduled", ctx.owner_key, [])
            max_jobs = 2 if ctx.user_id.startswith("guest_") else 20
            if len(items) >= max_jobs:
                return JSONResponse({"ok": False, "error": "SCHEDULE_LIMIT", "message": f"定时任务数量已达上限（最多 {max_jobs} 条）"}, status_code=429)
            frequency = str(body.get("frequency") or "daily").strip().lower()
            if frequency not in ("once", "daily", "weekly", "hourly"):
                frequency = "daily"
            target_mode = str(body.get("targetMode") or "new_reuse").strip().lower()
            if target_mode not in ("main", "new_reuse", "new_each"):
                target_mode = "new_reuse"
            run_date = str(body.get("runDate") or "").strip()[:16]
            run_time = str(body.get("runTime") or "09:00").strip()[:8]
            weekday = str(body.get("weekday") or "1").strip()[:2]
            tz_name = str(body.get("timezone") or "").strip()[:64]
            if not tz_name:
                prefs = kernel.storage.get("preferences", ctx.owner_key, {})
                tz_name = str((prefs or {}).get("timezone") or "Asia/Shanghai")
            cron_expr = str(body.get("cron") or "0 9 * * *").strip()
            parts = cron_expr.split()
            if len(parts) != 5:
                return JSONResponse({"ok": False, "error": "INVALID_CRON", "message": "定时配置格式无效"}, status_code=400)
            min_hits = sum(1 for m in range(60) if _cron_field_matches(parts[0], m, 0, 59))
            if min_hits > 12:
                return JSONResponse({"ok": False, "error": "CRON_TOO_FREQUENT", "message": "定时任务最小执行间隔不得低于 5 分钟"}, status_code=400)
            item = {
                "id": f"sch-{secrets.token_hex(5)}",
                "title": str(body.get("title") or "").strip()[:120],
                "cron": cron_expr,
                "frequency": frequency,
                "runDate": run_date,
                "runTime": run_time,
                "weekday": weekday,
                "timezone": tz_name,
                "targetMode": target_mode,
                "boundConversationId": "",
                "boundConversationDeleted": False,
                "prompt": str(body.get("prompt") or "")[:4000],
                "enabled": True,
                "createdAt": int(time.time() * 1000),
            }
            items.insert(0, item)
            kernel.storage.set("scheduled", ctx.owner_key, items)
            return JSONResponse({"ok": True, "item": item})

        @app.put("/api/mirror/scheduled/{job_id}")
        async def update_scheduled(request: Request, job_id: str) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("scheduled", ctx.owner_key, [])
            target = next((x for x in items if x.get("id") == job_id), None)
            if not target:
                return JSONResponse({"ok": False, "error": "JOB_NOT_FOUND"}, status_code=404)
            for k in ("title", "prompt", "cron", "frequency", "runDate", "runTime", "weekday", "timezone", "targetMode"):
                if k in body and body[k] is not None:
                    target[k] = str(body[k]).strip()
            kernel.storage.set("scheduled", ctx.owner_key, items)
            return JSONResponse({"ok": True, "item": target})

        @app.post("/api/mirror/scheduled/unbind-conversation")
        async def unbind_scheduled_conversation(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            conv_id = str(body.get("conversationId") or "").strip()
            if not conv_id:
                return {"ok": True, "affected": []}
            items = kernel.storage.get("scheduled", ctx.owner_key, [])
            affected: list[dict[str, str]] = []
            changed = False
            for it in items:
                if str(it.get("boundConversationId") or "") == conv_id:
                    it["boundConversationId"] = ""
                    it["boundConversationDeleted"] = True
                    affected.append({"id": str(it.get("id") or ""), "title": str(it.get("title") or "")})
                    changed = True
            if changed:
                kernel.storage.set("scheduled", ctx.owner_key, items)
            return {"ok": True, "affected": affected}

        @app.post("/api/mirror/scheduled/{job_id}/toggle")
        async def toggle_scheduled(request: Request, job_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("scheduled", ctx.owner_key, [])
            for it in items:
                if it.get("id") == job_id:
                    it["enabled"] = bool(body.get("enabled"))
            kernel.storage.set("scheduled", ctx.owner_key, items)
            return {"ok": True}

        @app.delete("/api/mirror/scheduled/{job_id}")
        async def delete_scheduled(request: Request, job_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = [x for x in kernel.storage.get("scheduled", ctx.owner_key, []) if x.get("id") != job_id]
            kernel.storage.set("scheduled", ctx.owner_key, items)
            return {"ok": True}

        @app.post("/api/mirror/scheduled/{job_id}/run")
        async def run_scheduled_now(request: Request, job_id: str) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            res = await self._execute_scheduled_job(ctx.owner_key, job_id, trigger="manual")
            status_code = 200 if res.get("ok") else (404 if res.get("error") == "JOB_NOT_FOUND" else 500)
            return JSONResponse(res, status_code=status_code)

        # ---- Library & Artifacts ----
        @app.get("/api/mirror/library")
        async def list_library(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "items": kernel.storage.get("library", ctx.owner_key, [])}

        @app.post("/api/mirror/library")
        async def add_library(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("library", ctx.owner_key, [])
            item = {
                "id": f"lib-{secrets.token_hex(5)}",
                "title": str(body.get("title") or "").strip(),
                "content": str(body.get("content") or ""),
                "kind": str(body.get("kind") or "note"),
                "createdAt": int(time.time() * 1000),
            }
            items.insert(0, item)
            kernel.storage.set("library", ctx.owner_key, items)
            return {"ok": True, "item": item}

        @app.delete("/api/mirror/library/{item_id}")
        async def delete_library(request: Request, item_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = [x for x in kernel.storage.get("library", ctx.owner_key, []) if x.get("id") != item_id]
            kernel.storage.set("library", ctx.owner_key, items)
            return {"ok": True}

        @app.get("/api/mirror/artifacts")
        async def list_artifacts(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = kernel.storage.get("uploads", ctx.owner_key, [])
            if not isinstance(items, list):
                items = []
            norm = [
                {
                    **it,
                    "name": it.get("filename") or it.get("name") or it.get("id") or "file",
                    "size": int(it.get("bytes") or it.get("size") or 0),
                }
                for it in items
                if isinstance(it, dict)
            ]
            quota_bytes, mode = self._quota_bytes_for(ctx.owner_key)
            used_bytes = self._calc_used_bytes(ctx.owner_key, norm)
            return {
                "ok": True,
                "artifacts": norm,
                "storage": {
                    "usedBytes": used_bytes,
                    "quotaBytes": quota_bytes,
                    "mode": mode,
                    "count": len(norm),
                },
            }

        @app.get("/api/mirror/artifacts/download")
        async def download_artifact(request: Request, id: str = "", path: str = "") -> Any:
            ctx = await kernel.resolve_ctx(request)
            key = (id or path or "").strip()
            up_dir = kernel.data_dir / "uploads" / sanitize_segment(ctx.owner_key, "anon")
            meta_items = kernel.storage.get("uploads", ctx.owner_key, [])
            meta_by_id = {str(it.get("id") or ""): it for it in meta_items if isinstance(it, dict)}
            if key and up_dir.is_dir():
                safe_key = sanitize_segment(key, "")
                meta = meta_by_id.get(key) or meta_by_id.get(safe_key)
                if meta and meta.get("diskName"):
                    cand = up_dir / str(meta["diskName"])
                    if cand.is_file():
                        return FileResponse(path=str(cand), filename=str(meta.get("filename") or cand.name))
                for p in up_dir.iterdir():
                    if not p.is_file():
                        continue
                    if p.name.startswith(f"{safe_key}-") or p.name == safe_key or p.name.endswith(f"-{safe_key}"):
                        dl_name = (
                            str(meta.get("filename"))
                            if meta and meta.get("filename")
                            else (p.name.split("-", 2)[-1] if p.name.startswith("up-") and p.name.count("-") >= 2 else p.name)
                        )
                        return FileResponse(path=str(p), filename=dl_name)
            return JSONResponse({"ok": False, "error": "ARTIFACT_NOT_FOUND"}, status_code=404)

        def _delete_artifact_impl(owner_key: str, key: str) -> tuple[bool, int]:
            items = kernel.storage.get("uploads", owner_key, [])
            if not isinstance(items, list):
                items = []
            safe_key = sanitize_segment(key, "")
            kept = []
            removed_ids: set[str] = set()
            for it in items:
                iid = str(it.get("id") or "")
                fname = str(it.get("filename") or it.get("name") or "")
                if iid == key or iid == safe_key or fname == key:
                    removed_ids.add(iid or safe_key)
                else:
                    kept.append(it)
            up_dir = kernel.data_dir / "uploads" / sanitize_segment(owner_key, "anon")
            deleted_disk = False
            if up_dir.is_dir():
                for p in list(up_dir.iterdir()):
                    if not p.is_file():
                        continue
                    if any(p.name.startswith(f"{sanitize_segment(rid, '')}-") for rid in removed_ids if rid) or (
                        safe_key and (p.name.startswith(f"{safe_key}-") or p.name == safe_key)
                    ):
                        try:
                            p.unlink()
                            deleted_disk = True
                        except OSError:
                            pass
            kernel.storage.set("uploads", owner_key, kept)
            return bool(removed_ids or deleted_disk), self._calc_used_bytes(owner_key, kept)

        @app.delete("/api/mirror/artifacts/{artifact_id}")
        async def delete_artifact_by_id(request: Request, artifact_id: str) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            deleted, used_bytes = _delete_artifact_impl(ctx.owner_key, artifact_id)
            quota_bytes, mode = self._quota_bytes_for(ctx.owner_key)
            return JSONResponse({"ok": True, "deleted": deleted, "storage": {"usedBytes": used_bytes, "quotaBytes": quota_bytes, "mode": mode}})

        @app.delete("/api/mirror/artifacts")
        async def delete_artifact_by_query(request: Request, id: str = "", path: str = "") -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            deleted, used_bytes = _delete_artifact_impl(ctx.owner_key, (id or path or "").strip())
            quota_bytes, mode = self._quota_bytes_for(ctx.owner_key)
            return JSONResponse({"ok": True, "deleted": deleted, "storage": {"usedBytes": used_bytes, "quotaBytes": quota_bytes, "mode": mode}})

        # ---- Two-Tier Per-User File Manager (Permanent Vault + 24h Temp Space) ----
        def _split_scope_path(raw_path: str, default_scope: str = "vault") -> tuple[str, str]:
            p = str(raw_path or "").replace("\\", "/").strip().lstrip("/")
            if p == "vault" or p.startswith("vault/"):
                return "vault", p[6:] if p.startswith("vault/") else ""
            if p == "temp" or p.startswith("temp/"):
                return "temp", p[5:] if p.startswith("temp/") else ""
            return ("temp" if str(default_scope).lower() == "temp" else "vault"), p

        @app.get("/api/mirror/files")
        async def list_user_files(
            request: Request,
            scope: str = "vault",
            path: str = "",
            recursive: int = 0,
            currentConversationOnly: int = 0,
        ) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            fs = kernel.file_store
            sc_raw = str(scope or "vault").strip().lower()
            try:
                if sc_raw == "all":
                    v = fs.list_dir(ctx.owner_key, scope="vault", rel_path="", recursive=bool(recursive))
                    t_rel = conv_slug(ctx.conversation_id) if currentConversationOnly else ""
                    t = fs.list_dir(ctx.owner_key, scope="temp", rel_path=t_rel, recursive=bool(recursive))
                    return JSONResponse({
                        "ok": True,
                        "scope": "all",
                        "vault": v["entries"],
                        "temp": t["entries"],
                        "currentConversationFolder": conv_slug(ctx.conversation_id),
                        "storage": v["storage"],
                    })
                sc = "temp" if sc_raw == "temp" else "vault"
                rel = str(path or "").strip()
                if sc == "temp" and currentConversationOnly and not rel:
                    rel = conv_slug(ctx.conversation_id)
                data = fs.list_dir(ctx.owner_key, scope=sc, rel_path=rel, recursive=bool(recursive))
                return JSONResponse({"ok": True, "currentConversationFolder": conv_slug(ctx.conversation_id), **data})
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        @app.post("/api/mirror/files/mkdir")
        async def mkdir_user_files(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            sc, rel = _split_scope_path(str(body.get("path") or ""), str(body.get("scope") or "vault"))
            try:
                res = kernel.file_store.mkdir(ctx.owner_key, sc, rel)
                return JSONResponse({"ok": True, **res, "storage": kernel.file_store.storage_summary(ctx.owner_key)})
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": str(exc), "message": "文件夹名称无效"}, status_code=400)

        @app.post("/api/mirror/files/upload")
        async def upload_user_file(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            sc = "temp" if str(body.get("scope") or "vault").strip().lower() == "temp" else "vault"
            folder = normalize_rel_path(str(body.get("folder") or body.get("dir") or body.get("path") or ""))
            fname = clean_filename(str(body.get("filename") or "upload.txt"), "upload.txt")
            if sc == "temp" and not folder:
                folder = conv_slug(str(body.get("conversationId") or ctx.conversation_id))
            rel_path = f"{folder}/{fname}" if folder else fname
            content_b64 = str(body.get("contentBase64") or "")
            content_text = body.get("content")
            raw_bytes = b""
            if content_b64:
                if "base64," in content_b64[:64]:
                    content_b64 = content_b64.split("base64,", 1)[1]
                try:
                    raw_bytes = base64.b64decode(content_b64.strip(), validate=True)
                except Exception:
                    return JSONResponse({"ok": False, "error": "INVALID_BASE64"}, status_code=400)
            elif isinstance(content_text, str):
                raw_bytes = content_text.encode("utf-8")
            ctype = str(body.get("contentType") or body.get("mimeType") or "")
            try:
                res = kernel.file_store.write_bytes(ctx.owner_key, scope=sc, rel_path=rel_path, data=raw_bytes, content_type=ctype)
                return JSONResponse({"ok": True, **res})
            except OverflowError as exc:
                return JSONResponse({"ok": False, "error": "STORAGE_QUOTA_EXCEEDED", "message": str(exc)}, status_code=413)
            except PermissionError as exc:
                code, _, msg = str(exc).partition(":")
                return JSONResponse({"ok": False, "error": code, "message": msg or code}, status_code=400)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        @app.post("/api/mirror/files/write")
        async def write_user_file(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            sc, rel = _split_scope_path(str(body.get("path") or ""), str(body.get("scope") or "temp"))
            if sc == "temp":
                c_slug = conv_slug(str(body.get("conversationId") or ctx.conversation_id))
                norm_rel = normalize_rel_path(rel)
                if not norm_rel:
                    return JSONResponse({"ok": False, "error": "PATH_REQUIRED"}, status_code=400)
                if not norm_rel.startswith(f"{c_slug}/"):
                    rel = f"{c_slug}/{norm_rel}"
            text = str(body.get("content") if body.get("content") is not None else "")
            try:
                res = kernel.file_store.write_bytes(ctx.owner_key, scope=sc, rel_path=rel, data=text.encode("utf-8"))
                return JSONResponse({"ok": True, **res})
            except OverflowError as exc:
                return JSONResponse({"ok": False, "error": "STORAGE_QUOTA_EXCEEDED", "message": str(exc)}, status_code=413)
            except (ValueError, PermissionError) as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        @app.post("/api/mirror/files/read")
        async def read_user_files(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            default_scope = str(body.get("scope") or "vault").strip().lower()
            offset = int(body.get("offset") or 0)
            max_chars = int(body.get("maxChars") or 24000)
            preview_only = bool(body.get("previewOnly"))
            raw_paths = body.get("paths")
            if isinstance(raw_paths, list) and raw_paths:
                results = []
                for rp in raw_paths[:20]:
                    sc, rel = _split_scope_path(str(rp), default_scope)
                    try:
                        r = kernel.file_store.read_file(
                            ctx.owner_key, scope=sc, rel_path=rel,
                            offset=offset, max_chars=max_chars, preview_only=preview_only,
                        )
                        results.append(r)
                    except (FileNotFoundError, ValueError) as exc:
                        results.append({"ok": False, "path": str(rp), "error": str(exc)})
                return JSONResponse({"ok": True, "batch": True, "count": len(results), "files": results})

            raw_single = str(body.get("path") or "").strip()
            if not raw_single:
                return JSONResponse({"ok": False, "error": "PATH_REQUIRED"}, status_code=400)
            sc, rel = _split_scope_path(raw_single, default_scope)
            try:
                r = kernel.file_store.read_file(
                    ctx.owner_key, scope=sc, rel_path=rel,
                    offset=offset, max_chars=max_chars, preview_only=preview_only,
                )
                return JSONResponse(r)
            except FileNotFoundError as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=404)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        @app.post("/api/mirror/files/search")
        async def search_user_files(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            q = str(body.get("query") or body.get("q") or "").strip()
            sc = str(body.get("scope") or "all").strip().lower()
            if sc not in ("vault", "temp", "all"):
                sc = "all"
            search_content = body.get("searchContent", True) is not False
            limit = int(body.get("limit") or 25)
            hits = kernel.file_store.search_files(
                ctx.owner_key, q, scope=sc, search_content=search_content, limit=limit,
            )
            return JSONResponse({"ok": True, "count": len(hits), "hits": hits})

        @app.post("/api/mirror/files/rename")
        async def rename_user_file(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            sc = "temp" if str(body.get("scope") or "vault").strip().lower() == "temp" else "vault"
            src = str(body.get("path") or "").strip()
            dst = str(body.get("newPath") or "").strip()
            try:
                res = kernel.file_store.rename_or_move(ctx.owner_key, sc, src, dst)
                return JSONResponse({"ok": True, **res})
            except FileNotFoundError:
                return JSONResponse({"ok": False, "error": "SOURCE_NOT_FOUND", "message": "找不到原文件或文件夹"}, status_code=404)
            except FileExistsError:
                return JSONResponse({"ok": False, "error": "TARGET_ALREADY_EXISTS", "message": "目标名称已存在"}, status_code=409)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        @app.post("/api/mirror/files/promote")
        async def promote_temp_to_vault(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            raw_tp = str(body.get("tempPath") or body.get("path") or "").strip()
            _, rel_tp = _split_scope_path(raw_tp, "temp")
            vault_folder = str(body.get("vaultFolder") or body.get("folder") or "").strip()
            new_name = str(body.get("newName") or "").strip()
            try:
                res = kernel.file_store.promote_to_vault(
                    ctx.owner_key, rel_tp, vault_folder=vault_folder, new_name=new_name,
                )
                return JSONResponse({"ok": True, **res})
            except FileNotFoundError:
                return JSONResponse({"ok": False, "error": "TEMP_FILE_NOT_FOUND", "message": "临时文件不存在或已过期"}, status_code=404)
            except OverflowError as exc:
                return JSONResponse({"ok": False, "error": "STORAGE_QUOTA_EXCEEDED", "message": str(exc)}, status_code=413)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        @app.get("/api/mirror/files/download")
        async def download_user_file(request: Request, scope: str = "vault", path: str = "") -> Any:
            ctx = await kernel.resolve_ctx(request)
            sc, rel = _split_scope_path(path, scope)
            try:
                target, norm = kernel.file_store.safe_resolve(ctx.owner_key, sc, rel)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
            if not norm or not target.is_file():
                return JSONResponse({"ok": False, "error": "FILE_NOT_FOUND"}, status_code=404)
            return FileResponse(path=str(target), filename=target.name)

        @app.get("/api/mirror/files/raw")
        async def raw_user_image(request: Request, scope: str = "vault", path: str = "") -> Any:
            ctx = await kernel.resolve_ctx(request)
            sc, rel = _split_scope_path(path, scope)
            try:
                target, norm = kernel.file_store.safe_resolve(ctx.owner_key, sc, rel)
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
            if not norm or not target.is_file():
                return JSONResponse({"ok": False, "error": "FILE_NOT_FOUND"}, status_code=404)
            ext = target.suffix.lower()
            media_type = _INLINE_IMAGE_MEDIA.get(ext)
            if not media_type:
                return JSONResponse({"ok": False, "error": "UNSUPPORTED_INLINE_MEDIA"}, status_code=403)
            return FileResponse(
                path=str(target),
                media_type=media_type,
                headers={
                    "Content-Disposition": "inline",
                    "X-Content-Type-Options": "nosniff",
                    "Cache-Control": "private, max-age=300",
                },
            )

        @app.post("/api/mirror/files/fetch-image")
        async def fetch_remote_image_to_temp(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            raw_url = str(body.get("url") or "").strip()
            ok_url, reason, _ips = resolve_safe_mcp_target(raw_url)
            if not ok_url:
                return JSONResponse({"ok": False, "error": "SSRF_BLOCKED", "message": reason}, status_code=400)
            parsed = urlparse(raw_url)
            explicit_ref = str(body.get("referer") or "").strip()
            referer = explicit_ref if explicit_ref.startswith(("http://", "https://")) else f"{parsed.scheme}://{parsed.netloc}/"
            headers = {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
                "Accept": "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8",
                "Referer": referer,
            }
            chunks: list[bytes] = []
            total = 0
            try:
                async with httpx.AsyncClient(follow_redirects=True, timeout=15.0) as client:
                    async with client.stream("GET", raw_url, headers=headers) as resp:
                        final_ok, final_reason, _f_ips = resolve_safe_mcp_target(str(resp.url))
                        if not final_ok:
                            return JSONResponse({"ok": False, "error": "SSRF_BLOCKED", "message": final_reason}, status_code=400)
                        if resp.status_code >= 400:
                            return JSONResponse(
                                {"ok": False, "error": "FETCH_HTTP_ERROR", "message": f"远端返回 HTTP {resp.status_code}"},
                                status_code=400,
                            )
                        async for chunk in resp.aiter_bytes():
                            total += len(chunk)
                            if total > MAX_FETCH_IMAGE_BYTES:
                                return JSONResponse(
                                    {"ok": False, "error": "IMAGE_TOO_LARGE", "message": "图片超过 10 MB 限制"},
                                    status_code=413,
                                )
                            chunks.append(chunk)
            except Exception as exc:
                return JSONResponse({"ok": False, "error": "FETCH_FAILED", "message": f"下载图片失败：{exc}"}, status_code=400)

            raw_bytes = b"".join(chunks)
            if raw_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
                ext = ".png"
            elif raw_bytes.startswith(b"\xff\xd8\xff"):
                ext = ".jpg"
            elif raw_bytes.startswith((b"GIF87a", b"GIF89a")):
                ext = ".gif"
            elif len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
                ext = ".webp"
            else:
                return JSONResponse(
                    {"ok": False, "error": "INVALID_IMAGE_MAGIC", "message": "远端内容不是有效的 PNG/JPEG/WebP/GIF 图片"},
                    status_code=400,
                )

            c_slug = conv_slug(str(body.get("conversationId") or ctx.conversation_id))
            raw_fname = str(body.get("filename") or "").strip()
            if raw_fname:
                try:
                    norm_fn = normalize_rel_path(raw_fname)
                except ValueError as exc:
                    return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
                if not norm_fn:
                    norm_fn = f"img-{secrets.token_hex(4)}{ext}"
                else:
                    p_obj = Path(norm_fn)
                    if p_obj.suffix.lower() not in _INLINE_IMAGE_MEDIA:
                        stem = p_obj.stem or f"img-{secrets.token_hex(4)}"
                        parent_str = p_obj.parent.as_posix()
                        fn_clean = f"{stem}{ext}"
                        norm_fn = f"{parent_str}/{fn_clean}" if parent_str and parent_str != "." else fn_clean
                rel = norm_fn if norm_fn.startswith(f"{c_slug}/") else f"{c_slug}/{norm_fn}"
            else:
                rel = f"{c_slug}/img-{secrets.token_hex(4)}{ext}"

            try:
                res = kernel.file_store.write_bytes(
                    ctx.owner_key,
                    scope="temp",
                    rel_path=rel,
                    data=raw_bytes,
                    content_type=_INLINE_IMAGE_MEDIA[ext],
                )
            except OverflowError as exc:
                return JSONResponse({"ok": False, "error": "STORAGE_QUOTA_EXCEEDED", "message": str(exc)}, status_code=413)
            except (ValueError, PermissionError) as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

            saved_path = str((res.get("entry") or {}).get("path") or rel)
            preview_url = f"/api/mirror/files/raw?scope=temp&path={quote(saved_path, safe='/')}"
            label = str(body.get("alt") or Path(saved_path).stem).strip()[:80] or "图片"
            return JSONResponse({
                "ok": True,
                **res,
                "path": saved_path,
                "previewUrl": preview_url,
                "markdown": f"![{label}]({preview_url})",
            })

        @app.delete("/api/mirror/files")
        async def delete_user_file(request: Request, scope: str = "vault", path: str = "") -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            sc, rel = _split_scope_path(path, scope)
            try:
                res = kernel.file_store.delete_path(ctx.owner_key, sc, rel)
                return JSONResponse({"ok": True, **res})
            except ValueError as exc:
                return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        # ---- Goals ----
        @app.get("/api/mirror/goals")
        async def list_goals(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "goals": kernel.storage.get("goals", ctx.owner_key, [])}

        @app.post("/api/mirror/goals")
        async def add_goal(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("goals", ctx.owner_key, [])
            raw_subs = body.get("subtasks") if isinstance(body.get("subtasks"), list) else []
            subtasks = [
                {
                    "id": str(s.get("id") or f"sub-{secrets.token_hex(4)}"),
                    "title": str(s.get("title") or "").strip()[:160],
                    "done": bool(s.get("done")),
                }
                for s in raw_subs[:30]
                if isinstance(s, dict) and str(s.get("title") or "").strip()
            ]
            raw_ms = body.get("milestones") if isinstance(body.get("milestones"), list) else []
            milestones = [
                {
                    "id": str(m.get("id") or f"ms-{secrets.token_hex(4)}"),
                    "title": str(m.get("title") or "").strip()[:160],
                    "notes": str(m.get("notes") or "").strip()[:500],
                }
                for m in raw_ms[:20]
                if isinstance(m, dict) and str(m.get("title") or "").strip()
            ]
            item = {
                "id": f"goal-{secrets.token_hex(5)}",
                "title": str(body.get("title") or "").strip(),
                "notes": str(body.get("notes") or "").strip()[:500],
                "status": "active",
                "completed": False,
                "subtasks": subtasks,
                "milestones": milestones,
                "createdAt": int(time.time() * 1000),
            }
            items.insert(0, item)
            kernel.storage.set("goals", ctx.owner_key, items)
            return {"ok": True, "goal": item}

        @app.patch("/api/mirror/goals/{goal_id}")
        async def update_goal(request: Request, goal_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            items = kernel.storage.get("goals", ctx.owner_key, [])
            updated = None
            for it in items:
                if it.get("id") == goal_id:
                    if "title" in body:
                        it["title"] = str(body["title"] or "").strip()[:200] or it.get("title", "")
                    if "notes" in body:
                        it["notes"] = str(body["notes"] or "").strip()[:500]
                    if "status" in body:
                        it["status"] = body["status"]
                    if "completed" in body:
                        it["completed"] = bool(body["completed"])
                    if isinstance(body.get("subtasks"), list):
                        it["subtasks"] = [
                            {
                                "id": str(s.get("id") or f"sub-{secrets.token_hex(4)}"),
                                "title": str(s.get("title") or "").strip()[:160],
                                "done": bool(s.get("done")),
                            }
                            for s in body["subtasks"][:30]
                            if isinstance(s, dict) and str(s.get("title") or "").strip()
                        ]
                        if it["subtasks"]:
                            all_done = all(s["done"] for s in it["subtasks"])
                            it["completed"] = all_done
                            it["status"] = "done" if all_done else "active"
                    if isinstance(body.get("milestones"), list):
                        it["milestones"] = [
                            {
                                "id": str(m.get("id") or f"ms-{secrets.token_hex(4)}"),
                                "title": str(m.get("title") or "").strip()[:160],
                                "notes": str(m.get("notes") or "").strip()[:500],
                            }
                            for m in body["milestones"][:20]
                            if isinstance(m, dict) and str(m.get("title") or "").strip()
                        ]
                    updated = it
            kernel.storage.set("goals", ctx.owner_key, items)
            return {"ok": True, "goal": updated}

        @app.delete("/api/mirror/goals/{goal_id}")
        async def delete_goal(request: Request, goal_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = [x for x in kernel.storage.get("goals", ctx.owner_key, []) if x.get("id") != goal_id]
            kernel.storage.set("goals", ctx.owner_key, items)
            return {"ok": True}

        # ---- Inbox ----
        @app.get("/api/mirror/inbox")
        async def list_inbox(request: Request, unread: int = 0) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = kernel.storage.get("inbox", ctx.owner_key, [])
            if unread:
                items = [x for x in items if not x.get("read")]
            return {"ok": True, "items": items}

        @app.post("/api/mirror/inbox/{item_id}/read")
        async def read_inbox_item(request: Request, item_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = kernel.storage.get("inbox", ctx.owner_key, [])
            for it in items:
                if it.get("id") == item_id:
                    it["read"] = True
            kernel.storage.set("inbox", ctx.owner_key, items)
            return {"ok": True}

        @app.post("/api/mirror/inbox/read-all")
        async def read_all_inbox(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = kernel.storage.get("inbox", ctx.owner_key, [])
            for it in items:
                it["read"] = True
            kernel.storage.set("inbox", ctx.owner_key, items)
            return {"ok": True}

        @app.delete("/api/mirror/inbox/{item_id}")
        async def delete_inbox_item(request: Request, item_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            items = [x for x in kernel.storage.get("inbox", ctx.owner_key, []) if x.get("id") != item_id]
            kernel.storage.set("inbox", ctx.owner_key, items)
            return {"ok": True}

        # ---- Knowledge Search, Docs, Uploads, Compaction, Usage, Export, Auth ----
        @app.post("/api/mirror/knowledge/search")
        async def search_knowledge(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            q = str(body.get("q") or "").strip().lower()
            hits = []
            for it in kernel.storage.get("library", ctx.owner_key, []):
                blob = f"{it.get('title', '')} {it.get('content', '')}".lower()
                if q and q in blob:
                    hits.append({"title": it.get("title"), "snippet": str(it.get("content", ""))[:200], "score": 1.0})
            return {"ok": True, "hits": hits}

        @app.get("/api/mirror/docs")
        async def list_docs(request: Request, conversationId: str = "") -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            docs = kernel.storage.get("docs", ctx.owner_key, [])
            if not isinstance(docs, list):
                docs = []
            return {"ok": True, "docs": docs}

        @app.post("/api/mirror/docs")
        async def create_doc(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            title = str(body.get("title") or body.get("name") or "").strip()[:120]
            if not title:
                title = f"note-{secrets.token_hex(3)}.md"
            content = str(body.get("content") or "")[:200000]
            now_ms = int(time.time() * 1000)
            doc = {
                "id": f"doc-{secrets.token_hex(5)}",
                "docId": f"doc-{secrets.token_hex(5)}",
                "title": title,
                "name": title,
                "content": content,
                "revision": 1,
                "conversationId": str(body.get("conversationId") or "")[:128],
                "createdAt": now_ms,
                "updatedAt": now_ms,
            }
            doc["docId"] = doc["id"]
            docs = kernel.storage.get("docs", ctx.owner_key, [])
            if not isinstance(docs, list):
                docs = []
            docs.insert(0, doc)
            kernel.storage.set("docs", ctx.owner_key, docs[:200])
            conv_id = str(body.get("conversationId") or ctx.conversation_id or "")
            await kernel.ws_hub.broadcast_owner(
                ctx.owner_key,
                {"type": "doc.created", "conversationId": conv_id, "doc": doc},
            )
            return JSONResponse({"ok": True, "doc": doc})

        @app.get("/api/mirror/docs/{doc_id}")
        async def read_doc(request: Request, doc_id: str) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            docs = kernel.storage.get("docs", ctx.owner_key, [])
            target = next((d for d in (docs or []) if str(d.get("id") or d.get("docId")) == doc_id), None)
            if not target:
                return JSONResponse({"ok": False, "error": "DOC_NOT_FOUND"}, status_code=404)
            return JSONResponse({"ok": True, **target})

        @app.put("/api/mirror/docs/{doc_id}")
        async def save_doc(request: Request, doc_id: str) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            docs = kernel.storage.get("docs", ctx.owner_key, [])
            if not isinstance(docs, list):
                docs = []
            target = next((d for d in docs if str(d.get("id") or d.get("docId")) == doc_id), None)
            if not target:
                return JSONResponse({"ok": False, "error": "DOC_NOT_FOUND"}, status_code=404)
            if "content" in body:
                target["content"] = str(body.get("content") or "")[:200000]
            if "title" in body and str(body["title"]).strip():
                target["title"] = str(body["title"]).strip()[:120]
                target["name"] = target["title"]
            target["revision"] = int(target.get("revision") or 0) + 1
            target["updatedAt"] = int(time.time() * 1000)
            kernel.storage.set("docs", ctx.owner_key, docs)
            return JSONResponse({"ok": True, **target})

        @app.delete("/api/mirror/docs/{doc_id}")
        async def delete_doc(request: Request, doc_id: str) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            docs = kernel.storage.get("docs", ctx.owner_key, [])
            next_docs = [d for d in (docs or []) if str(d.get("id") or d.get("docId")) != doc_id]
            kernel.storage.set("docs", ctx.owner_key, next_docs)
            return JSONResponse({"ok": True, "deleted": len(docs or []) != len(next_docs)})

        @app.get("/api/mirror/preferences")
        async def get_preferences(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            prefs = kernel.storage.get("preferences", ctx.owner_key, {})
            return {"ok": True, "preferences": prefs if isinstance(prefs, dict) else {}}

        @app.put("/api/mirror/preferences")
        async def save_preferences(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            cur = kernel.storage.get("preferences", ctx.owner_key, {})
            if not isinstance(cur, dict):
                cur = {}
            lang = body.get("lang")
            if lang in ("zh-TW", "zh-CN", "en"):
                cur["lang"] = lang
            theme = body.get("theme")
            if theme in ("light", "dark"):
                cur["theme"] = theme
            tz = body.get("timezone")
            if isinstance(tz, str) and tz.strip():
                cur["timezone"] = tz.strip()[:64]
            cur["updatedAt"] = int(time.time() * 1000)
            kernel.storage.set("preferences", ctx.owner_key, cur)
            await kernel.ws_hub.broadcast_owner(ctx.owner_key, {"type": "preferences.updated", "preferences": cur})
            return {"ok": True, "preferences": cur}

        @app.post("/api/mirror/uploads")
        async def upload_file(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            raw_name = str(body.get("filename") or "upload.txt").strip()
            safe_name = sanitize_segment(Path(raw_name).name, "upload.txt")
            content_b64 = str(body.get("contentBase64") or "")
            content_text = body.get("content")
            raw_bytes = b""
            if content_b64:
                if "base64," in content_b64[:64]:
                    content_b64 = content_b64.split("base64,", 1)[1]
                content_b64 = content_b64.strip()
                try:
                    raw_bytes = base64.b64decode(content_b64, validate=True)
                except Exception:
                    return JSONResponse({"ok": False, "error": "INVALID_BASE64"}, status_code=400)
            elif isinstance(content_text, str):
                raw_bytes = content_text.encode("utf-8")

            # Total per-user storage quota (20 MB guest / 100 MB account; no single-file cap)
            items = kernel.storage.get("uploads", ctx.owner_key, [])
            if not isinstance(items, list):
                items = []
            quota_bytes, mode = self._quota_bytes_for(ctx.owner_key)
            used_bytes = self._calc_used_bytes(ctx.owner_key, items)
            if used_bytes + len(raw_bytes) > quota_bytes:
                limit_mb = quota_bytes // (1024 * 1024)
                return JSONResponse(
                    {
                        "ok": False,
                        "error": "STORAGE_QUOTA_EXCEEDED",
                        "message": f"存储空间不足（当前上限 {limit_mb} MB，请先删除旧文件或登录后扩容）",
                        "storage": {"usedBytes": used_bytes, "quotaBytes": quota_bytes, "mode": mode},
                    },
                    status_code=413,
                )

            # SEC-12 / P3-09: Image Magic Bytes verification & strict SVG blocking
            ext = Path(safe_name).suffix.lower()
            ctype = str(body.get("contentType") or body.get("mimeType") or "").strip().lower()
            is_img_upload = ext in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg") or ctype.startswith("image/")
            if is_img_upload:
                head_lower = raw_bytes[:256].lstrip().lower()
                if ext == ".svg" or "svg" in ctype or head_lower.startswith((b"<svg", b"<?xml")):
                    return JSONResponse(
                        {"ok": False, "error": "UNSUPPORTED_IMAGE_TYPE", "message": "安全策略禁止上传 SVG 图像"},
                        status_code=400,
                    )
                valid_magic = (
                    raw_bytes.startswith(b"\x89PNG\r\n\x1a\n")
                    or raw_bytes.startswith(b"\xff\xd8\xff")
                    or raw_bytes.startswith((b"GIF87a", b"GIF89a"))
                    or (len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP")
                )
                if not valid_magic:
                    return JSONResponse(
                        {"ok": False, "error": "INVALID_IMAGE_MAGIC", "message": "图片文件头校验失败，仅支持 PNG/JPEG/WebP/GIF"},
                        status_code=400,
                    )

            uid = f"up-{secrets.token_hex(5)}"
            display_name = re.sub(r"[\x00-\x1f/\\]+", "_", Path(raw_name).name).strip()[:160] or safe_name
            disk_name = f"{uid}-{safe_name}"
            up_dir = self._upload_dir(ctx.owner_key)
            if raw_bytes:
                (up_dir / disk_name).write_bytes(raw_bytes)
                # Mirror chat attachments into 24h Temp Space under current conversation folder so sandbox & File Manager see them
                try:
                    c_dir = conv_slug(str(body.get("conversationId") or ctx.conversation_id))
                    kernel.file_store.write_bytes(
                        ctx.owner_key,
                        scope="temp",
                        rel_path=f"{c_dir}/{display_name}",
                        data=raw_bytes,
                        content_type=ctype,
                    )
                except Exception:
                    pass
            items.insert(0, {"id": uid, "filename": display_name, "diskName": disk_name, "bytes": len(raw_bytes), "ts": int(time.time() * 1000)})
            kernel.storage.set("uploads", ctx.owner_key, items)
            new_used = self._calc_used_bytes(ctx.owner_key, items)
            return JSONResponse({
                "ok": True,
                "id": uid,
                "uploadId": uid,
                "filename": display_name,
                "bytes": len(raw_bytes),
                "storage": {"usedBytes": new_used, "quotaBytes": quota_bytes, "mode": mode},
            })

        @app.post("/api/mirror/compaction")
        async def compact_conv(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            mem = kernel.storage.get("memory", ctx.owner_key, {"summary": "", "items": []})
            items = mem.get("items") or []
            trimmed = 0
            if len(items) > 20:
                trimmed = len(items) - 20
                mem["items"] = items[:20]
                kernel.storage.set("memory", ctx.owner_key, mem)
            return {"ok": True, "compacted": True, "trimmedItems": trimmed}

        @app.post("/api/mirror/import")
        async def import_mirror(request: Request) -> JSONResponse:
            ctx = await kernel.resolve_ctx(request)
            raw = await request.body()
            if len(raw) > MAX_IMPORT_BYTES:
                return JSONResponse({"ok": False, "error": "PAYLOAD_TOO_LARGE", "message": "导入数据大小不可超过 1 MB"}, status_code=413)
            body = await request.json()
            if not isinstance(body, dict):
                return JSONResponse({"ok": False, "error": "INVALID_PAYLOAD", "message": "导入内容必须为 JSON 对象"}, status_code=400)
            for key in ("identity", "memory"):
                if key in body and body[key] is not None:
                    if not isinstance(body[key], dict):
                        return JSONResponse({"ok": False, "error": "INVALID_SCHEMA", "message": f"{key} 必须为对象"}, status_code=400)
                    kernel.storage.set(key, ctx.owner_key, body[key])
            for key in ("goals", "skills", "library"):
                if key in body and body[key] is not None:
                    if not isinstance(body[key], list):
                        return JSONResponse({"ok": False, "error": "INVALID_SCHEMA", "message": f"{key} 必须为列表"}, status_code=400)
                    kernel.storage.set(key, ctx.owner_key, body[key][:200])
            return JSONResponse({"ok": True, "imported": True})

        @app.get("/api/mirror/plans")
        async def list_plans(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "plans": kernel.storage.get("plans", ctx.owner_key, [])}

        @app.post("/api/mirror/plans/{plan_id}/approve")
        async def approve_plan(request: Request, plan_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            plans = kernel.storage.get("plans", ctx.owner_key, [])
            for p in plans:
                if p.get("id") == plan_id:
                    p["status"] = "approved"
            kernel.storage.set("plans", ctx.owner_key, plans)
            return {"ok": True, "planId": plan_id, "status": "approved"}

        @app.post("/api/mirror/plans/{plan_id}/reject")
        async def reject_plan(request: Request, plan_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            plans = kernel.storage.get("plans", ctx.owner_key, [])
            for p in plans:
                if p.get("id") == plan_id:
                    p["status"] = "rejected"
            kernel.storage.set("plans", ctx.owner_key, plans)
            return {"ok": True, "planId": plan_id, "status": "rejected"}

        @app.post("/api/mirror/task-control/{task_id}/pause")
        async def pause_task(request: Request, task_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "taskId": task_id, "owner": ctx.owner_key, "status": "paused"}

        @app.post("/api/mirror/task-control/{task_id}/resume")
        async def resume_task(request: Request, task_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {"ok": True, "taskId": task_id, "owner": ctx.owner_key, "status": "resumed"}

        @app.post("/api/mirror/task-control/{task_id}/answer")
        async def answer_task(request: Request, task_id: str) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            body = await request.json()
            return {"ok": True, "taskId": task_id, "owner": ctx.owner_key, "answered": bool(body.get("answer"))}

        @app.get("/api/mirror/export")
        async def export_mirror(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            return {
                "ok": True,
                "userId": ctx.user_id,
                "tenantId": ctx.tenant_id,
                "identity": kernel.storage.get("identity", ctx.owner_key, {}),
                "memory": kernel.storage.get("memory", ctx.owner_key, {}),
                "goals": kernel.storage.get("goals", ctx.owner_key, []),
                "skills": kernel.storage.get("skills", ctx.owner_key, []),
                "library": kernel.storage.get("library", ctx.owner_key, []),
            }

        @app.post("/api/auth/register")
        async def auth_register(request: Request) -> JSONResponse:
            ip = kernel.get_client_ip(request)
            if not self._check_auth_rate_limit(f"reg:{ip}", max_attempts=15, window_sec=600.0):
                return JSONResponse({"ok": False, "error": "RATE_LIMITED", "message": "操作过于频繁，请稍后再试"}, status_code=429)
            body = await request.json()
            uid = str(body.get("userId") or "").strip()
            pw = str(body.get("password") or "")
            tenant_id = sanitize_segment(request.headers.get("x-tenant-id") or "default", "default")
            if not SAFE_UID_RE.match(uid) or uid.startswith("guest_") or uid == "anon" or len(pw) < 6 or len(pw) > 128:
                return JSONResponse(
                    {"ok": False, "error": "INVALID_INPUT", "message": "账号需为 3-64 位字母/数字/._-，密码需 6-128 位"},
                    status_code=400,
                )
            acc_key = f"{tenant_id}:{uid}"
            if kernel.storage.get("accounts", acc_key) or (tenant_id == "default" and kernel.storage.get("accounts", uid)):
                return JSONResponse({"ok": False, "error": "USER_EXISTS", "message": "帳號已存在"}, status_code=409)
            salt_hex, pw_hash = _hash_password(pw)
            kernel.storage.set("accounts", acc_key, {"userId": uid, "tenantId": tenant_id, "salt": salt_hex, "pwHash": pw_hash, "algo": "scrypt"})
            token = secrets.token_urlsafe(32)
            kernel.storage.set(
                "auth_sessions",
                token,
                {"userId": uid, "tenantId": tenant_id, "mode": "account", "createdAt": int(time.time() * 1000)},
            )
            quota = self._get_quota(f"{tenant_id}:{uid}", mode="account")
            prefs = kernel.storage.get("preferences", f"{tenant_id}:{uid}", None)
            resp = JSONResponse({"ok": True, "userId": uid, "mode": "account", "token": token, "quota": quota, "preferences": prefs})
            kernel.set_session_cookie(resp, request, token)
            return resp

        @app.post("/api/auth/login")
        async def auth_login(request: Request) -> JSONResponse:
            ip = kernel.get_client_ip(request)
            body = await request.json()
            uid = str(body.get("userId") or "").strip()
            pw = str(body.get("password") or "")
            tenant_id = sanitize_segment(request.headers.get("x-tenant-id") or "default", "default")
            if not self._check_auth_rate_limit(f"login:{ip}:{uid}", max_attempts=15, window_sec=600.0):
                return JSONResponse({"ok": False, "error": "RATE_LIMITED", "message": "登录尝试过于频繁，请稍后再试"}, status_code=429)
            acc = kernel.storage.get("accounts", f"{tenant_id}:{uid}")
            if not acc and tenant_id == "default":
                legacy = kernel.storage.get("accounts", uid)
                if isinstance(legacy, dict) and str(legacy.get("tenantId") or "default") == "default":
                    acc = legacy
            if not acc or not _verify_password(pw, str(acc.get("salt") or ""), str(acc.get("pwHash") or "")):
                return JSONResponse({"ok": False, "error": "INVALID_CREDENTIALS", "message": "账号或密码错误"}, status_code=401)
            token = secrets.token_urlsafe(32)
            kernel.storage.set(
                "auth_sessions",
                token,
                {"userId": uid, "tenantId": tenant_id, "mode": "account", "createdAt": int(time.time() * 1000)},
            )
            quota = self._get_quota(f"{tenant_id}:{uid}", mode="account")
            prefs = kernel.storage.get("preferences", f"{tenant_id}:{uid}", None)
            resp = JSONResponse({"ok": True, "userId": uid, "mode": "account", "token": token, "quota": quota, "preferences": prefs})
            kernel.set_session_cookie(resp, request, token)
            return resp

        @app.post("/api/auth/guest")
        async def auth_guest(request: Request) -> JSONResponse:
            """Accountless trial session: binds isolation key to trusted client IP & HttpOnly cookie."""
            tenant_id = (request.headers.get("x-tenant-id") or "default").strip() or "default"
            existing_tok = kernel.get_session_token_from_request(request)
            if existing_tok:
                existing_sess = kernel.storage.get("auth_sessions", existing_tok)
                if isinstance(existing_sess, dict) and existing_sess.get("userId") and existing_sess.get("mode") == "guest":
                    uid = str(existing_sess["userId"])
                    tid = str(existing_sess.get("tenantId") or tenant_id)
                    quota = self._get_quota(f"{tid}:{uid}", mode="guest")
                    prefs = kernel.storage.get("preferences", f"{tid}:{uid}", None)
                    resp = JSONResponse(
                        {
                            "ok": True,
                            "userId": uid,
                            "mode": "guest",
                            "ipHash": existing_sess.get("ipHash"),
                            "token": existing_tok,
                            "quota": quota,
                            "preferences": prefs,
                        }
                    )
                    kernel.set_session_cookie(resp, request, existing_tok)
                    return resp
            ip = kernel.get_client_ip(request)
            if not kernel.check_guest_rate_limit(ip):
                return JSONResponse(
                    {"ok": False, "error": "GUEST_RATE_LIMIT", "message": "当前网络试用请求较多，请稍后再试或登录账号继续使用。"},
                    status_code=429,
                )
            sess = kernel.issue_guest_session(ip, tenant_id=tenant_id)
            quota = self._get_quota(f"{tenant_id}:{sess['userId']}", mode="guest")
            prefs = kernel.storage.get("preferences", f"{tenant_id}:{sess['userId']}", None)
            resp = JSONResponse(
                {
                    "ok": True,
                    "userId": sess["userId"],
                    "mode": "guest",
                    "ipHash": sess["ipHash"],
                    "token": sess["token"],
                    "quota": quota,
                    "preferences": prefs,
                }
            )
            kernel.set_session_cookie(resp, request, sess["token"])
            return resp

        @app.post("/api/auth/logout")
        async def auth_logout(request: Request) -> JSONResponse:
            tok = kernel.get_session_token_from_request(request)
            revoked = bool(tok and kernel.storage.delete("auth_sessions", tok))
            resp = JSONResponse({"ok": True, "revoked": revoked})
            kernel.clear_session_cookie(resp, request)
            return resp

        @app.get("/api/auth/me")
        async def auth_me(request: Request) -> dict[str, Any]:
            tok = kernel.get_session_token_from_request(request)
            sess = kernel.storage.get("auth_sessions", tok) if tok else None
            if not isinstance(sess, dict) or not sess.get("userId"):
                return {"ok": True, "authenticated": False, "mode": "none", "userId": None, "quota": None}
            uid = str(sess["userId"])
            tid = str(sess.get("tenantId") or "default")
            mode = str(sess.get("mode") or ("guest" if uid.startswith("guest_") else "account"))
            quota = self._get_quota(f"{tid}:{uid}", mode=mode)
            prefs = kernel.storage.get("preferences", f"{tid}:{uid}", None)
            return {
                "ok": True,
                "authenticated": True,
                "mode": mode,
                "userId": uid,
                "tenantId": tid,
                "ipHash": sess.get("ipHash"),
                "quota": quota,
                "preferences": prefs,
            }
