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
from urllib.parse import quote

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


def _pick_free_display() -> int:
    for d in range(50, 199):
        if not Path(f"/tmp/.X11-unix/X{d}").exists() and not Path(f"/tmp/.X{d}-lock").exists():
            return d
    return 99


def pack_screencast_frame(seq: int, ts_ms: int, width: int, height: int, jpeg_bytes: bytes) -> bytes:
    header = struct.pack(">IQHH", seq & 0xFFFFFFFF, ts_ms, width & 0xFFFF, height & 0xFFFF)
    return header + jpeg_bytes


def _clamp_int(val: Any, lo: int, hi: int, default: int) -> int:
    try:
        return max(lo, min(hi, int(round(float(val)))))
    except Exception:
        return default


def _env_int(name: str, lo: int, hi: int, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    return _clamp_int(raw, lo, hi, default)


@dataclass
class StreamSettings:
    """L2 browser stream parameters (shared across VNC RFB, X11 HTTP fallback, and CDP screencast).

    - quality:     0..9  (0=lowest, 9=highest; maps directly to noVNC qualityLevel, and 20..95 JPEG quality)
    - compression: 0..9  (0=lowest latency/least compression, 9=max compression; maps directly to noVNC compressionLevel)
    - fps:         1..30 (target max frame rate for X11 polling/cache and CDP frame pacing)
    """
    quality: int = 5
    compression: int = 6
    fps: int = 5

    def clone(self) -> "StreamSettings":
        return StreamSettings(quality=self.quality, compression=self.compression, fps=self.fps)

    def to_dict(self) -> dict[str, int]:
        return {
            "quality": int(self.quality),
            "compression": int(self.compression),
            "fps": int(self.fps),
        }

    def effective_jpeg_quality(self) -> int:
        base = 20 + int(round((self.quality / 9.0) * 75))
        comp_penalty = max(0, int(self.compression) - 4) * 3
        return max(15, min(95, base - comp_penalty))

    def cdp_every_nth_frame(self) -> int:
        if self.fps >= 20:
            return 1
        if self.fps >= 10:
            return 2
        if self.fps >= 5:
            return 3
        return 4

    def merged_with(self, patch: dict[str, Any] | None) -> "StreamSettings":
        if not isinstance(patch, dict):
            return self.clone()
        return StreamSettings(
            quality=_clamp_int(patch.get("quality"), 0, 9, self.quality) if "quality" in patch and patch.get("quality") is not None else self.quality,
            compression=_clamp_int(patch.get("compression"), 0, 9, self.compression) if "compression" in patch and patch.get("compression") is not None else self.compression,
            fps=_clamp_int(patch.get("fps"), 1, 30, self.fps) if "fps" in patch and patch.get("fps") is not None else self.fps,
        )


def load_l2_agent_stream_defaults() -> StreamSettings:
    """Default stream settings when Agent (non-human) controls the browser."""
    return StreamSettings(
        quality=_env_int("MIO_STREAM_AGENT_QUALITY", 0, 9, 5),
        compression=_env_int("MIO_STREAM_AGENT_COMPRESSION", 0, 9, 6),
        fps=_env_int("MIO_STREAM_AGENT_FPS", 1, 30, 5),
    )


def load_l2_human_stream_defaults() -> StreamSettings:
    """Default stream settings when Human takes over the browser."""
    return StreamSettings(
        quality=_env_int("MIO_STREAM_HUMAN_QUALITY", 0, 9, 7),
        compression=_env_int("MIO_STREAM_HUMAN_COMPRESSION", 0, 9, 2),
        fps=_env_int("MIO_STREAM_HUMAN_FPS", 1, 30, 15),
    )


@dataclass
class BrowserSession:
    session_id: str
    owner_key: str
    conversation_id: str
    token: str
    debug_port: int
    profile_dir: Path
    proc: asyncio.subprocess.Process | None = None
    container_name: str = ""
    display_num: int = 0
    vnc_port: int = 0
    vnc_proc: asyncio.subprocess.Process | None = None
    wm_proc: asyncio.subprocess.Process | None = None
    stream_mode: str = "cdp"
    cdp_ws: Any = None
    cdp_task: asyncio.Task[Any] | None = None
    viewers: set[WebSocket] = field(default_factory=set)
    current_url: str = "about:blank"
    title: str = ""
    owner: str = "agent"
    capture_paused: bool = False
    human_control_since: float = 0.0
    last_human_input_at: float = 0.0
    _handback_task: asyncio.Task[Any] | None = None
    active_target_id: str = ""
    tabs: list[dict[str, Any]] = field(default_factory=list)
    width: int = 1280
    height: int = 800
    seq: int = 0
    last_frame: bytes | None = None
    created_at: float = field(default_factory=time.time)
    last_active: float = field(default_factory=time.time)
    _known_target_ids: set[str] = field(default_factory=set)
    _tab_order: list[str] = field(default_factory=list)
    milestone_frames: list[dict[str, Any]] = field(default_factory=list)
    paused_while_hidden: bool = False
    quality_mode: str = "standard"
    agent_stream: StreamSettings = field(default_factory=load_l2_agent_stream_defaults)
    human_stream: StreamSettings = field(default_factory=load_l2_human_stream_defaults)
    human_stream_defaults: StreamSettings = field(default_factory=load_l2_human_stream_defaults)
    human_stream_custom: bool = False
    _last_cdp_frame_ts: float = 0.0
    human_handback_note: str = ""

    @property
    def active_stream(self) -> StreamSettings:
        return self.human_stream if self.owner == "human" else self.agent_stream
    _agent_in_flight: asyncio.Task[Any] | None = None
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

    def record_milestone(self, jpeg: bytes, label: str = "") -> None:
        if not jpeg or self.owner == "human" or self.capture_paused:
            return
        try:
            b64 = base64.b64encode(jpeg).decode("ascii")
            entry = {
                "ts": int(time.time() * 1000),
                "url": self.current_url,
                "title": self.title or self.current_url,
                "label": label or self.title or self.current_url,
                "dataUrl": f"data:image/jpeg;base64,{b64}",
            }
            if self.milestone_frames and self.milestone_frames[-1].get("url") == entry["url"] and (entry["ts"] - int(self.milestone_frames[-1].get("ts") or 0)) < 2500:
                self.milestone_frames[-1] = entry
            else:
                self.milestone_frames.append(entry)
                if len(self.milestone_frames) > 5:
                    self.milestone_frames = self.milestone_frames[-5:]
        except Exception:
            pass

    async def broadcast_frame(self, frame: bytes) -> None:
        # Always keep latest frame for HTTP fallback rendering even during human takeover
        self.last_frame = frame
        dead: list[WebSocket] = []
        for ws in list(self.viewers):
            try:
                await ws.send_bytes(frame)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.viewers.discard(ws)

    async def broadcast_status(self) -> None:
        payload = {
            "type": "status",
            "sessionId": self.session_id,
            "url": self.current_url,
            "title": self.title,
            "owner": self.owner,
            "capturePaused": bool(self.capture_paused or self.owner == "human"),
            "pausedWhileHidden": bool(self.paused_while_hidden),
            "qualityMode": self.quality_mode,
            "streamSettings": self.active_stream.to_dict(),
            "humanStreamSettings": self.human_stream.to_dict(),
            "humanStreamIsDefault": not self.human_stream_custom,
            "streamDefaults": {
                "agent": self.agent_stream.to_dict(),
                "human": self.human_stream_defaults.to_dict(),
            },
            "showStreamQualityControls": True,
            "adaptiveQualityLocked": False,
            "activeTargetId": self.active_target_id,
            "tabs": self.tabs,
            "milestoneFrames": self.milestone_frames,
        }
        dead: list[WebSocket] = []
        for ws in list(self.viewers):
            try:
                await ws.send_json(payload)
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
            "owner": self.owner,
            "capturePaused": bool(self.capture_paused or self.owner == "human"),
            "pausedWhileHidden": bool(self.paused_while_hidden),
            "qualityMode": self.quality_mode,
            "streamSettings": self.active_stream.to_dict(),
            "humanStreamSettings": self.human_stream.to_dict(),
            "humanStreamIsDefault": not self.human_stream_custom,
            "streamDefaults": {
                "agent": self.agent_stream.to_dict(),
                "human": self.human_stream_defaults.to_dict(),
            },
            "milestoneFrames": self.milestone_frames,
            "showStreamQualityControls": True,
            "adaptiveQualityLocked": False,
            "activeTargetId": self.active_target_id,
            "tabs": self.tabs,
            "width": self.width,
            "height": self.height,
            "wsPath": f"/ws/mirror/{self.session_id}",
            "vncWsPath": f"/ws/vnc/{self.session_id}" if self.vnc_port else "",
            "streamMode": self.stream_mode,
            "viewers": len(self.viewers),
            "createdAt": int(self.created_at * 1000),
            "lastActiveAt": int(self.last_active * 1000),
            "running": bool(self.container_name) or (self.proc is not None and self.proc.returncode is None),
            "sandboxBackend": "docker" if self.container_name else "host",
        }


class BrowserSessionConflictError(RuntimeError):
    """Raised when the same owner already has an active browser in another conversation."""

    def __init__(self, existing: BrowserSession) -> None:
        self.existing = existing
        super().__init__(f"BROWSER_SESSION_CONFLICT:{existing.session_id}")


class BrowserSandboxManager:
    """Manages on-demand Headless Chrome sandboxes with live CDP screencast."""

    def __init__(self, *, max_sessions: int = 3, idle_ttl_sec: float = 600.0):
        self.chrome_bin = find_chrome_binary()
        self.docker_bin = shutil.which("docker")
        self.docker_image = (os.environ.get("MIO_BROWSER_DOCKER_IMAGE") or "dockerdemo/chrome-node:latest").strip()
        self.docker_network = (os.environ.get("MIO_DOCKER_SANDBOX_NETWORK") or "mio-sandbox-net").strip()
        self.max_sessions = max(1, max_sessions)
        self.idle_ttl_sec = idle_ttl_sec
        self._sessions: dict[str, BrowserSession] = {}
        self._lock = asyncio.Lock()
        self.agent_stream_defaults: StreamSettings = load_l2_agent_stream_defaults()
        self.human_stream_defaults: StreamSettings = load_l2_human_stream_defaults()

    def get_stream_defaults(self) -> dict[str, dict[str, int]]:
        return {
            "agent": self.agent_stream_defaults.to_dict(),
            "human": self.human_stream_defaults.to_dict(),
        }

    async def update_stream_defaults(
        self,
        *,
        agent: dict[str, Any] | None = None,
        human: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if isinstance(agent, dict):
            self.agent_stream_defaults = self.agent_stream_defaults.merged_with(agent)
        if isinstance(human, dict):
            self.human_stream_defaults = self.human_stream_defaults.merged_with(human)
        for sess in list(self._sessions.values()):
            sess.agent_stream = self.agent_stream_defaults.clone()
            sess.human_stream_defaults = self.human_stream_defaults.clone()
            if not sess.human_stream_custom:
                sess.human_stream = self.human_stream_defaults.clone()
            if hasattr(sess, "_x11_frame_ts"):
                sess._x11_frame_ts = 0.0
            await self._apply_cdp_stream_settings(sess)
            await sess.broadcast_status()
        return {"ok": True, "defaults": self.get_stream_defaults()}

    def _docker_enabled(self) -> bool:
        flag = (os.environ.get("MIO_DOCKER_SANDBOX") or os.environ.get("MIO_BROWSER_DOCKER") or "1").strip().lower()
        return bool(self.docker_bin) and flag not in ("0", "false", "no", "off")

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
            return -1, "", "DOCKER_TIMEOUT"

    async def _ensure_docker_ready(self) -> bool:
        if not self._docker_enabled():
            return False
        rc, _, _ = await self._run_docker("image", "inspect", self.docker_image, timeout=5.0)
        if rc != 0:
            return False
        rc_net, _, _ = await self._run_docker("network", "inspect", self.docker_network, timeout=5.0)
        if rc_net != 0:
            await self._run_docker(
                "network", "create", "--driver", "bridge",
                "-o", "com.docker.network.bridge.enable_icc=false",
                self.docker_network,
                timeout=10.0,
            )
        return True

    def is_available(self) -> bool:
        return bool(self._docker_enabled() or (self.chrome_bin and Path(self.chrome_bin).is_file()))

    def get(self, session_id: str) -> BrowserSession | None:
        return self._sessions.get(session_id)

    def list_for_owner(self, owner_key: str) -> list[dict[str, Any]]:
        return [s.to_public_dict() for s in self._sessions.values() if s.owner_key == owner_key]

    async def reap_idle(self) -> int:
        now = time.time()
        stale = [
            sid
            for sid, s in list(self._sessions.items())
            if (now - s.last_active) > self.idle_ttl_sec or (not s.container_name and s.proc is not None and s.proc.returncode is not None)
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
        force_replace: bool = False,
    ) -> BrowserSession:
        await self.reap_idle()
        if not self.is_available():
            raise RuntimeError("Chrome binary not found on host")

        if initial_url:
            ok, reason = validate_user_mcp_url(initial_url)
            if not ok:
                raise ValueError(reason)

        reuse_sess: BrowserSession | None = None
        async with self._lock:
            owner_sessions = [s for s in self._sessions.values() if s.owner_key == owner_key]
            same_conv = [s for s in owner_sessions if s.conversation_id == conversation_id]
            if same_conv and not force_replace:
                reuse_sess = same_conv[0]
                reuse_sess.last_active = time.time()
            elif owner_sessions and not force_replace:
                other = max(owner_sessions, key=lambda s: s.last_active)
                raise BrowserSessionConflictError(other)
            else:
                while len(owner_sessions) >= 1:
                    oldest_own = min(owner_sessions, key=lambda s: s.last_active)
                    await self._close_locked(oldest_own.session_id)
                    owner_sessions.remove(oldest_own)
                if len(self._sessions) >= self.max_sessions:
                    raise RuntimeError("SANDBOX_CAPACITY_FULL")

        if reuse_sess is not None:
            if initial_url and initial_url != reuse_sess.current_url:
                await self.navigate(reuse_sess.session_id, initial_url)
            return reuse_sess

        async with self._lock:

            session_id = f"sbx-{secrets.token_hex(6)}"
            token = secrets.token_urlsafe(24)
            debug_port = _pick_free_port()
            profile_dir = Path(tempfile.mkdtemp(prefix=f"mio-chrome-{session_id}-"))

            xvnc_bin = shutil.which("Xvnc")
            openbox_bin = shutil.which("openbox")
            display_num = 0
            vnc_port = 0
            vnc_proc = None
            wm_proc = None
            proc = None
            container_name = ""
            stream_mode = "cdp"

            use_docker = await self._ensure_docker_ready()
            if use_docker:
                container_name = f"mio-sbx-{session_id}"
                await self._run_docker("rm", "-f", container_name, timeout=8.0)
                rc, _out, err = await self._run_docker(
                    "run", "-d", "--rm",
                    "--name", container_name,
                    "--network", self.docker_network,
                    "--cap-drop=ALL",
                    "--security-opt=no-new-privileges:true",
                    "--memory=1536m",
                    "--cpus=1.5",
                    "--pids-limit=256",
                    "--shm-size=512m",
                    "-p", f"127.0.0.1:{debug_port}:9222",
                    "-e", f"START_URL={initial_url or 'https://example.com'}",
                    "-e", f"SCREEN={width}x{height}x24",
                    self.docker_image,
                    timeout=15.0,
                )
                if rc != 0:
                    raise RuntimeError(f"Failed to start browser Docker container: {err.strip()[:300]}")
            elif xvnc_bin:
                display_num = _pick_free_display()
                vnc_port = _pick_free_port()
                vnc_cmd = [
                    xvnc_bin,
                    f":{display_num}",
                    "-rfbport", str(vnc_port),
                    "-localhost", "yes",
                    "-SecurityTypes", "None",
                    "-geometry", f"{width}x{height}",
                    "-depth", "24",
                    "-AlwaysShared",
                    "-AcceptSetDesktopSize=1",
                ]
                vnc_proc = await asyncio.create_subprocess_exec(
                    *vnc_cmd,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                # Wait for private Xvnc TCP port to come up (up to 3s)
                vnc_ready = False
                for _ in range(30):
                    try:
                        r_s, w_s = await asyncio.open_connection("127.0.0.1", vnc_port)
                        w_s.close()
                        await w_s.wait_closed()
                        vnc_ready = True
                        break
                    except Exception:
                        await asyncio.sleep(0.1)

                if vnc_ready:
                    stream_mode = "vnc"
                    # STRICT WSLg isolation: unset WAYLAND_DISPLAY and bind strictly to private Xvnc DISPLAY
                    iso_env = dict(os.environ)
                    iso_env["DISPLAY"] = f":{display_num}"
                    iso_env.pop("WAYLAND_DISPLAY", None)
                    iso_env["XDG_SESSION_TYPE"] = "x11"
                    if openbox_bin:
                        wm_proc = await asyncio.create_subprocess_exec(
                            openbox_bin,
                            env=iso_env,
                            stdout=asyncio.subprocess.DEVNULL,
                            stderr=asyncio.subprocess.DEVNULL,
                        )
                        await asyncio.sleep(0.25)
                    cmd = [
                        str(self.chrome_bin),
                        "--ozone-platform=x11",
                        "--no-sandbox",
                        "--disable-gpu",
                        "--disable-dev-shm-usage",
                        "--no-first-run",
                        "--no-default-browser-check",
                        "--test-type",
                        "--disable-sync",
                        "--disable-features=SignInProfileCreation,ChromeWhatsNewUI",
                        "--disable-background-networking",
                        "--window-position=0,0",
                        f"--window-size={width},{height}",
                        "--start-maximized",
                        f"--user-data-dir={profile_dir}",
                        f"--remote-debugging-port={debug_port}",
                        initial_url or "https://example.com",
                    ]
                    proc = await asyncio.create_subprocess_exec(
                        *cmd,
                        env=iso_env,
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.DEVNULL,
                    )
                else:
                    try:
                        vnc_proc.kill()
                    except Exception:
                        pass
                    vnc_proc = None
                    vnc_port = 0
                    display_num = 0

            if not container_name and stream_mode != "vnc":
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
                container_name=container_name,
                display_num=display_num,
                vnc_port=vnc_port,
                vnc_proc=vnc_proc,
                wm_proc=wm_proc,
                stream_mode=stream_mode,
                current_url=initial_url or "https://example.com",
                width=width,
                height=height,
                agent_stream=self.agent_stream_defaults.clone(),
                human_stream=self.human_stream_defaults.clone(),
                human_stream_defaults=self.human_stream_defaults.clone(),
                human_stream_custom=False,
            )
            self._sessions[session_id] = sess

        try:
            await self._attach_cdp(sess)
            if initial_url and sess.stream_mode != "vnc" and not sess.container_name:
                await self.navigate(session_id, initial_url)
            elif sess.stream_mode == "vnc":
                asyncio.create_task(self._post_nav_snapshot(session_id))
            return sess
        except Exception:
            await self.close_session(session_id)
            raise

    async def _fetch_page_targets(self, sess: BrowserSession) -> list[dict[str, Any]]:
        try:
            async with httpx.AsyncClient(timeout=2.5) as client:
                r = await client.get(f"http://127.0.0.1:{sess.debug_port}/json/list")
                if r.status_code == 200:
                    return [
                        t for t in r.json()
                        if t.get("type") == "page" and t.get("id") and t.get("webSocketDebuggerUrl")
                    ]
        except Exception:
            pass
        return []

    async def _attach_cdp(self, sess: BrowserSession) -> None:
        first_target: dict[str, Any] | None = None
        for _ in range(30):
            targets = await self._fetch_page_targets(sess)
            if targets:
                first_target = targets[0]
                break
            await asyncio.sleep(0.15)

        if not first_target:
            raise RuntimeError("Timed out waiting for Chrome CDP target")

        sess._known_target_ids = {str(first_target["id"])}
        await self._switch_cdp_target(sess, str(first_target["id"]), str(first_target["webSocketDebuggerUrl"]))
        await self.sync_tabs(sess.session_id, auto_switch_new=False)

    async def _switch_cdp_target(self, sess: BrowserSession, target_id: str, ws_url: str) -> None:
        old_task = sess.cdp_task
        old_ws = sess.cdp_ws
        sess.cdp_task = None
        sess.cdp_ws = None
        for fut in list(sess._pending_rpc.values()):
            if not fut.done():
                fut.cancel()
        sess._pending_rpc.clear()
        if old_task:
            old_task.cancel()
        if old_ws:
            try:
                await old_ws.close()
            except Exception:
                pass

        try:
            async with httpx.AsyncClient(timeout=2.0) as client:
                await client.get(f"http://127.0.0.1:{sess.debug_port}/json/activate/{quote(target_id, safe='')}")
        except Exception:
            pass

        sess.active_target_id = target_id
        sess.cdp_ws = await websockets.connect(ws_url, max_size=8 * 1024 * 1024)
        sess.cdp_task = asyncio.create_task(self._cdp_reader_loop(sess))

        await sess.cdp_call("Page.enable")
        if sess.stream_mode != "vnc":
            await sess.cdp_call(
                "Emulation.setDeviceMetricsOverride",
                {"width": sess.width, "height": sess.height, "deviceScaleFactor": 1, "mobile": False},
            )
        try:
            await sess.cdp_call(
                "Emulation.setDefaultBackgroundColorOverride",
                {"color": {"r": 255, "g": 255, "b": 255, "a": 1}},
            )
        except Exception:
            pass
        active = sess.active_stream
        await sess.cdp_call(
            "Page.startScreencast",
            {
                "format": "jpeg",
                "quality": active.effective_jpeg_quality(),
                "maxWidth": sess.width,
                "maxHeight": sess.height,
                "everyNthFrame": active.cdp_every_nth_frame(),
            },
        )
        asyncio.create_task(self._capture_initial_frame(sess))

    async def _apply_cdp_stream_settings(self, sess: BrowserSession) -> None:
        if not sess.cdp_ws:
            return
        active = sess.active_stream
        try:
            await sess.cdp_call("Page.stopScreencast", timeout=3.0)
        except Exception:
            pass
        try:
            await sess.cdp_call(
                "Page.startScreencast",
                {
                    "format": "jpeg",
                    "quality": active.effective_jpeg_quality(),
                    "maxWidth": sess.width,
                    "maxHeight": sess.height,
                    "everyNthFrame": active.cdp_every_nth_frame(),
                },
                timeout=5.0,
            )
            await self._capture_initial_frame(sess)
        except Exception:
            pass

    async def _capture_initial_frame(self, sess: BrowserSession, record_milestone: bool = False) -> None:
        q = sess.active_stream.effective_jpeg_quality()
        for attempt in range(3):
            try:
                res = await sess.cdp_call("Page.captureScreenshot", {"format": "jpeg", "quality": q}, timeout=6.0)
                data_b64 = res.get("data") or ""
                if data_b64:
                    sess.seq += 1
                    jpeg = base64.b64decode(data_b64)
                    if record_milestone:
                        sess.record_milestone(jpeg)
                    frame = pack_screencast_frame(sess.seq, int(time.time() * 1000), sess.width, sess.height, jpeg)
                    await sess.broadcast_frame(frame)
                    return
            except Exception:
                pass
            await asyncio.sleep(0.35 * (attempt + 1))

    async def set_stream_settings(
        self,
        session_id: str,
        *,
        quality: Any = None,
        compression: Any = None,
        fps: Any = None,
        reset_default: bool = False,
    ) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        if reset_default:
            sess.human_stream = self.human_stream_defaults.clone()
            sess.human_stream_defaults = self.human_stream_defaults.clone()
            sess.human_stream_custom = False
        else:
            patch: dict[str, Any] = {}
            if quality is not None:
                patch["quality"] = quality
            if compression is not None:
                patch["compression"] = compression
            if fps is not None:
                patch["fps"] = fps
            sess.human_stream = sess.human_stream.merged_with(patch)
            sess.human_stream_custom = sess.human_stream.to_dict() != self.human_stream_defaults.to_dict()
        sess.quality_mode = "hd" if sess.active_stream.quality >= 7 else "standard"
        if hasattr(sess, "_x11_frame_ts"):
            sess._x11_frame_ts = 0.0
        await self._apply_cdp_stream_settings(sess)
        await sess.broadcast_status()
        return {
            "ok": True,
            "qualityMode": sess.quality_mode,
            "streamSettings": sess.active_stream.to_dict(),
            "humanStreamSettings": sess.human_stream.to_dict(),
            "humanStreamIsDefault": not sess.human_stream_custom,
            "streamDefaults": self.get_stream_defaults(),
        }

    async def set_quality(self, session_id: str, quality: str) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        raw = str(quality or "").strip().lower()
        if raw in ("hd", "high"):
            mode = "hd"
            preset = {"quality": 8, "compression": 2, "fps": 15}
        elif raw in ("low", "smooth"):
            mode = "low"
            preset = {"quality": 3, "compression": 7, "fps": 8}
        else:
            mode = "standard"
            preset = {"quality": 6, "compression": 4, "fps": 10}
        sess.quality_mode = mode
        if sess.owner == "human":
            return await self.set_stream_settings(session_id, **preset)
        sess.agent_stream = sess.agent_stream.merged_with(preset)
        await self._apply_cdp_stream_settings(sess)
        await sess.broadcast_status()
        return {
            "ok": True,
            "qualityMode": mode,
            "streamSettings": sess.active_stream.to_dict(),
            "humanStreamSettings": sess.human_stream.to_dict(),
            "humanStreamIsDefault": not sess.human_stream_custom,
            "streamDefaults": self.get_stream_defaults(),
        }

    async def sync_tabs(self, session_id: str, *, auto_switch_new: bool = True) -> list[dict[str, Any]]:
        sess = self._sessions.get(session_id)
        if not sess:
            return []
        targets = await self._fetch_page_targets(sess)
        if not targets:
            return sess.tabs

        target_map = {str(t["id"]): t for t in targets}
        current_ids = set(target_map.keys())
        new_ids = [str(t["id"]) for t in targets if str(t["id"]) not in sess._known_target_ids]
        sess._known_target_ids = current_ids
        sess._tab_order = [tid for tid in sess._tab_order if tid in target_map]
        for tid in new_ids:
            if tid not in sess._tab_order:
                sess._tab_order.append(tid)
        for t in targets:
            tid = str(t["id"])
            if tid not in sess._tab_order:
                sess._tab_order.append(tid)

        # Auto-focus newly opened tabs/popups (target="_blank", window.open)
        if auto_switch_new and new_ids:
            newest_id = new_ids[-1]
            newest = target_map[newest_id]
            await self._switch_cdp_target(sess, newest_id, str(newest["webSocketDebuggerUrl"]))
        elif sess.active_target_id not in target_map:
            fallback = targets[-1]
            await self._switch_cdp_target(sess, str(fallback["id"]), str(fallback["webSocketDebuggerUrl"]))

        tabs: list[dict[str, Any]] = []
        for tid in sess._tab_order:
            t = target_map[tid]
            t_url = str(t.get("url") or "about:blank")
            t_title = str(t.get("title") or "").strip() or t_url
            is_active = tid == sess.active_target_id
            if is_active:
                sess.current_url = t_url
                sess.title = t_title
            tabs.append(
                {
                    "targetId": tid,
                    "title": t_title,
                    "url": t_url,
                    "active": is_active,
                }
            )
        changed = tabs != sess.tabs
        sess.tabs = tabs
        if changed:
            await sess.broadcast_status()
        return tabs

    async def list_tabs(self, session_id: str) -> list[dict[str, Any]]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        return await self.sync_tabs(session_id, auto_switch_new=True)

    async def activate_tab(self, session_id: str, target_id: str) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        targets = await self._fetch_page_targets(sess)
        match = next((t for t in targets if str(t["id"]) == target_id), None)
        if not match:
            raise KeyError("TAB_NOT_FOUND")
        sess.last_active = time.time()
        await self._switch_cdp_target(sess, target_id, str(match["webSocketDebuggerUrl"]))
        tabs = await self.sync_tabs(session_id, auto_switch_new=False)
        return {"ok": True, "activeTargetId": target_id, "url": sess.current_url, "tabs": tabs}

    async def create_tab(self, session_id: str, url: str = "about:blank") -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        clean_url = (url or "about:blank").strip()
        if clean_url and clean_url != "about:blank":
            ok, reason = validate_user_mcp_url(clean_url)
            if not ok:
                raise ValueError(reason)
        else:
            clean_url = "about:blank"
        sess.last_active = time.time()
        async with httpx.AsyncClient(timeout=5.0) as client:
            r = await client.put(
                f"http://127.0.0.1:{sess.debug_port}/json/new?{quote(clean_url, safe=':/?&=%#')}"
            )
            r.raise_for_status()
            created = r.json()
        tid = str(created.get("id") or "")
        ws_url = str(created.get("webSocketDebuggerUrl") or "")
        if tid and ws_url:
            sess._known_target_ids.add(tid)
            await self._switch_cdp_target(sess, tid, ws_url)
        tabs = await self.sync_tabs(session_id, auto_switch_new=False)
        return {"ok": True, "activeTargetId": sess.active_target_id, "url": sess.current_url, "tabs": tabs}

    async def close_tab(self, session_id: str, target_id: str) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        sess.last_active = time.time()
        targets = await self._fetch_page_targets(sess)
        if len(targets) <= 1 and any(str(t["id"]) == target_id for t in targets):
            # Keep the Chrome window alive by opening a blank tab before closing the last tab.
            await self.create_tab(session_id, "about:blank")
        async with httpx.AsyncClient(timeout=3.0) as client:
            await client.get(f"http://127.0.0.1:{sess.debug_port}/json/close/{quote(target_id, safe='')}")
        await asyncio.sleep(0.1)
        tabs = await self.sync_tabs(session_id, auto_switch_new=False)
        return {"ok": True, "activeTargetId": sess.active_target_id, "url": sess.current_url, "tabs": tabs}

    async def history_nav(self, session_id: str, action: str) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        sess.last_active = time.time()
        act = (action or "").strip().lower()
        if act == "reload":
            await sess.cdp_call("Page.reload", {"ignoreCache": False}, timeout=10.0)
        elif act in ("back", "forward"):
            hist = await sess.cdp_call("Page.getNavigationHistory", {}, timeout=5.0)
            idx = int(hist.get("currentIndex", 0))
            entries = hist.get("entries") or []
            target_idx = idx - 1 if act == "back" else idx + 1
            if 0 <= target_idx < len(entries):
                entry_id = entries[target_idx].get("id")
                if entry_id is not None:
                    await sess.cdp_call("Page.navigateToHistoryEntry", {"entryId": entry_id}, timeout=10.0)
        else:
            raise ValueError(f"Unsupported nav action: {action}")
        await asyncio.sleep(0.15)
        tabs = await self.sync_tabs(session_id, auto_switch_new=False)
        asyncio.create_task(self._capture_initial_frame(sess))
        return {"ok": True, "action": act, "url": sess.current_url, "tabs": tabs}

    async def _watch_human_idle(self, session_id: str, timeout_sec: float = 300.0) -> None:
        try:
            while True:
                await asyncio.sleep(15.0)
                sess = self._sessions.get(session_id)
                if not sess or sess.owner != "human":
                    return
                now = time.time()
                idle_ref = max(sess.last_human_input_at, sess.human_control_since)
                if (now - idle_ref) >= timeout_sec:
                    # 20-min takeover idle timeout: release browser resources safely instead of unapproved agent resume
                    await self.close_session(session_id)
                    return
        except asyncio.CancelledError:
            return
        except Exception:
            return

    def set_control(self, session_id: str, owner: str, *, paused_while_hidden: bool | None = None) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        norm = "human" if str(owner).lower() == "human" else "agent"
        now = time.time()
        prev_owner = sess.owner
        # Cancel any in-flight agent browser op to prevent race on takeover
        if norm == "human" and sess._agent_in_flight and not sess._agent_in_flight.done():
            sess._agent_in_flight.cancel()
        sess.owner = norm
        sess.capture_paused = norm == "human"
        if paused_while_hidden is not None:
            sess.paused_while_hidden = bool(paused_while_hidden)
        elif norm == "agent":
            sess.paused_while_hidden = False
        sess.last_active = now
        if sess._handback_task and not sess._handback_task.done():
            sess._handback_task.cancel()
            sess._handback_task = None
        if norm == "human":
            sess.human_control_since = now
            sess.last_human_input_at = now
            # 20-minute (1200s) idle timeout to prevent leaked Chrome sandboxes
            sess._handback_task = asyncio.create_task(self._watch_human_idle(session_id, 1200.0))
        elif prev_owner == "human":
            asyncio.create_task(self._sync_handback_context(session_id))
        if prev_owner != norm:
            if hasattr(sess, "_x11_frame_ts"):
                sess._x11_frame_ts = 0.0
            asyncio.create_task(self._apply_cdp_stream_settings(sess))
        asyncio.create_task(sess.broadcast_status())
        return {
            "ok": True,
            "owner": sess.owner,
            "capturePaused": sess.capture_paused,
            "pausedWhileHidden": sess.paused_while_hidden,
            "streamSettings": sess.active_stream.to_dict(),
            "humanStreamSettings": sess.human_stream.to_dict(),
            "humanStreamIsDefault": not sess.human_stream_custom,
            "streamDefaults": self.get_stream_defaults(),
        }

    async def _sync_handback_context(self, session_id: str) -> None:
        sess = self._sessions.get(session_id)
        if not sess:
            return
        try:
            await self.sync_tabs(session_id, auto_switch_new=True)
            res = await sess.cdp_call(
                "Runtime.evaluate",
                {"expression": "JSON.stringify({title: document.title, url: location.href})", "returnByValue": True},
                timeout=4.0,
            )
            raw = (res.get("result") or {}).get("value") or "{}"
            parsed = json.loads(raw) if isinstance(raw, str) else {}
            if parsed.get("url"):
                sess.current_url = str(parsed["url"])
            if parsed.get("title"):
                sess.title = str(parsed["title"])
            sess.human_handback_note = (
                f"[系统提示：用户刚刚手动接管并操作了浏览器，现已交还控制权。"
                f"请基于最新页面继续执行：标题=「{sess.title}」，URL={sess.current_url}]"
            )
            await self._capture_initial_frame(sess, record_milestone=True)
            await sess.broadcast_status()
        except Exception:
            pass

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
                    if frame_sid is not None and sess.cdp_ws:
                        sess._rpc_id += 1
                        ack_id = sess._rpc_id
                        asyncio.create_task(
                            sess.cdp_ws.send(
                                json.dumps(
                                    {
                                        "id": ack_id,
                                        "method": "Page.screencastFrameAck",
                                        "params": {"sessionId": frame_sid},
                                    }
                                )
                            )
                        )
                    if data_b64:
                        now_ts = time.monotonic()
                        min_interval = 1.0 / max(1, int(sess.active_stream.fps))
                        if (now_ts - sess._last_cdp_frame_ts) >= (min_interval * 0.85):
                            sess._last_cdp_frame_ts = now_ts
                            sess.seq += 1
                            jpeg = base64.b64decode(data_b64)
                            w = int(meta.get("deviceWidth") or sess.width)
                            h = int(meta.get("deviceHeight") or sess.height)
                            frame = pack_screencast_frame(sess.seq, int(time.time() * 1000), w, h, jpeg)
                            await sess.broadcast_frame(frame)
                elif method == "Page.frameNavigated":
                    frame_info = params.get("frame") or {}
                    if not frame_info.get("parentId") and frame_info.get("url"):
                        nav_url = str(frame_info["url"])
                        if nav_url != "about:blank" and not nav_url.startswith("data:"):
                            ok_nav, _ = validate_user_mcp_url(nav_url)
                            if not ok_nav:
                                asyncio.create_task(sess.cdp_call("Page.navigate", {"url": "about:blank"}, timeout=5.0))
                                sess.current_url = "about:blank"
                                continue
                        sess.current_url = nav_url
        except Exception:
            pass
        finally:
            sess.cdp_ws = None

    async def navigate(self, session_id: str, url: str, *, from_human: bool = False) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        if not from_human and (sess.owner == "human" or sess.capture_paused):
            raise PermissionError("HUMAN_CONTROL_ACTIVE")
        ok, reason = validate_user_mcp_url(url)
        if not ok:
            raise ValueError(reason)
        sess.last_active = time.time()
        coro = sess.cdp_call("Page.navigate", {"url": url}, timeout=15.0)
        if not from_human:
            task = asyncio.create_task(coro)
            sess._agent_in_flight = task
            try:
                res = await task
            finally:
                if sess._agent_in_flight is task:
                    sess._agent_in_flight = None
        else:
            res = await coro
        sess.current_url = url
        asyncio.create_task(self._post_nav_snapshot(session_id))
        note = ""
        if not from_human and sess.human_handback_note:
            note = sess.human_handback_note
            sess.human_handback_note = ""
        return {"ok": True, "url": url, "frameId": res.get("frameId"), **({"humanHandbackNote": note} if note else {})}

    async def _post_nav_snapshot(self, session_id: str) -> None:
        await asyncio.sleep(0.9)
        sess = self._sessions.get(session_id)
        if not sess:
            return
        try:
            await self.sync_tabs(session_id, auto_switch_new=False)
            await sess.broadcast_status()
        except Exception:
            pass
        await self._capture_initial_frame(sess, record_milestone=True)

    async def _post_input_refresh(self, session_id: str, delay_sec: float = 0.45) -> None:
        await asyncio.sleep(delay_sec)
        sess = self._sessions.get(session_id)
        if not sess:
            return
        try:
            await self.sync_tabs(session_id, auto_switch_new=True)
            await self._capture_initial_frame(sess)
        except Exception:
            pass

    async def handle_viewer_input(self, session_id: str, msg: dict[str, Any]) -> None:
        sess = self._sessions.get(session_id)
        if not sess:
            return
        sess.last_active = time.time()
        if sess.owner == "human":
            sess.last_human_input_at = sess.last_active
        kind = msg.get("type")
        if kind == "mouse":
            ev = msg.get("event", "mousePressed")
            await sess.cdp_call(
                "Input.dispatchMouseEvent",
                {
                    "type": ev,
                    "x": float(msg.get("x", 0)),
                    "y": float(msg.get("y", 0)),
                    "button": msg.get("button", "left"),
                    "clickCount": int(msg.get("clickCount", 1)),
                },
            )
            if ev == "mouseReleased":
                asyncio.create_task(self._post_input_refresh(session_id, 0.45))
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
            asyncio.create_task(self._post_input_refresh(session_id, 0.25))
        elif kind == "text" and msg.get("text"):
            await sess.cdp_call("Input.insertText", {"text": str(msg["text"])})
        elif kind == "key":
            await sess.cdp_call(
                "Input.dispatchKeyEvent",
                {
                    "type": msg.get("event", "keyDown"),
                    "key": str(msg.get("key") or ""),
                    "code": str(msg.get("code") or ""),
                    "text": str(msg.get("text") or ""),
                },
            )
        elif kind == "navigate" and msg.get("url"):
            await self.navigate(session_id, str(msg["url"]), from_human=True)
        elif kind == "nav" and msg.get("action"):
            await self.history_nav(session_id, str(msg["action"]))

    async def extract_page_text(self, session_id: str, max_chars: int = 8000) -> dict[str, Any]:
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        if sess.owner == "human" or sess.capture_paused:
            raise PermissionError("HUMAN_CONTROL_ACTIVE")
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
        if sess.human_handback_note:
            parsed["humanHandbackNote"] = sess.human_handback_note
            sess.human_handback_note = ""
        return parsed

    def get_for_owner_conversation(self, owner_key: str, conversation_id: str) -> BrowserSession | None:
        for s in self._sessions.values():
            if s.owner_key == owner_key and s.conversation_id == conversation_id:
                return s
        return None

    @staticmethod
    def _render_flow_template(val: Any, vars_map: dict[str, Any]) -> Any:
        if isinstance(val, str):
            out = val
            for k, v in vars_map.items():
                out = out.replace("{{" + str(k) + "}}", str(v))
            return out
        return val

    async def run_flow(
        self,
        session_id: str,
        *,
        steps: list[dict[str, Any]],
        rounds: list[dict[str, Any]] | None = None,
        max_rounds: int = 20,
        timeout_sec: float = 90.0,
    ) -> dict[str, Any]:
        """Execute structured CDP browser flow steps for 1 round (interactive) or N rounds (batch)."""
        sess = self._sessions.get(session_id)
        if not sess:
            raise KeyError("SESSION_NOT_FOUND")
        if sess.owner == "human" or sess.capture_paused:
            raise PermissionError("HUMAN_CONTROL_ACTIVE")
        if not isinstance(steps, list) or not steps:
            raise ValueError("steps must be a non-empty list")
        if len(steps) > 40:
            raise ValueError("steps exceeds max limit of 40 per round")

        t_limit = max(5.0, min(float(timeout_sec or 90.0), 300.0))
        r_cap = max(1, min(int(max_rounds or 20), 50))
        round_items: list[dict[str, Any]] = (
            [r if isinstance(r, dict) else {"input": r} for r in rounds[:r_cap]]
            if isinstance(rounds, list) and len(rounds) > 0
            else [{}]
        )

        deadline = time.monotonic() + t_limit
        started_all = time.monotonic()
        results: list[dict[str, Any]] = []
        timed_out = False

        for r_idx, r_vars in enumerate(round_items):
            if time.monotonic() >= deadline:
                timed_out = True
                break
            if sess.owner == "human" or sess.capture_paused:
                raise PermissionError("HUMAN_CONTROL_ACTIVE")
            sess.last_active = time.time()
            r_t0 = time.monotonic()
            r_out: dict[str, Any] = {"round": r_idx + 1, "ok": True, "extracted": {}}
            if r_vars:
                r_out["vars"] = r_vars

            try:
                for s_idx, raw_step in enumerate(steps):
                    if time.monotonic() >= deadline:
                        timed_out = True
                        r_out["ok"] = False
                        r_out["error"] = "FLOW_TIMEOUT"
                        break
                    if not isinstance(raw_step, dict):
                        continue
                    action = str(raw_step.get("action") or "").strip().lower()
                    sess.last_active = time.time()

                    if action == "navigate":
                        url = str(self._render_flow_template(raw_step.get("url") or "", r_vars))
                        await self.navigate(session_id, url)
                    elif action in ("fill", "type", "input"):
                        selector = str(self._render_flow_template(raw_step.get("selector") or "", r_vars))
                        value = str(self._render_flow_template(raw_step.get("value") or raw_step.get("text") or "", r_vars))
                        clear_first = raw_step.get("clear", True) is not False
                        js = (
                            "(function(sel, val, clr){"
                            "const el = document.querySelector(sel);"
                            "if(!el) return {ok:false, error:'SELECTOR_NOT_FOUND:' + sel};"
                            "el.focus();"
                            "if('value' in el){"
                            "  const proto = Object.getPrototypeOf(el);"
                            "  const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value') || Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');"
                            "  const nextVal = clr ? val : (String(el.value || '') + val);"
                            "  if(desc && desc.set) desc.set.call(el, nextVal); else el.value = nextVal;"
                            "} else if(el.isContentEditable) {"
                            "  el.innerText = clr ? val : (String(el.innerText || '') + val);"
                            "}"
                            "el.dispatchEvent(new Event('input', {bubbles:true}));"
                            "el.dispatchEvent(new Event('change', {bubbles:true}));"
                            "return {ok:true};"
                            "})(" + json.dumps(selector) + "," + json.dumps(value) + "," + ("true" if clear_first else "false") + ")"
                        )
                        ev = await sess.cdp_call("Runtime.evaluate", {"expression": js, "returnByValue": True})
                        val_res = (ev.get("result") or {}).get("value") or {}
                        if not isinstance(val_res, dict) or not val_res.get("ok"):
                            raise RuntimeError(str((val_res or {}).get("error") or f"fill failed at step {s_idx + 1}"))
                    elif action == "click":
                        selector = str(self._render_flow_template(raw_step.get("selector") or "", r_vars))
                        text_match = str(self._render_flow_template(raw_step.get("text") or "", r_vars))
                        js = (
                            "(function(sel, txt){"
                            "let el = sel ? document.querySelector(sel) : null;"
                            "if(!el && txt){"
                            "  const all = Array.from(document.querySelectorAll('button,a,[role=button],input[type=submit]'));"
                            "  el = all.find(n => (n.innerText || n.value || '').includes(txt)) || null;"
                            "}"
                            "if(!el) return {ok:false, error:'CLICK_TARGET_NOT_FOUND'};"
                            "el.scrollIntoView({block:'center', inline:'center'});"
                            "el.click();"
                            "return {ok:true};"
                            "})(" + json.dumps(selector) + "," + json.dumps(text_match) + ")"
                        )
                        ev = await sess.cdp_call("Runtime.evaluate", {"expression": js, "returnByValue": True})
                        val_res = (ev.get("result") or {}).get("value") or {}
                        if not isinstance(val_res, dict) or not val_res.get("ok"):
                            raise RuntimeError(str((val_res or {}).get("error") or f"click failed at step {s_idx + 1}"))
                    elif action == "press":
                        key = str(self._render_flow_template(raw_step.get("key") or "Enter", r_vars))
                        await sess.cdp_call("Input.dispatchKeyEvent", {"type": "keyDown", "key": key})
                        await sess.cdp_call("Input.dispatchKeyEvent", {"type": "keyUp", "key": key})
                    elif action == "wait":
                        selector = str(self._render_flow_template(raw_step.get("selector") or "", r_vars))
                        wait_ms = max(50, min(int(raw_step.get("ms") or raw_step.get("timeoutMs") or 1000), 15000))
                        if selector:
                            w_end = min(deadline, time.monotonic() + (wait_ms / 1000.0))
                            found = False
                            while time.monotonic() < w_end:
                                ev = await sess.cdp_call(
                                    "Runtime.evaluate",
                                    {"expression": f"Boolean(document.querySelector({json.dumps(selector)}))", "returnByValue": True},
                                )
                                if (ev.get("result") or {}).get("value") is True:
                                    found = True
                                    break
                                await asyncio.sleep(0.25)
                            if not found:
                                raise RuntimeError(f"WAIT_SELECTOR_TIMEOUT:{selector}")
                        else:
                            sleep_sec = min(wait_ms / 1000.0, max(0.05, deadline - time.monotonic()))
                            await asyncio.sleep(sleep_sec)
                    elif action == "extract":
                        selector = str(self._render_flow_template(raw_step.get("selector") or "body", r_vars))
                        save_as = str(raw_step.get("saveAs") or f"step_{s_idx + 1}")
                        max_chars = max(200, min(int(raw_step.get("maxChars") or 4000), 20000))
                        wait_ms = max(200, min(int(raw_step.get("waitMs") or raw_step.get("timeoutMs") or 4000), 15000))
                        w_end = min(deadline, time.monotonic() + (wait_ms / 1000.0))
                        js = (
                            "JSON.stringify((function(sel, lim){"
                            "const el = document.querySelector(sel);"
                            "const bodyTxt = document.body ? String(document.body.innerText || document.body.textContent || '').trim() : '';"
                            "if(!el) return {ok:false, found:false, readyState: document.readyState, text:'', bodyPreview: bodyTxt.slice(0, 400), url: location.href, title: document.title};"
                            "const t = ('value' in el && el.value) ? String(el.value) : String(el.innerText || el.textContent || '').trim();"
                            "return {ok:true, found:true, readyState: document.readyState, text: t.slice(0, lim), url: location.href, title: document.title};"
                            "})(" + json.dumps(selector) + "," + str(max_chars) + "))"
                        )
                        val_res: dict[str, Any] = {}
                        while True:
                            ev = await sess.cdp_call("Runtime.evaluate", {"expression": js, "returnByValue": True})
                            raw_val = (ev.get("result") or {}).get("value")
                            try:
                                val_res = json.loads(raw_val) if isinstance(raw_val, str) else (raw_val if isinstance(raw_val, dict) else {})
                            except Exception:
                                val_res = {}
                            if val_res.get("found") and (val_res.get("text") or val_res.get("readyState") == "complete"):
                                break
                            if time.monotonic() >= w_end:
                                break
                            await asyncio.sleep(0.25)
                        r_out["extracted"][save_as] = str(val_res.get("text") or "")
                        if not val_res.get("found"):
                            r_out.setdefault("warnings", []).append(
                                {
                                    "step": s_idx + 1,
                                    "selector": selector,
                                    "found": False,
                                    "readyState": val_res.get("readyState", ""),
                                    "bodyPreview": val_res.get("bodyPreview", ""),
                                }
                            )
                        if val_res.get("url"):
                            sess.current_url = str(val_res["url"])
                        if val_res.get("title"):
                            sess.title = str(val_res["title"])
                    else:
                        raise ValueError(f"Unsupported flow action: {action}")
            except Exception as exc:
                r_out["ok"] = False
                r_out["error"] = str(exc)

            r_out["elapsedMs"] = int((time.monotonic() - r_t0) * 1000)
            results.append(r_out)
            if timed_out:
                break

        return {
            "ok": (not timed_out) and all(r.get("ok") for r in results),
            "sessionId": session_id,
            "completedRounds": len(results),
            "requestedRounds": len(round_items),
            "timedOut": timed_out,
            "elapsedMs": int((time.monotonic() - started_all) * 1000),
            "url": sess.current_url,
            "title": sess.title,
            "results": results,
        }

    async def close_session(self, session_id: str) -> bool:
        async with self._lock:
            return await self._close_locked(session_id)

    async def _close_locked(self, session_id: str) -> bool:
        sess = self._sessions.pop(session_id, None)
        if not sess:
            return False
        if sess._handback_task:
            sess._handback_task.cancel()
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
        if sess.container_name and self.docker_bin:
            await self._run_docker("rm", "-f", sess.container_name, timeout=8.0)
        for p in (sess.proc, sess.wm_proc, sess.vnc_proc):
            if p and p.returncode is None:
                try:
                    p.terminate()
                    await asyncio.wait_for(p.wait(), timeout=3.0)
                except Exception:
                    try:
                        p.kill()
                    except Exception:
                        pass
        shutil.rmtree(sess.profile_dir, ignore_errors=True)
        return True


    async def capture_x11_frame(self, session_id: str) -> bytes | None:
        sess = self._sessions.get(session_id)
        if not sess or not sess.display_num:
            return None
        now = time.time()
        cached_ts = getattr(sess, "_x11_frame_ts", 0.0)
        cached_bytes = getattr(sess, "_x11_frame_bytes", None)
        active_stream = sess.active_stream
        cache_ttl = max(0.03, 0.85 / max(1, int(active_stream.fps)))
        if cached_bytes and (now - cached_ts) < cache_ttl:
            return cached_bytes
        scrot_bin = shutil.which("scrot")
        if not scrot_bin:
            return None
        out_file = os.path.join(sess.profile_dir, "_x11_frame.jpg")
        iso_env = dict(os.environ)
        iso_env["DISPLAY"] = f":{sess.display_num}"
        iso_env.pop("WAYLAND_DISPLAY", None)
        jpeg_q = str(active_stream.effective_jpeg_quality())
        try:
            proc = await asyncio.create_subprocess_exec(
                scrot_bin, "-o", "-z", "-q", jpeg_q, out_file,
                env=iso_env,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(proc.wait(), timeout=3.0)
            if proc.returncode == 0 and os.path.exists(out_file):
                with open(out_file, "rb") as f:
                    data = f.read()
                sess._x11_frame_bytes = data
                sess._x11_frame_ts = time.time()
                sess.last_active = sess._x11_frame_ts
                return data
        except Exception:
            pass
        return cached_bytes

    async def send_x11_input(self, session_id: str, action: dict[str, Any]) -> bool:
        sess = self._sessions.get(session_id)
        if not sess or not sess.display_num:
            return False
        if sess.owner != "human":
            raise PermissionError("Browser is not in human takeover mode")
        xdotool_bin = shutil.which("xdotool")
        if not xdotool_bin:
            return False
        iso_env = dict(os.environ)
        iso_env["DISPLAY"] = f":{sess.display_num}"
        iso_env.pop("WAYLAND_DISPLAY", None)
        kind = str(action.get("type") or "").strip().lower()
        cmd: list[str] = []
        if kind in ("click", "dblclick"):
            x = max(0, min(sess.width - 1, int(round(float(action.get("x") or 0)))))
            y = max(0, min(sess.height - 1, int(round(float(action.get("y") or 0)))))
            btn = int(action.get("button") or 1)
            if btn not in (1, 2, 3):
                btn = 1
            if kind == "dblclick":
                cmd = [xdotool_bin, "mousemove", "--sync", str(x), str(y), "click", "--repeat", "2", str(btn)]
            else:
                cmd = [xdotool_bin, "mousemove", "--sync", str(x), str(y), "click", str(btn)]
        elif kind == "wheel":
            x = max(0, min(sess.width - 1, int(round(float(action.get("x") or sess.width // 2)))))
            y = max(0, min(sess.height - 1, int(round(float(action.get("y") or sess.height // 2)))))
            dy = float(action.get("deltaY") or 0)
            btn = "5" if dy >= 0 else "4"
            cmd = [xdotool_bin, "mousemove", "--sync", str(x), str(y), "click", "--repeat", "3", btn]
        elif kind == "text":
            txt = str(action.get("text") or "")
            if txt:
                cmd = [xdotool_bin, "type", "--delay", "12", "--", txt]
        elif kind == "key":
            raw_key = str(action.get("key") or "")
            ctrl = bool(action.get("ctrlKey") or action.get("metaKey"))
            shift = bool(action.get("shiftKey"))
            alt = bool(action.get("altKey"))
            key_map = {
                "Enter": "Return",
                "Backspace": "BackSpace",
                "Tab": "Tab",
                "Escape": "Escape",
                "Delete": "Delete",
                "ArrowUp": "Up",
                "ArrowDown": "Down",
                "ArrowLeft": "Left",
                "ArrowRight": "Right",
                "Home": "Home",
                "End": "End",
                "PageUp": "Page_Up",
                "PageDown": "Page_Down",
                " ": "space",
            }
            if raw_key in key_map or ctrl or alt:
                k = key_map.get(raw_key, raw_key.lower() if len(raw_key) == 1 else raw_key)
                mods = []
                if ctrl:
                    mods.append("ctrl")
                if alt:
                    mods.append("alt")
                if shift and len(raw_key) > 1:
                    mods.append("shift")
                combo = "+".join(mods + [k]) if mods else k
                cmd = [xdotool_bin, "key", "--clearmodifiers", combo]
            elif len(raw_key) == 1:
                cmd = [xdotool_bin, "type", "--delay", "12", "--", raw_key]
        if not cmd:
            return False
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                env=iso_env,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(proc.wait(), timeout=3.0)
            sess._x11_frame_ts = 0.0  # invalidate cache so next poll grabs fresh frame immediately
            sess.last_active = time.time()
            return proc.returncode == 0
        except Exception:
            return False

    async def close_all(self) -> None:
        for sid in list(self._sessions.keys()):
            await self.close_session(sid)
