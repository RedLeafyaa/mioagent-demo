"""L2: Two-Tier MCP Projector (L2 System MCP + L3 Business/User MCP).

Security & Isolation Guarantees:
  1. Scope separation:
     - `system`   (L2): trusted local stdio MCP (e.g. mcp-browser, mcp-docs) -> prefix `sys__`
     - `business` (L3): app/tenant MCP (e.g. restaurant POS, demo HTTP MCP)  -> prefix `biz__`
     - `user`     (L3): end-user personal MCP                                -> prefix `usr__`
  2. User MCPs are STRICTLY restricted to remote `http` / `sse` (NEVER `stdio`).
  3. SSRF guard blocks loopback, link-local, and RFC1918 private IPs for user MCPs.
  4. Ephemeral runtime projection: L2 never persists user MCPs or secrets; renders
     a mode-0600 temporary `--patch` YAML per task and deletes it in `finally`.
"""

from __future__ import annotations

import ipaddress
import os
import re
import socket
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

import yaml

from packages.l1_dsh_engine.engine import DshEngine

McpScope = Literal["system", "business", "user"]
McpTransport = Literal["stdio", "http", "sse"]

SAFE_MCP_ID_RE = re.compile(r"[^A-Za-z0-9_-]")


@dataclass
class McpServerSpec:
    id: str
    name: str
    scope: McpScope
    transport: McpTransport
    # For stdio (system/business only):
    command: str = ""
    args: list[str] = field(default_factory=list)
    # For http/sse:
    url: str = ""
    headers: dict[str, str] = field(default_factory=dict)
    timeout_sec: float = 20.0
    enabled: bool = True


def validate_user_mcp_url(url: str) -> tuple[bool, str]:
    """Validate remote URL & block SSRF targets (localhost / private IPs)."""
    raw = (url or "").strip()
    if not raw:
        return False, "URL 不能為空"
    parsed = urlparse(raw)
    if parsed.scheme not in ("https", "http"):
        return False, "使用者專屬 MCP 僅支援 https:// 或 http:// 遠端位址"
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False, "無效的主機名稱"
    if host in ("localhost", "localhost.localdomain") or host.endswith(".local"):
        return False, "安全策略禁止存取本機位址（SSRF 防護）"
    try:
        literal_ip = ipaddress.ip_address(host)
    except ValueError:
        literal_ip = None

    if literal_ip is not None:
        if (
            literal_ip.is_private
            or literal_ip.is_loopback
            or literal_ip.is_link_local
            or literal_ip.is_reserved
            or literal_ip.is_multicast
            or literal_ip.is_unspecified
        ):
            return False, f"安全策略禁止存取內網或保留位址 ({literal_ip})"
        return True, ""

    fake_ip_net = ipaddress.ip_network("198.18.0.0/15")
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            # Allow RFC 2544 fake-IP pool (198.18.0.0/15) for public domains behind TUN/proxy DNS
            if ip.version == 4 and ip in fake_ip_net:
                continue
            if (
                ip.is_private
                or ip.is_loopback
                or ip.is_link_local
                or ip.is_reserved
                or ip.is_multicast
                or ip.is_unspecified
            ):
                return False, f"安全策略禁止存取內網或保留位址 ({ip})"
    except socket.gaierror:
        # DNS lookup failure at save/project time -> reject cleanly
        return False, f"無法解析主機名稱：{host}"
    except Exception as exc:
        return False, f"URL 驗證失敗：{exc}"
    return True, ""


def prefixed_mcp_name(spec: McpServerSpec) -> str:
    prefix = {"system": "sys__", "business": "biz__", "user": "usr__"}[spec.scope]
    clean = SAFE_MCP_ID_RE.sub("_", spec.id.strip())[:48] or "mcp"
    return f"{prefix}{clean}"


class McpProjector:
    """Merges L2 System MCPs with L3 Business/User MCPs into an ephemeral L1 patch."""

    def __init__(self, engine: DshEngine, *, curl_mcp_enabled: bool | None = None, empty_sandbox_dir: Path | None = None):
        self.engine = engine
        if curl_mcp_enabled is None:
            raw_flag = (os.environ.get("MIO_ENABLE_CURL_MCP") or "1").strip().lower()
            self._curl_mcp_enabled = raw_flag not in ("0", "false", "no", "off")
        else:
            self._curl_mcp_enabled = bool(curl_mcp_enabled)

        self.empty_sandbox_dir = Path(
            empty_sandbox_dir or os.environ.get("MIO_EMPTY_SANDBOX_DIR") or "/tmp/mio-empty-sandbox"
        ).resolve()
        self.empty_sandbox_dir.mkdir(parents=True, exist_ok=True)
        self._curl_mcp_script = Path(__file__).resolve().parent / "mcp_curl_server.py"
        self._py_browser_mcp_script = Path(__file__).resolve().parent / "mcp_browser_server.py"

        self._system_mcps: list[McpServerSpec] = []
        if self._curl_mcp_script.is_file():
            self._system_mcps.append(
                McpServerSpec(
                    id="curl",
                    name="System Public Web Fetch (Empty Sandbox)",
                    scope="system",
                    transport="stdio",
                    command=sys.executable,
                    args=[str(self._curl_mcp_script)],
                    enabled=self._curl_mcp_enabled,
                )
            )
        if self._py_browser_mcp_script.is_file():
            self._system_mcps.append(
                McpServerSpec(
                    id="browser",
                    name="System Browser Sandbox (Python Live CDP)",
                    scope="system",
                    transport="stdio",
                    command=sys.executable,
                    args=[str(self._py_browser_mcp_script)],
                )
            )
        elif self.engine.mcp_browser_server.is_file():
            self._system_mcps.append(
                McpServerSpec(
                    id="browser",
                    name="System Browser Sandbox",
                    scope="system",
                    transport="stdio",
                    command=self.engine.node_bin,
                    args=[str(self.engine.mcp_browser_server)],
                )
            )
        if self.engine.mcp_docs_server.is_file():
            self._system_mcps.append(
                McpServerSpec(
                    id="docs",
                    name="System Workspace Docs",
                    scope="system",
                    transport="stdio",
                    command=self.engine.node_bin,
                    args=[str(self.engine.mcp_docs_server)],
                )
            )

    @property
    def curl_mcp_enabled(self) -> bool:
        return self._curl_mcp_enabled

    def set_curl_mcp_enabled(self, enabled: bool) -> bool:
        self._curl_mcp_enabled = bool(enabled)
        for m in self._system_mcps:
            if m.id == "curl":
                m.enabled = self._curl_mcp_enabled
        return self._curl_mcp_enabled

    def list_system_mcps(self) -> list[dict[str, Any]]:
        return [
            {
                "id": m.id,
                "name": m.name,
                "scope": m.scope,
                "transport": m.transport,
                "builtin": True,
                "enabled": m.enabled,
            }
            for m in self._system_mcps
        ]

    def project_ephemeral_patch(
        self,
        l3_mcps: list[McpServerSpec] | None = None,
        *,
        include_system: bool = True,
        include_browser: bool = True,
        runtime_env: dict[str, str] | None = None,
    ) -> tuple[Path | None, list[str]]:
        """Build a temporary 0600 Cordis `- insert:` MCP patch YAML for an L1 DSH run."""
        warnings: list[str] = []
        insert_entries: list[dict[str, Any]] = []

        combined: list[McpServerSpec] = []
        if include_system:
            combined.extend(
                m
                for m in self._system_mcps
                if m.enabled and (include_browser or m.id != "browser")
            )
        if l3_mcps:
            combined.extend(m for m in l3_mcps if m.enabled)

        for spec in combined:
            key = prefixed_mcp_name(spec)
            if spec.scope == "user":
                if spec.transport == "stdio":
                    warnings.append(f"Blocked forbidden stdio user MCP: {spec.id}")
                    continue
                ok, reason = validate_user_mcp_url(spec.url)
                if not ok:
                    warnings.append(f"Skipped user MCP {spec.id}: {reason}")
                    continue

            if spec.transport == "stdio":
                if not spec.command:
                    continue
                cfg: dict[str, Any] = {
                    "serverName": key,
                    "transport": "stdio",
                    "command": spec.command,
                    "args": list(spec.args),
                    "toolCallTimeoutMs": int(max(spec.timeout_sec, 30.0) * 1000),
                    "startupTimeoutMs": 15000,
                    "failOnStartupError": False,
                }
                if spec.id == "curl":
                    cfg["env"] = {"MIO_EMPTY_SANDBOX_DIR": str(self.empty_sandbox_dir)}
                elif spec.id == "browser" and runtime_env:
                    cfg["env"] = dict(runtime_env)
                insert_entries.append(
                    {
                        "id": key,
                        "name": "@deepseek-ai/dsh-mcp-client",
                        "config": cfg,
                    }
                )
            else:
                cfg = {
                    "serverName": key,
                    "transport": spec.transport,
                    "url": spec.url,
                    "toolCallTimeoutMs": int(spec.timeout_sec * 1000),
                    "startupTimeoutMs": 15000,
                    "failOnStartupError": False,
                }
                if spec.headers:
                    cfg["headers"] = dict(spec.headers)
                insert_entries.append(
                    {
                        "id": key,
                        "name": "@deepseek-ai/dsh-mcp-client",
                        "config": cfg,
                    }
                )

        if not insert_entries:
            return None, warnings

        patch_doc = [{"insert": insert_entries}]
        patch_path = self.engine.write_ephemeral_patch("mcp-proj", yaml.safe_dump(patch_doc, sort_keys=False))
        return patch_path, warnings
