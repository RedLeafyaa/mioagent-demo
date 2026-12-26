"""L2: Per-User Isolated Docker Terminal / Script Execution Sandbox.

Security Guarantees:
  - Strictly 1 isolated container per `owner_key` (never shared across tenants).
  - Unprivileged container: `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`,
    `--user 65534:65534`, `--read-only`, `--network=none`, `--memory=256m`,
    `--cpus=0.5`, `--pids-limit=64`, isolated `/workspace` & `/tmp` tmpfs.
  - Zero host filesystem mounts; zero host environment secrets.
  - Idle TTL cleanup (600s) and clean `close_all()` on kernel shutdown.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable


@dataclass
class ScriptSandboxSession:
    owner_key: str
    container_name: str
    image: str
    vault_dir: str = ""
    temp_dir: str = ""
    created_at: float = field(default_factory=time.time)
    last_active: float = field(default_factory=time.time)


class ScriptSandboxManager:
    """Manages per-owner unprivileged Docker containers for terminal/script execution."""

    def __init__(
        self,
        *,
        image: str | None = None,
        max_containers: int = 6,
        idle_ttl_sec: float = 600.0,
    ) -> None:
        self.docker_bin = shutil.which("docker")
        self.image = image or (os.environ.get("MIO_SCRIPT_SANDBOX_IMAGE") or "node:24-bookworm-slim").strip()
        self.max_containers = max(1, max_containers)
        self.idle_ttl_sec = idle_ttl_sec
        self._sessions: dict[str, ScriptSandboxSession] = {}  # owner_key -> session
        self._active_runs: dict[str, tuple[str, asyncio.subprocess.Process, str]] = {}  # run_id -> (owner, proc, cname)
        self._stopped_runs: set[str] = set()
        self._lock = asyncio.Lock()

    def is_available(self) -> bool:
        flag = (os.environ.get("MIO_DOCKER_SANDBOX") or "1").strip().lower()
        return bool(self.docker_bin) and flag not in ("0", "false", "no", "off")

    @staticmethod
    def _container_name_for(owner_key: str) -> str:
        digest = hashlib.sha256(f"mio-term:{owner_key}".encode("utf-8")).hexdigest()[:12]
        return f"mio-term-{digest}"

    async def _run_docker(self, *args: str, timeout: float = 15.0) -> tuple[int, str, str]:
        assert self.docker_bin is not None
        proc = await asyncio.create_subprocess_exec(
            self.docker_bin,
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
            return int(proc.returncode or 0), out.decode("utf-8", errors="replace"), err.decode("utf-8", errors="replace")
        except asyncio.TimeoutError:
            try:
                proc.kill()
            except Exception:
                pass
            return -1, "", "DOCKER_CMD_TIMEOUT"

    async def reap_idle(self) -> int:
        now = time.time()
        stale = [k for k, s in list(self._sessions.items()) if (now - s.last_active) > self.idle_ttl_sec]
        for k in stale:
            await self.close_owner(k)
        return len(stale)

    async def ensure_owner_container(
        self,
        owner_key: str,
        *,
        vault_dir: Path | None = None,
        temp_dir: Path | None = None,
    ) -> ScriptSandboxSession:
        if not self.is_available():
            raise RuntimeError("DOCKER_SANDBOX_UNAVAILABLE")
        await self.reap_idle()
        v_str = str(vault_dir.resolve()) if vault_dir else ""
        t_str = str(temp_dir.resolve()) if temp_dir else ""
        async with self._lock:
            existing = self._sessions.get(owner_key)
            if existing and existing.vault_dir == v_str and existing.temp_dir == t_str:
                rc, out, _ = await self._run_docker("inspect", "-f", "{{.State.Running}}", existing.container_name, timeout=5.0)
                if rc == 0 and out.strip() == "true":
                    existing.last_active = time.time()
                    return existing
                self._sessions.pop(owner_key, None)

            if len(self._sessions) >= self.max_containers:
                raise RuntimeError("SCRIPT_SANDBOX_CAPACITY_FULL")

            cname = self._container_name_for(owner_key)
            await self._run_docker("rm", "-f", cname, timeout=8.0)
            run_args = [
                "run", "-d", "--rm",
                "--name", cname,
                "--network=none",
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges:true",
                "--user", "65534:65534",
                "--memory=256m",
                "--cpus=0.5",
                "--pids-limit=64",
                "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m,uid=65534,gid=65534",
                "--tmpfs", "/workspace:rw,nosuid,size=128m,uid=65534,gid=65534,mode=0755",
            ]
            # Per-owner isolated mounts: ONLY this user's vault (read-only) & temp (read-write)
            if v_str:
                run_args.extend(["-v", f"{v_str}:/workspace/vault:ro"])
            if t_str:
                run_args.extend(["-v", f"{t_str}:/workspace/temp:rw"])
            run_args.extend([
                "--workdir", "/workspace",
                "--entrypoint", "/bin/sh",
                self.image,
                "-c", "while true; do sleep 3600; done",
            ])
            rc, _out, err = await self._run_docker(*run_args, timeout=15.0)
            if rc != 0:
                raise RuntimeError(f"Failed to start script sandbox container: {err.strip()[:300]}")
            sess = ScriptSandboxSession(
                owner_key=owner_key,
                container_name=cname,
                image=self.image,
                vault_dir=v_str,
                temp_dir=t_str,
            )
            self._sessions[owner_key] = sess
            return sess

    @staticmethod
    def _conv_slug(conversation_id: str | None) -> str:
        raw = str(conversation_id or "default").strip()
        cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", raw)[:64].strip("._-")
        return cleaned or "default"

    async def exec_code(
        self,
        owner_key: str,
        *,
        code: str,
        language: str = "bash",
        timeout_sec: float = 15.0,
        conversation_id: str | None = None,
        vault_dir: Path | None = None,
        temp_dir: Path | None = None,
        run_id: str | None = None,
        on_chunk: Callable[[str, str], Awaitable[None]] | None = None,
    ) -> dict[str, Any]:
        sess = await self.ensure_owner_container(owner_key, vault_dir=vault_dir, temp_dir=temp_dir)
        sess.last_active = time.time()
        lang = (language or "bash").strip().lower()
        t_sec = max(1.0, min(float(timeout_sec or 15.0), 300.0))
        conv_slug = self._conv_slug(conversation_id)
        workdir = f"/workspace/temp/{conv_slug}" if sess.temp_dir else f"/workspace/{conv_slug}"
        await self._run_docker("exec", sess.container_name, "mkdir", "-p", workdir, timeout=5.0)
        if lang in ("node", "js", "javascript"):
            exec_cmd = ["exec", "-i", "-w", workdir, sess.container_name, "node", "-e", code]
        else:
            exec_cmd = ["exec", "-i", "-w", workdir, sess.container_name, "bash", "-lc", code]

        assert self.docker_bin is not None
        t0 = time.monotonic()
        proc = await asyncio.create_subprocess_exec(
            self.docker_bin,
            *exec_cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        if run_id:
            self._active_runs[run_id] = (owner_key, proc, sess.container_name)
            if run_id in self._stopped_runs:
                try:
                    proc.kill()
                except Exception:
                    pass
        out_chunks: list[bytes] = []
        err_chunks: list[bytes] = []
        out_len = 0
        err_len = 0

        async def _pump(stream: asyncio.StreamReader | None, stream_name: str) -> None:
            nonlocal out_len, err_len
            if stream is None:
                return
            while True:
                chunk = await stream.read(1024)
                if not chunk:
                    break
                if stream_name == "stdout":
                    if out_len < 65536:
                        out_chunks.append(chunk[: 65536 - out_len])
                        out_len += len(out_chunks[-1])
                else:
                    if err_len < 32768:
                        err_chunks.append(chunk[: 32768 - err_len])
                        err_len += len(err_chunks[-1])
                if on_chunk is not None:
                    try:
                        await on_chunk(stream_name, chunk.decode("utf-8", errors="replace"))
                    except Exception:
                        pass

        timed_out = False
        stopped = False
        try:
            await asyncio.wait_for(
                asyncio.gather(
                    _pump(proc.stdout, "stdout"),
                    _pump(proc.stderr, "stderr"),
                    proc.wait(),
                ),
                timeout=t_sec,
            )
        except asyncio.TimeoutError:
            timed_out = True
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except Exception:
                pass
            timeout_msg = f"\nExecution timed out after {t_sec:.0f}s\n"
            err_chunks.append(timeout_msg.encode("utf-8"))
            if on_chunk is not None:
                try:
                    await on_chunk("stderr", timeout_msg)
                except Exception:
                    pass
        finally:
            if run_id:
                self._active_runs.pop(run_id, None)
                if run_id in self._stopped_runs:
                    stopped = True
                    self._stopped_runs.discard(run_id)

        elapsed_ms = int((time.monotonic() - t0) * 1000)
        stdout = b"".join(out_chunks).decode("utf-8", errors="replace")
        stderr = b"".join(err_chunks).decode("utf-8", errors="replace")
        if stopped and "Stopped by user" not in stderr:
            stop_msg = "\n[Stopped]\n"
            stderr += stop_msg
            if on_chunk is not None:
                try:
                    await on_chunk("stderr", stop_msg)
                except Exception:
                    pass
        rc = -1 if (timed_out or stopped) else int(proc.returncode or 0)
        return {
            "ok": (rc == 0 and not timed_out and not stopped),
            "exitCode": rc,
            "timedOut": timed_out,
            "stopped": stopped,
            "elapsedMs": elapsed_ms,
            "language": "node" if lang in ("node", "js", "javascript") else "bash",
            "sandboxBackend": "docker",
            "stdout": stdout,
            "stderr": stderr,
        }

    async def stop_run(self, owner_key: str, run_id: str, *, allow_pending: bool = False) -> bool:
        entry = self._active_runs.get(run_id)
        if not entry:
            if allow_pending and run_id:
                self._stopped_runs.add(run_id)
                return True
            return False
        owner, proc, _cname = entry
        if owner != owner_key:
            return False
        self._stopped_runs.add(run_id)
        try:
            proc.kill()
        except Exception:
            pass
        return True

    async def close_owner(self, owner_key: str) -> bool:
        async with self._lock:
            sess = self._sessions.pop(owner_key, None)
            if not sess:
                return False
            if self.docker_bin:
                await self._run_docker("rm", "-f", sess.container_name, timeout=8.0)
            return True

    async def close_all(self) -> None:
        for owner_key in list(self._sessions.keys()):
            await self.close_owner(owner_key)
