"""L1: Persistent Warm DSH Daemon Manager.

Keeps a single long-running DeepSeek Harness (DSH) Node.js process warm with
Cordis + system stateless MCP (`sys__curl`) already connected, eliminating the
~12s per-request Node + MCP cold start floor while preserving:
  - True concurrent multi-tenant task multiplexing over NDJSON stdio
  - Per-request cancellation (`op: "cancel"`)
  - Automatic hot-restart when `.dsh-runtime.json` upgrades DSH version
  - Clean shutdown and ephemeral `--patch` cleanup
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any, AsyncIterator

from packages.l1_dsh_engine.engine import DshEngine


class DshDaemonClient:
    """Manages one persistent warm L1 DSH worker process with NDJSON multiplexing."""

    def __init__(self, engine: DshEngine) -> None:
        self.engine = engine
        self._proc: asyncio.subprocess.Process | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._start_lock = asyncio.Lock()
        self._write_lock = asyncio.Lock()
        self._ready_event: asyncio.Event | None = None
        self._ready_error: str | None = None
        self._active_version: str | None = None
        self._active_bin: str | None = None
        self._active_proxy_url: str | None = None
        self._active_curl_enabled: bool | None = None
        self._ephemeral_files: list[Path] = []
        self._task_queues: dict[str, asyncio.Queue[dict[str, Any] | None]] = {}
        self._stderr_tail: list[str] = []
        self._wakeup_callback: Any = None
        self._extra_env: dict[str, str] = {}

    def set_wakeup_callback(self, cb: Any) -> None:
        self._wakeup_callback = cb

    def set_extra_env(self, env: dict[str, str]) -> None:
        self._extra_env = {str(k): str(v) for k, v in (env or {}).items() if v is not None}

    @property
    def is_running(self) -> bool:
        return self._proc is not None and self._proc.returncode is None

    async def ensure_started(
        self,
        *,
        proxy_base_url: str,
        mcp_patch_factory: Any = None,
        curl_enabled: bool = True,
        startup_timeout: float = 35.0,
    ) -> bool:
        """Ensure the warm daemon is running and matches the active DSH runtime & config."""
        rt = self.engine.resolve_runtime()
        if not rt.exists or not rt.bin_path or not self.engine.daemon_bridge_js.is_file():
            return False

        async with self._start_lock:
            needs_restart = (
                not self.is_running
                or self._active_bin != rt.bin_path
                or self._active_version != rt.version
                or self._active_proxy_url != proxy_base_url
                or self._active_curl_enabled != curl_enabled
            )
            if not needs_restart:
                return True

            await self._stop_locked()

            ephemeral_files: list[Path] = []
            patch_args: list[str] = []
            try:
                daemon_patch = self.engine.build_daemon_patch(proxy_base_url=proxy_base_url)
                if not daemon_patch:
                    return False
                ephemeral_files.append(daemon_patch)
                patch_args.extend(["--patch", str(daemon_patch)])

                if callable(mcp_patch_factory):
                    mcp_patch, _warnings = mcp_patch_factory()
                    if mcp_patch:
                        ephemeral_files.append(mcp_patch)
                        patch_args.extend(["--patch", str(mcp_patch)])

                ws_root = self.engine.workspaces_root
                ws_root.mkdir(parents=True, exist_ok=True)
                cmd = [
                    rt.bin_path,
                    *patch_args,
                    "--profile",
                    "headless",
                    "--json",
                    "--add-dir",
                    str(ws_root),
                    "daemon",
                ]
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    cwd=str(ws_root),
                    env={**self.engine.build_dsh_env(proxy_base_url=proxy_base_url), **self._extra_env},
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    limit=4 * 1024 * 1024,
                )
                self._proc = proc
                self._ephemeral_files = ephemeral_files
                self._ready_event = asyncio.Event()
                self._ready_error = None
                self._stderr_tail.clear()
                self._active_bin = rt.bin_path
                self._active_version = rt.version
                self._active_proxy_url = proxy_base_url
                self._active_curl_enabled = curl_enabled

                self._reader_task = asyncio.create_task(self._stdout_loop(proc))
                self._stderr_task = asyncio.create_task(self._stderr_loop(proc))

                try:
                    await asyncio.wait_for(self._ready_event.wait(), timeout=startup_timeout)
                except asyncio.TimeoutError:
                    await self._stop_locked()
                    return False

                if self._ready_error or not self.is_running:
                    await self._stop_locked()
                    return False
                return True
            except Exception:
                for p in ephemeral_files:
                    try:
                        p.unlink(missing_ok=True)
                    except OSError:
                        pass
                await self._stop_locked()
                return False

    async def _stdout_loop(self, proc: asyncio.subprocess.Process) -> None:
        assert proc.stdout is not None
        try:
            while True:
                raw = await proc.stdout.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(ev, dict):
                    continue

                etype = ev.get("type")
                if etype == "ready":
                    if self._ready_event:
                        self._ready_event.set()
                    continue
                if etype == "fatal":
                    self._ready_error = str(ev.get("message") or "DSH daemon fatal error")
                    if self._ready_event:
                        self._ready_event.set()
                    continue

                tid = ev.get("taskId")
                if isinstance(tid, str) and tid in self._task_queues:
                    await self._task_queues[tid].put(ev)
                elif ev.get("wakeup") is True and callable(self._wakeup_callback):
                    try:
                        res = self._wakeup_callback(ev)
                        if asyncio.iscoroutine(res):
                            asyncio.create_task(res)
                    except Exception:
                        pass
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        finally:
            if self._ready_event and not self._ready_event.is_set():
                self._ready_error = self._ready_error or "DSH daemon exited before ready"
                self._ready_event.set()
            # Unblock all waiting tasks cleanly if daemon exits unexpectedly
            for q in list(self._task_queues.values()):
                try:
                    q.put_nowait(None)
                except Exception:
                    pass

    async def _stderr_loop(self, proc: asyncio.subprocess.Process) -> None:
        assert proc.stderr is not None
        try:
            while True:
                raw = await proc.stderr.readline()
                if not raw:
                    break
                text = raw.decode("utf-8", errors="replace").rstrip()
                if text:
                    self._stderr_tail.append(text)
                    if len(self._stderr_tail) > 50:
                        del self._stderr_tail[:-50]
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    async def _send_cmd(self, payload: dict[str, Any]) -> None:
        proc = self._proc
        if not proc or proc.returncode is not None or not proc.stdin:
            raise RuntimeError("DSH daemon is not running")
        data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        async with self._write_lock:
            proc.stdin.write(data)
            await proc.stdin.drain()

    async def cancel_task(self, task_id: str) -> None:
        if not self.is_running:
            return
        try:
            await self._send_cmd({"op": "cancel", "taskId": task_id})
        except Exception:
            pass

    async def run_task_stream(
        self,
        *,
        task_id: str,
        cwd: str,
        prompt: str,
        cancel_event: asyncio.Event,
        conversation_key: str | None = None,
        owner_key: str | None = None,
        tenant_id: str | None = None,
        user_id: str | None = None,
        conversation_id: str | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        """Submit a task to the warm daemon and yield NDJSON events in real time."""
        queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self._task_queues[task_id] = queue

        cancel_watcher: asyncio.Task[None] | None = None

        async def _watch_cancel() -> None:
            await cancel_event.wait()
            await self.cancel_task(task_id)

        try:
            cancel_watcher = asyncio.create_task(_watch_cancel())
            run_payload: dict[str, Any] = {
                "op": "run",
                "taskId": task_id,
                "cwd": cwd,
                "prompt": prompt,
            }
            if conversation_key:
                run_payload["conversationKey"] = conversation_key
            if owner_key:
                run_payload["ownerKey"] = owner_key
            if tenant_id:
                run_payload["tenantId"] = tenant_id
            if user_id:
                run_payload["userId"] = user_id
            if conversation_id:
                run_payload["conversationId"] = conversation_id
            await self._send_cmd(run_payload)
            while True:
                ev = await queue.get()
                if ev is None:
                    # Daemon died mid-task
                    yield {
                        "type": "final",
                        "taskId": task_id,
                        "text": "",
                        "reason": {"kind": "error", "error": {"message": "DSH daemon disconnected"}},
                    }
                    break
                yield ev
                if ev.get("type") == "final":
                    break
        finally:
            self._task_queues.pop(task_id, None)
            if cancel_watcher and not cancel_watcher.done():
                cancel_watcher.cancel()
                try:
                    await cancel_watcher
                except asyncio.CancelledError:
                    pass

    async def stop(self) -> None:
        async with self._start_lock:
            await self._stop_locked()

    async def _stop_locked(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is not None and proc.returncode is None:
            try:
                if proc.stdin and not proc.stdin.is_closing():
                    proc.stdin.write(b'{"op":"shutdown"}\n')
                    await proc.stdin.drain()
                    proc.stdin.close()
            except Exception:
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.5)
            except asyncio.TimeoutError:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    proc.kill()
                    try:
                        await proc.wait()
                    except Exception:
                        pass

        for t in (self._reader_task, self._stderr_task):
            if t and not t.done():
                t.cancel()
                try:
                    await t
                except asyncio.CancelledError:
                    pass
        self._reader_task = None
        self._stderr_task = None

        for p in self._ephemeral_files:
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
        self._ephemeral_files = []
        self._active_bin = None
        self._active_version = None
        self._active_proxy_url = None
        self._active_curl_enabled = None
