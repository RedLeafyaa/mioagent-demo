"""L2: Per-User Two-Tier Isolated File Storage (Permanent Vault + 24h Temp Space).

Directory Layout (strictly isolated per authenticated `owner_key`):
    <data_dir>/files/<owner_seg>/
        vault/                       # Permanent library (20 MB guest / 100 MB account)
        temp/                        # 24h TTL temp workspace (100 MB guest / 500 MB account)
            <conv_slug>/             # Per-conversation directory inside user's temp space

Security Guarantees:
    - Every operation derives its root exclusively from `owner_key` (never from model input).
    - Strict canonical path containment (`resolve().relative_to(base.resolve())`) blocks `..`
      traversal and symlink escape.
    - Docker script sandbox mounts ONLY the caller's own `vault/` (`:ro`) and `temp/` (`:rw`).
"""

from __future__ import annotations

import os
import re
import shutil
import time
from pathlib import Path
from typing import Any

from packages.l1_dsh_engine.engine import sanitize_segment

GUEST_VAULT_BYTES = 20 * 1024 * 1024        # 20 MB
ACCOUNT_VAULT_BYTES = 100 * 1024 * 1024     # 100 MB
GUEST_TEMP_BYTES = 100 * 1024 * 1024        # 100 MB
ACCOUNT_TEMP_BYTES = 500 * 1024 * 1024      # 500 MB
TEMP_TTL_SEC = 24 * 3600                    # 24 hours

_TEXT_EXTS = {
    ".txt", ".md", ".markdown", ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg",
    ".csv", ".tsv", ".xml", ".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".ts",
    ".tsx", ".jsx", ".py", ".sh", ".bash", ".sql", ".log", ".env", ".gitignore",
    ".java", ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".rb", ".php", ".r",
}
_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


def conv_slug(conversation_id: str | None) -> str:
    raw = str(conversation_id or "default").strip()
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", raw)[:64].strip("._-")
    return cleaned or "default"


def clean_filename(name: str, fallback: str = "file.txt") -> str:
    base = Path(str(name or "").replace("\\", "/")).name
    base = re.sub(r"[\x00-\x1f/\\<>:\"|?*]+", "_", base).strip().strip(".")
    return base[:160] or fallback


def normalize_rel_path(raw: str) -> str:
    s = str(raw or "").replace("\\", "/").strip()
    s = s.lstrip("/")
    if not s:
        return ""
    parts: list[str] = []
    for seg in s.split("/"):
        seg = seg.strip()
        if not seg or seg == ".":
            continue
        if seg == "..":
            raise ValueError("PATH_TRAVERSAL_BLOCKED")
        if any(ord(ch) < 32 for ch in seg) or "\x00" in seg:
            raise ValueError("INVALID_PATH_CHAR")
        parts.append(seg[:160])
    return "/".join(parts)


class UserFileStore:
    """Two-tier per-user isolated filesystem manager."""

    def __init__(self, data_dir: Path, storage: Any = None) -> None:
        self.data_dir = Path(data_dir)
        self.storage = storage
        self.files_root = self.data_dir / "files"
        self.files_root.mkdir(parents=True, exist_ok=True)
        self._migrated_owners: set[str] = set()

    @staticmethod
    def is_guest(owner_key: str) -> bool:
        _, _, uid = str(owner_key or "").partition(":")
        return (not uid) or uid == "anon" or uid.startswith("guest_")

    def quota_for(self, owner_key: str, scope: str) -> tuple[int, str]:
        guest = self.is_guest(owner_key)
        mode = "guest" if guest else "account"
        if scope == "temp":
            return (GUEST_TEMP_BYTES if guest else ACCOUNT_TEMP_BYTES), mode
        return (GUEST_VAULT_BYTES if guest else ACCOUNT_VAULT_BYTES), mode

    def user_root(self, owner_key: str) -> Path:
        root = self.files_root / sanitize_segment(owner_key, "anon")
        root.mkdir(parents=True, exist_ok=True)
        return root

    def scope_dir(self, owner_key: str, scope: str) -> Path:
        sc = "temp" if str(scope).lower() == "temp" else "vault"
        d = self.user_root(owner_key) / sc
        d.mkdir(parents=True, exist_ok=True)
        if sc == "temp":
            try:
                os.chmod(d, 0o777)
            except OSError:
                pass
        else:
            try:
                os.chmod(d, 0o755)
            except OSError:
                pass
        return d

    def ensure_user_dirs(self, owner_key: str, conversation_id: str | None = None) -> tuple[Path, Path, Path]:
        """Ensure vault/, temp/, and temp/<conv_slug>/ exist with Docker-compatible permissions."""
        self.migrate_legacy_uploads(owner_key)
        vault_dir = self.scope_dir(owner_key, "vault")
        temp_dir = self.scope_dir(owner_key, "temp")
        conv_dir = temp_dir / conv_slug(conversation_id)
        conv_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(conv_dir, 0o777)
        except OSError:
            pass
        return vault_dir, temp_dir, conv_dir

    def migrate_legacy_uploads(self, owner_key: str) -> None:
        """One-time non-destructive migration of legacy `data/uploads/<owner>/` files into `vault/`."""
        if owner_key in self._migrated_owners:
            return
        self._migrated_owners.add(owner_key)
        up_dir = self.data_dir / "uploads" / sanitize_segment(owner_key, "anon")
        if not up_dir.is_dir():
            return
        vault_dir = self.scope_dir(owner_key, "vault")
        meta_items = self.storage.get("uploads", owner_key, []) if self.storage else []
        by_disk: dict[str, str] = {}
        by_id: dict[str, str] = {}
        if isinstance(meta_items, list):
            for it in meta_items:
                if not isinstance(it, dict):
                    continue
                fn = clean_filename(str(it.get("filename") or it.get("name") or ""), "")
                if fn and it.get("diskName"):
                    by_disk[str(it["diskName"])] = fn
                if fn and it.get("id"):
                    by_id[str(it["id"])] = fn
        for p in list(up_dir.iterdir()):
            if not p.is_file():
                continue
            target_name = by_disk.get(p.name)
            if not target_name:
                for iid, fn in by_id.items():
                    if p.name.startswith(f"{sanitize_segment(iid, '')}-"):
                        target_name = fn
                        break
            if not target_name:
                target_name = p.name.split("-", 2)[-1] if p.name.startswith("up-") and p.name.count("-") >= 2 else p.name
            target_name = clean_filename(target_name, "file.bin")
            dst = vault_dir / target_name
            if not dst.exists():
                try:
                    shutil.copy2(p, dst)
                    os.chmod(dst, 0o644)
                except OSError:
                    pass

    def safe_resolve(self, owner_key: str, scope: str, rel_path: str = "") -> tuple[Path, str]:
        base = self.scope_dir(owner_key, scope).resolve()
        norm = normalize_rel_path(rel_path)
        target = (base / norm).resolve() if norm else base
        try:
            target.relative_to(base)
        except ValueError as exc:
            raise ValueError("PATH_OUTSIDE_USER_SCOPE") from exc
        return target, norm

    def calc_usage(self, owner_key: str, scope: str) -> tuple[int, int]:
        base = self.scope_dir(owner_key, scope)
        total_bytes = 0
        file_count = 0
        if base.is_dir():
            for root, _dirs, files in os.walk(base):
                for fn in files:
                    p = Path(root) / fn
                    if p.is_symlink():
                        continue
                    try:
                        total_bytes += p.stat().st_size
                        file_count += 1
                    except OSError:
                        pass
        return total_bytes, file_count

    def storage_summary(self, owner_key: str) -> dict[str, Any]:
        self.migrate_legacy_uploads(owner_key)
        v_used, v_cnt = self.calc_usage(owner_key, "vault")
        v_quota, mode = self.quota_for(owner_key, "vault")
        t_used, t_cnt = self.calc_usage(owner_key, "temp")
        t_quota, _ = self.quota_for(owner_key, "temp")
        return {
            "mode": mode,
            "vault": {
                "usedBytes": v_used,
                "quotaBytes": v_quota,
                "fileCount": v_cnt,
                "mode": mode,
            },
            "temp": {
                "usedBytes": t_used,
                "quotaBytes": t_quota,
                "fileCount": t_cnt,
                "ttlHours": TEMP_TTL_SEC // 3600,
                "mode": mode,
            },
        }

    def _file_entry(self, owner_key: str, scope: str, base: Path, p: Path, now_s: float) -> dict[str, Any]:
        rel = p.resolve().relative_to(base).as_posix()
        st = p.stat()
        is_dir = p.is_dir()
        entry: dict[str, Any] = {
            "name": p.name,
            "path": rel,
            "logicalPath": f"{scope}/{rel}",
            "sandboxPath": f"/workspace/{scope}/{rel}",
            "scope": scope,
            "kind": "dir" if is_dir else "file",
            "size": 0 if is_dir else int(st.st_size),
            "ext": "" if is_dir else p.suffix.lower(),
            "isText": (not is_dir) and (p.suffix.lower() in _TEXT_EXTS or p.suffix == ""),
            "isImage": (not is_dir) and (p.suffix.lower() in _IMAGE_EXTS),
            "updatedAt": int(st.st_mtime * 1000),
        }
        if is_dir:
            try:
                children = [c for c in p.iterdir() if not c.is_symlink()]
                entry["childCount"] = len(children)
            except OSError:
                entry["childCount"] = 0
        if scope == "temp":
            top_seg = rel.split("/", 1)[0]
            entry["conversationId"] = top_seg
            if not is_dir:
                exp_s = st.st_mtime + TEMP_TTL_SEC
                entry["expiresAt"] = int(exp_s * 1000)
                entry["remainingSec"] = max(0, int(exp_s - now_s))
        return entry

    def list_dir(
        self,
        owner_key: str,
        *,
        scope: str = "vault",
        rel_path: str = "",
        recursive: bool = False,
    ) -> dict[str, Any]:
        self.migrate_legacy_uploads(owner_key)
        sc = "temp" if str(scope).lower() == "temp" else "vault"
        base = self.scope_dir(owner_key, sc).resolve()
        target, norm = self.safe_resolve(owner_key, sc, rel_path)
        now_s = time.time()
        entries: list[dict[str, Any]] = []
        if target.is_dir():
            if recursive:
                for root, dirs, files in os.walk(target):
                    dirs.sort()
                    for fn in sorted(files):
                        p = Path(root) / fn
                        if p.is_symlink():
                            continue
                        try:
                            entries.append(self._file_entry(owner_key, sc, base, p, now_s))
                        except OSError:
                            pass
            else:
                for p in target.iterdir():
                    if p.is_symlink():
                        continue
                    try:
                        entries.append(self._file_entry(owner_key, sc, base, p, now_s))
                    except OSError:
                        pass
                entries.sort(key=lambda e: (0 if e["kind"] == "dir" else 1, -e["updatedAt"] if sc == "temp" else 0, e["name"].lower()))
        crumbs = [{"name": "根目录", "path": ""}]
        if norm:
            acc = []
            for part in norm.split("/"):
                acc.append(part)
                crumbs.append({"name": part, "path": "/".join(acc)})
        return {
            "scope": sc,
            "path": norm,
            "breadcrumbs": crumbs,
            "entries": entries,
            "storage": self.storage_summary(owner_key),
        }

    def mkdir(self, owner_key: str, scope: str, rel_path: str) -> dict[str, Any]:
        sc = "temp" if str(scope).lower() == "temp" else "vault"
        target, norm = self.safe_resolve(owner_key, sc, rel_path)
        if not norm:
            raise ValueError("FOLDER_NAME_REQUIRED")
        target.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(target, 0o777 if sc == "temp" else 0o755)
        except OSError:
            pass
        return {"scope": sc, "path": norm, "logicalPath": f"{sc}/{norm}"}

    def write_bytes(
        self,
        owner_key: str,
        *,
        scope: str = "vault",
        rel_path: str = "",
        data: bytes = b"",
        content_type: str = "",
    ) -> dict[str, Any]:
        self.migrate_legacy_uploads(owner_key)
        sc = "temp" if str(scope).lower() == "temp" else "vault"
        target, norm = self.safe_resolve(owner_key, sc, rel_path)
        if not norm:
            raise ValueError("FILE_PATH_REQUIRED")
        # SVG & image magic guard
        ext = target.suffix.lower()
        ctype = str(content_type or "").lower()
        is_img = ext in _IMAGE_EXTS or ext == ".svg" or ctype.startswith("image/")
        if is_img:
            head_lower = data[:256].lstrip().lower()
            if ext == ".svg" or "svg" in ctype or head_lower.startswith((b"<svg", b"<?xml")):
                raise PermissionError("UNSUPPORTED_IMAGE_TYPE:安全策略禁止上传 SVG 图像")
            valid_magic = (
                data.startswith(b"\x89PNG\r\n\x1a\n")
                or data.startswith(b"\xff\xd8\xff")
                or data.startswith((b"GIF87a", b"GIF89a"))
                or (len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP")
            )
            if not valid_magic:
                raise PermissionError("INVALID_IMAGE_MAGIC:图片文件头校验失败，仅支持 PNG/JPEG/WebP/GIF")

        existing_size = target.stat().st_size if target.is_file() else 0
        used_bytes, _ = self.calc_usage(owner_key, sc)
        quota_bytes, _mode = self.quota_for(owner_key, sc)
        if (used_bytes - existing_size + len(data)) > quota_bytes:
            limit_mb = quota_bytes // (1024 * 1024)
            label = "临时空间" if sc == "temp" else "长期资料库"
            raise OverflowError(f"{label}空间不足（当前上限 {limit_mb} MB，请先清理旧文件或登录后扩容）")

        target.parent.mkdir(parents=True, exist_ok=True)
        if sc == "temp":
            try:
                os.chmod(target.parent, 0o777)
            except OSError:
                pass
        target.write_bytes(data)
        try:
            os.chmod(target, 0o666 if sc == "temp" else 0o644)
        except OSError:
            pass
        base = self.scope_dir(owner_key, sc).resolve()
        return {
            "entry": self._file_entry(owner_key, sc, base, target, time.time()),
            "storage": self.storage_summary(owner_key),
        }

    def read_file(
        self,
        owner_key: str,
        *,
        scope: str = "vault",
        rel_path: str = "",
        offset: int = 0,
        max_chars: int = 24000,
        preview_only: bool = False,
    ) -> dict[str, Any]:
        self.migrate_legacy_uploads(owner_key)
        sc = "temp" if str(scope).lower() == "temp" else "vault"
        base = self.scope_dir(owner_key, sc).resolve()
        target, norm = self.safe_resolve(owner_key, sc, rel_path)
        if not target.is_file():
            raise FileNotFoundError(f"FILE_NOT_FOUND:{sc}/{norm}")
        entry = self._file_entry(owner_key, sc, base, target, time.time())
        raw = target.read_bytes()
        # Check if binary
        sample = raw[:4096]
        is_binary = b"\x00" in sample and entry["ext"] not in _TEXT_EXTS
        if is_binary:
            return {
                "ok": True,
                "entry": entry,
                "binary": True,
                "content": "",
                "note": f"Binary file ({entry['size']} bytes). Use script sandbox at {entry['sandboxPath']} to inspect or process it.",
            }
        text = raw.decode("utf-8", errors="replace")
        cap = 800 if preview_only else max(200, min(int(max_chars or 24000), 100000))
        off = max(0, int(offset or 0))
        chunk = text[off : off + cap]
        return {
            "ok": True,
            "entry": entry,
            "binary": False,
            "content": chunk,
            "offset": off,
            "totalChars": len(text),
            "truncated": (off + len(chunk)) < len(text),
        }

    def search_files(
        self,
        owner_key: str,
        query: str,
        *,
        scope: str = "all",
        search_content: bool = True,
        limit: int = 25,
    ) -> list[dict[str, Any]]:
        self.migrate_legacy_uploads(owner_key)
        q = str(query or "").strip().lower()
        if not q:
            return []
        scopes = ["vault", "temp"] if scope == "all" else (["temp"] if scope == "temp" else ["vault"])
        now_s = time.time()
        hits: list[dict[str, Any]] = []
        cap = max(1, min(int(limit or 25), 100))
        for sc in scopes:
            base = self.scope_dir(owner_key, sc).resolve()
            for root, _dirs, files in os.walk(base):
                for fn in files:
                    p = Path(root) / fn
                    if p.is_symlink():
                        continue
                    try:
                        entry = self._file_entry(owner_key, sc, base, p, now_s)
                    except OSError:
                        continue
                    name_hit = q in entry["path"].lower()
                    snippet = ""
                    if not name_hit and search_content and entry["isText"] and entry["size"] <= 2 * 1024 * 1024:
                        try:
                            txt = p.read_text(encoding="utf-8", errors="replace")
                            idx = txt.lower().find(q)
                            if idx >= 0:
                                start = max(0, idx - 60)
                                end = min(len(txt), idx + len(q) + 120)
                                snippet = txt[start:end].replace("\n", " ").strip()
                        except OSError:
                            pass
                    if name_hit or snippet:
                        hits.append({**entry, "matchType": "name" if name_hit else "content", "snippet": snippet})
                        if len(hits) >= cap:
                            return hits
        return hits

    def rename_or_move(self, owner_key: str, scope: str, src_rel: str, dst_rel: str) -> dict[str, Any]:
        sc = "temp" if str(scope).lower() == "temp" else "vault"
        src, s_norm = self.safe_resolve(owner_key, sc, src_rel)
        dst, d_norm = self.safe_resolve(owner_key, sc, dst_rel)
        if not s_norm or not d_norm or not src.exists():
            raise FileNotFoundError("SOURCE_NOT_FOUND")
        if dst.exists():
            raise FileExistsError("TARGET_ALREADY_EXISTS")
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dst))
        base = self.scope_dir(owner_key, sc).resolve()
        return {"entry": self._file_entry(owner_key, sc, base, dst, time.time())}

    def promote_to_vault(
        self,
        owner_key: str,
        temp_rel: str,
        *,
        vault_folder: str = "",
        new_name: str = "",
    ) -> dict[str, Any]:
        src, s_norm = self.safe_resolve(owner_key, "temp", temp_rel)
        if not s_norm or not src.is_file():
            raise FileNotFoundError("TEMP_FILE_NOT_FOUND")
        fname = clean_filename(new_name or src.name, src.name)
        folder_norm = normalize_rel_path(vault_folder)
        target_rel = f"{folder_norm}/{fname}" if folder_norm else fname
        dst, _ = self.safe_resolve(owner_key, "vault", target_rel)
        # Auto-dedup if file already exists in vault
        if dst.exists():
            stem = Path(fname).stem
            suf = Path(fname).suffix
            idx = 1
            while dst.exists() and idx < 99:
                cand_name = f"{stem}_{idx}{suf}"
                target_rel = f"{folder_norm}/{cand_name}" if folder_norm else cand_name
                dst, _ = self.safe_resolve(owner_key, "vault", target_rel)
                idx += 1
        data = src.read_bytes()
        return self.write_bytes(owner_key, scope="vault", rel_path=target_rel, data=data)

    def delete_path(self, owner_key: str, scope: str, rel_path: str) -> dict[str, Any]:
        sc = "temp" if str(scope).lower() == "temp" else "vault"
        target, norm = self.safe_resolve(owner_key, sc, rel_path)
        if not norm or not target.exists():
            return {"deleted": False, "storage": self.storage_summary(owner_key)}
        if target.is_dir():
            shutil.rmtree(target, ignore_errors=True)
        else:
            try:
                target.unlink()
            except OSError:
                pass
        return {"deleted": True, "storage": self.storage_summary(owner_key)}

    def reap_expired_temp_files(self) -> int:
        """Delete files older than 24h in every user's `temp/` directory and prune empty folders."""
        removed = 0
        now_s = time.time()
        if not self.files_root.is_dir():
            return 0
        for owner_dir in list(self.files_root.iterdir()):
            temp_dir = owner_dir / "temp"
            if not temp_dir.is_dir():
                continue
            for root, dirs, files in os.walk(temp_dir, topdown=False):
                for fn in files:
                    p = Path(root) / fn
                    if p.is_symlink():
                        continue
                    try:
                        if (now_s - p.stat().st_mtime) > TEMP_TTL_SEC:
                            p.unlink()
                            removed += 1
                    except OSError:
                        pass
                for dn in dirs:
                    dp = Path(root) / dn
                    try:
                        if dp.is_dir() and not any(dp.iterdir()):
                            dp.rmdir()
                    except OSError:
                        pass
        return removed
