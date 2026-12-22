"""L2: Native Python Browser Sandbox Manager with Live User-Visible CDP Screencast.

Architecture:
  - Uses Headless Chrome (`--headless=new`) with clean isolated `--user-data-dir`,
    so it works on servers/WSL without an X11 display AND streams its real visual
    viewport live to the L4 frontend via CDP `Page.startScreencast`.
  - Binary screencast frame protocol (matches `docs/LAYER-CONTRACTS.md`):
      [0..3]   uint32 BE seq
      [4..11]  uint64 BE timestamp_ms
      [12..13] uint16 BE width
      [14..15] uint16 BE height
      [16..]   JPEG payload bytes
  - Supports interactive takeover from L4 clients (mouse click/move, keyboard,
    scroll, URL navigation) forwarded directly to Chrome via CDP.
  - Enforces SSRF URL validation, per-tenant ownership, concurrency cap, and
    automatic idle TTL cleanup so Chrome processes never leak.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import secrets
import shutil
import socket
import struct
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx
import websockets
from fastapi import WebSocket

from packages.l2_agent_kernel.mcp_projector import validate_user_mcp_url

DEFAULT_CHROME_CANDIDATES = (
    str(Path.home() / "chrome-install" / "opt" / "google" / "chrome" / "chrome"),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
)


def find_chrome_binary() -> str | None:
    env_bin = (os.environ.get("MIRROR_CHROME_BIN") or os.environ.get("CHROME_BIN") or "").strip()
    if env_bin and Path(env_bin).is_file():
        return env_bin
    for cand in DEFAULT_CHROME_CANDIDATES:
        if Path(cand).is_file():
            return cand
    for name in ("google-chrome", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    return None


def _pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def pack_screencast_frame(seq: int, ts_ms: int, width: int, height: int, jpeg_bytes: bytes) -> bytes:
    header = struct.pack(">IQHH", seq & 0xFFFFFFFF, ts_ms, width & 0xFFFF, height & 0xFFFF)
    return header + jpeg_bytes


@dataclass
class BrowserSession:
    session_id: str
    owner_key: str
    conversation_id: str
    token: str
    debug_port: int
    profile_dir: Path
    proc: asyncio.subprocess.Process
    cdp_ws: Any = None
    cdp_task: asyncio.Task[Any] | None = None
    viewers: set[WebSocket] = field(default_factory=set)
    current_url: str = "about:blank"
    title: str = ""
    width: int = 1280
    height: int = 800
    seq: int = 0
    last_frame: bytes | None = None
    created_at: float = field(default_factory=time.time)
    last_active: float = field(default_factory=time.time)
    _rpc_id: int = 0
    _pending_rpc: dict[int, asyncio.Future[dict[str, Any]]] = field(default_factory=dict)

    async def cdp_call(self, method: str, params: dict[str, Any] | None = None, timeout: float = 10.0) -> dict[str, Any]:
        if not self.cdp_ws:
            raise RuntimeError("CDP connection not ready")
        self._rpc_id += 1
        cid = self._rpc_id
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending_rpc[cid] = fut
        await self.cdp_ws.send(json.dumps({"id": cid, "method": method, "params": params or {}}))
        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self._pending_rpc.pop(cid, None)

    async def broadcast_frame(self, frame: bytes) -> None:
        self.last_frame = frame
        dead: list[WebSocket] = []
        for ws in list(self.viewers):
            try:
                await ws.send_bytes(frame)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.viewers.discard(ws)

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "sessionId": self.session_id,
            "conversationId": self.conversation_id,
            "url": self.current_url,
            "title": self.title,
            "width": self.width,
            "height": self.height,
            "wsPath": f"/ws/mirror/{self.session_id}",
            "viewers": len(self.viewers),
            "createdAt": int(self.created_at * 1000),
            "lastActiveAt": int(self.last_active * 1000),
            "running": self.proc.returncode is None,
        }


class BrowserSandboxManager:
    """Manages on-demand Headless Chrome sandboxes with live CDP screencast."""

    def __init__(self, *, max_sessions: int = 3, idle_ttl_sec: float = 600.0):
        self.chrome_bin = find_chrome_binary()
        self.max_sessions = max(1, max_sessions)
        self.idle_ttl_sec = idle_ttl_sec
        self._sessions: dict[str, BrowserSession] = {}
        self._lock = asyncio.Lock()

    def is_available(self) -> bool:
        return bool(self.chrome_bin and Path(self.chrome_bin).is_file())

    def get(self, session_id: str) -> BrowserSession | None:
        return self._sessions.get(session_id)

    def list_for_owner(self, owner_key: str) -> list[dict[str, Any]]:
        return [s.to_public_dict() for s in self._sessions.values() if s.owner_key == owner_key]

    async def reap_idle(self) -> int:
        now = time.time()
        stale = [
            sid
            for sid, s in list(self._sessions.items())
            if (now - s.last_active) > self.idle_ttl_sec or s.proc.returncode is not None
        ]
        for sid in stale:
            await self.close_session(sid)
        return len(stale)

    async def create_session(
        self,
        *,
        owner_key: str,
        conversation_id: str,
        initial_url: str | None = None,
        width: int = 1280,
        height: int = 800,
    ) -> BrowserSession:
        await self.reap_idle()
        if not self.is_available():
            raise RuntimeError("Chrome binary not found on host")

        if initial_url:
            ok, reason = validate_user_mcp_url(initial_url)
            if not ok:
                raise ValueError(reason)

        async with self._lock:
            if len(self._sessions) >= self.max_sessions:
                # Reclaim oldest idle session if cap reached
                oldest = min(self._sessions.values(), key=lambda s: s.last_active)
                await self._close_locked(oldest.session_id)

            session_id = f"sbx-{secrets.token_hex(6)}"
            token = secrets.token_urlsafe(24)
            debug_port = _pick_free_port()
            profile_dir = Path(tempfile.mkdtemp(prefix=f"mio-chrome-{session_id}-"))

            cmd = [
                str(self.chrome_bin),
                "--headless=new",
                "--no-sandbox",
                "--disable-gpu",
                "--disable-dev-shm-usage",
                "--disable-extensions",
                "--disable-background-networking",
                f"--window-size={width},{height}",
                f"--user-data-dir={profile_dir}",
                f"--remote-debugging-port={debug_port}",
                "about:blank",
            ]
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            sess = BrowserSession(
                session_id=session_id,
                owner_key=owner_key,
                conversation_id=conversation_id,
                token=token,
                debug_port=debug_port,
                profile_dir=profile_dir,
                proc=proc,
                width=width,
                height=height,
            )
            self._sessions[session_id] = sess

        try:
            await self._attach_cdp(sess)
            if initial_url:
                await self.navigate(session_id, initial_url)
            return sess
        except Exception:
            await self.close_session(session_id)
            raise

    async def _attach_cdp(self, sess: BrowserSession) -> None:
        ws_url = None
        async with httpx.AsyncClient(timeout=2.0) as client:
            for _ in range(30):
                try:
                    r = await client.get(f"http://127.0.0.1:{sess.debug_port}/json/list")
                    if r.status_code == 200:
                        targets = r.json()
                        for t in targets:
                            if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                                ws_url = t["webSocketDebuggerUrl"]
                                break
                        if ws_url:
                            break
                except Exception:
                    pass
                await asyncio.sleep(0.15)

        if not ws_url:
            raise RuntimeError("Timed out waiting for Chrome CDP target")

        sess.cdp_ws = await websockets.connect(ws_url, max_size=8 * 1024 * 1024)
        sess.cdp_task = asyncio.create_task(self._cdp_reader_loop(sess))

        await sess.cdp_call("Page.enable")
        await sess.cdp_call(
            "Emulation.setDeviceMetricsOverride",
            {"width": sess.width, "height": sess.height, "deviceScaleFactor": 1, "mobile": False},
        )
        await sess.cdp_call(
            "Page.startScreencast",
            {"format": "jpeg", "quality": 65, "maxWidth": sess.width, "maxHeight": sess.height, "everyNthFrame": 1},
        )

    async def _cdp_reader_loop(self, sess: BrowserSession) -> None:
        try:
            async for raw in sess.cdp_ws:
                msg = json.loads(raw)
                if "id" in msg:
                    fut = sess._pending_rpc.get(msg["id"])
                    if fut and not fut.done():
                        fut.set_result(msg.get("result") or {})
                    continue
                method = msg.get("method")
                params = msg.get("params") or {}
                if method == "Page.screencastFrame":
                    data_b64 = params.get("data") or ""
                    frame_sid = params.get("sessionId")
                    meta = params.get("metadata") or {}
                    if frame_sid is not None:
                        asyncio.create_task(
                            sess.cdp_ws.send(
                                json.dumps(
                                    {
                                        "id": 999999,
                                        "method": "Page.screencastFrameAck",
                                        "params": {"sessionId": frame_sid},
                                    }
                                )
                            )
                        )
                    if data_b64:
                        sess.seq += 1
                        jpeg = base64.b64decode(data_b64)
                        w = int(meta.get("deviceWidth") or sess.width)
                        h = int(meta.get("deviceHeight") or sess.height)
                        frame = pack_screencast_frame(sess.seq, int(time.time() * 1000), w, h, jpeg)
                        await sess.broadcast_frame(frame)
                elif method == "Page.frameNavigated":
                    frame_info = params.get("frame") or {}
                    if not frame_info.get("parentId") and frame_info.get("url"):
                        sess.current_url = str(frame_info["url"])
        except Exception:
            pass

    async def navigate(self, session_id: str, url: str) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        ok, reason = validate_user_mcp_url(url)
        if not ok:
            raise ValueError(reason)
        sess.last_active = time.time()
        res = await sess.cdp_call("Page.navigate", {"url": url}, timeout=15.0)
        sess.current_url = url
        return {"ok": True, "url": url, "frameId": res.get("frameId")}

    async def handle_viewer_input(self, session_id: str, msg: dict[str, Any]) -> None:
        sess = self._sessions.get(session_id)
        if not sess:
            return
        sess.last_active = time.time()
        kind = msg.get("type")
        if kind == "mouse":
            await sess.cdp_call(
                "Input.dispatchMouseEvent",
                {
                    "type": msg.get("event", "mousePressed"),
                    "x": float(msg.get("x", 0)),
                    "y": float(msg.get("y", 0)),
                    "button": msg.get("button", "left"),
                    "clickCount": int(msg.get("clickCount", 1)),
                },
            )
        elif kind == "scroll":
            await sess.cdp_call(
                "Input.dispatchMouseEvent",
                {
                    "type": "mouseWheel",
                    "x": float(msg.get("x", sess.width / 2)),
                    "y": float(msg.get("y", sess.height / 2)),
                    "deltaX": float(msg.get("deltaX", 0)),
                    "deltaY": float(msg.get("deltaY", 0)),
                },
            )
        elif kind == "key":
            await sess.cdp_call(
                "Input.dispatchKeyEvent",
                {
                    "type": msg.get("event", "keyDown"),
                    "key": str(msg.get("key") or ""),
                    "text": str(msg.get("text") or ""),
                },
            )
        elif kind == "navigate" and msg.get("url"):
            await self.navigate(session_id, str(msg["url"]))

    async def extract_page_text(self, session_id: str, max_chars: int = 8000) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        sess.last_active = time.time()
        res = await sess.cdp_call(
            "Runtime.evaluate",
            {
                "expression": "JSON.stringify({title: document.title, url: location.href, text: (document.body ? document.body.innerText : '').slice(0, "
                + str(max(500, min(max_chars, 40000)))
                + ")})",
                "returnByValue": True,
            },
        )
        raw = (res.get("result") or {}).get("value") or "{}"
        parsed = json.loads(raw) if isinstance(raw, str) else {}
        sess.title = str(parsed.get("title") or "")
        sess.current_url = str(parsed.get("url") or sess.current_url)
        return parsed

    async def close_session(self, session_id: str) -> bool:
        async with self._lock:
            return await self._close_locked(session_id)

    async def _close_locked(self, session_id: str) -> bool:
        sess = self._sessions.pop(session_id, None)
        if not sess:
            return False
        if sess.cdp_task:
            sess.cdp_task.cancel()
        if sess.cdp_ws:
            try:
                await sess.cdp_ws.close()
            except Exception:
                pass
        for ws in list(sess.viewers):
            try:
                await ws.close()
            except Exception:
                pass
        sess.viewers.clear()
        if sess.proc.returncode is None:
            sess.proc.terminate()
            try:
                await asyncio.wait_for(sess.proc.wait(), timeout=4.0)
            except Exception:
                sess.proc.kill()
        shutil.rmtree(sess.profile_dir, ignore_errors=True)
        return True

    async def close_all(self) -> None:
        for sid in list(self._sessions.keys()):
            await self.close_session(sid)
