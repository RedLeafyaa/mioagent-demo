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


def resolve_safe_mcp_target(url: str) -> tuple[bool, str, list[str]]:
    """Validate remote URL & block SSRF targets, returning validated resolved IPs for DNS Rebinding pinning."""
    raw = (url or "").strip()
    if not raw:
        return False, "URL 不能为空", []
    parsed = urlparse(raw)
    is_prod = (os.environ.get("MIO_ENV") or "").strip().lower() in ("prod", "production")
    allowed_schemes = ("https",) if is_prod else ("https", "http")
    if parsed.scheme not in allowed_schemes:
        return False, ("生产环境仅支持 https:// 远程地址" if is_prod else "仅支持 https:// 或 http:// 远程地址"), []
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        return False, "无效的主机名称", []
    if (
        host in ("localhost", "localhost.localdomain", "metadata.google.internal", "metadata.goog", "instance-data")
        or host.endswith(".local")
        or host.endswith(".localhost")
    ):
        return False, "安全策略禁止访问本机或元数据地址（SSRF 防护）", []

    cgnat_net = ipaddress.ip_network("100.64.0.0/10")
    v6_ula = ipaddress.ip_network("fc00::/7")
    v6_ll = ipaddress.ip_network("fe80::/10")

    def _is_blocked_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
        if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
            return _is_blocked_ip(ip_obj.ipv4_mapped)
        if (
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_reserved
            or ip_obj.is_multicast
            or ip_obj.is_unspecified
        ):
            return True
        if ip_obj.version == 4 and ip_obj in cgnat_net:
            return True
        if ip_obj.version == 6 and (ip_obj in v6_ula or ip_obj in v6_ll):
            return True
        return False

    try:
        literal_ip = ipaddress.ip_address(host)
    except ValueError:
        literal_ip = None

    if literal_ip is not None:
        if _is_blocked_ip(literal_ip):
            return False, f"安全策略禁止访问内网或保留地址 ({literal_ip})", []
        return True, "", [str(literal_ip)]

    fake_ip_net = ipaddress.ip_network("198.18.0.0/15")
    resolved_ips: list[str] = []
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if ip.version == 4 and ip in fake_ip_net:
                if str(ip) not in resolved_ips:
                    resolved_ips.append(str(ip))
                continue
            if _is_blocked_ip(ip):
                return False, f"安全策略禁止访问内网或保留地址 ({ip})", []
            if str(ip) not in resolved_ips:
                resolved_ips.append(str(ip))
    except socket.gaierror:
        return False, f"无法解析主机名称：{host}", []
    except Exception as exc:
        return False, f"URL 验证失败：{exc}", []
    if not resolved_ips:
        return False, f"无法解析主机名称：{host}", []
    return True, "", resolved_ips


def validate_user_mcp_url(url: str) -> tuple[bool, str]:
    """Validate remote URL & block SSRF targets (localhost / private / CGNAT / link-local IPs)."""
    ok, reason, _ips = resolve_safe_mcp_target(url)
    return ok, reason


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
        self._py_script_mcp_script = Path(__file__).resolve().parent / "mcp_script_server.py"
        self._curl_sandbox_url: str = ""
        self._curl_sandbox_secret: str = ""

        self._system_mcps: list[McpServerSpec] = []
        if self._curl_mcp_script.is_file():
            self._system_mcps.append(
                McpServerSpec(
                    id="curl",
                    name="网页实时读取",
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
                    name="云端实时浏览器",
                    scope="system",
                    transport="stdio",
                    command=sys.executable,
                    args=[str(self._py_browser_mcp_script)],
                )
            )
        if self._py_script_mcp_script.is_file():
            self._system_mcps.append(
                McpServerSpec(
                    id="script",
                    name="脚本 / Linux 沙盒（仅限 Agent 执行）",
                    scope="system",
                    transport="stdio",
                    command=sys.executable,
                    args=[str(self._py_script_mcp_script)],
                )
            )
        self._py_workspace_mcp_script = Path(__file__).resolve().parent / "mcp_workspace_server.py"
        if self._py_workspace_mcp_script.is_file():
            self._system_mcps.append(
                McpServerSpec(
                    id="docs",
                    name="工作区文档与记忆助手",
                    scope="system",
                    transport="stdio",
                    command=sys.executable,
                    args=[str(self._py_workspace_mcp_script)],
                )
            )
        self._py_platform_mcp_script = Path(__file__).resolve().parent / "mcp_platform_server.py"
        if self._py_platform_mcp_script.is_file():
            self._system_mcps.append(McpServerSpec(id="platform", name="平台用户设置助手", scope="system", transport="stdio", command=sys.executable, args=[str(self._py_platform_mcp_script)]))
        elif self.engine.mcp_docs_server.is_file():
            self._system_mcps.append(
                McpServerSpec(
                    id="docs",
                    name="工作区文档助手",
                    scope="system",
                    transport="stdio",
                    command=self.engine.node_bin,
                    args=[str(self.engine.mcp_docs_server)],
                )
            )

    def set_curl_sandbox_env(self, url: str, secret: str) -> None:
        self._curl_sandbox_url = (url or "").strip()
        self._curl_sandbox_secret = (secret or "").strip()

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
        raw_show = (os.environ.get("SHOW_SYSTEM_CONNECTORS") or "true").strip().lower()
        if raw_show in ("0", "false", "no", "off"):
            return []
        public_id_map = {
            "curl": "core.web_fetch",
            "browser": "core.cloud_browser",
            "docs": "core.workspace_docs",
            "script": "core.script_sandbox",
            "platform": "core.platform_settings",
        }
        items = [
            {
                "id": public_id_map.get(m.id, f"core.{m.id}"),
                "internalId": m.id,
                "name": m.name,
                "tier": "system",
                "scope": m.scope,
                "transport": m.transport,
                "builtin": True,
                "enabled": m.enabled,
            }
            for m in self._system_mcps
        ]
        # P2-01 / P4-04: Ensure Tier 1 always exposes the Agent-only script/Linux sandbox connector
        if not any(x["id"] == "core.script_sandbox" for x in items):
            items.append(
                {
                    "id": "core.script_sandbox",
                    "internalId": "script",
                    "name": "脚本 / Linux 沙盒（仅限 Agent 执行）",
                    "tier": "system",
                    "scope": "system",
                    "transport": "sandbox",
                    "builtin": True,
                    "enabled": True,
                    "agentOnly": True,
                }
            )
        return items

    def project_ephemeral_patch(
        self,
        l3_mcps: list[McpServerSpec] | None = None,
        *,
        include_system: bool = True,
        include_browser: bool = True,
        include_script: bool = True,
        include_docs: bool = True,
        runtime_env: dict[str, str] | None = None,
    ) -> tuple[Path | None, list[str]]:
        """Build a temporary 0600 Cordis `- insert:` MCP patch YAML for an L1 DSH run.

        Phase 2 Prompt Cache protection:
        - Tier 1 (system) always stays at the fixed prefix in stable order.
        - Tier 2 (business/platform) and Tier 3 (user) are deterministically sorted
          by `(scope, id)` and appended to the tail.
        """
        warnings: list[str] = []
        insert_entries: list[dict[str, Any]] = []

        combined: list[McpServerSpec] = []
        if include_system:
            combined.extend(
                m
                for m in self._system_mcps
                if m.enabled
                and (include_browser or m.id != "browser")
                and (include_script or m.id != "script")
                and (include_docs or m.id != "docs")
            )
        if l3_mcps:
            tier_rank = {"system": 0, "business": 1, "user": 2}
            tail = sorted(
                (m for m in l3_mcps if m.enabled),
                key=lambda s: (tier_rank.get(s.scope, 3), str(s.id)),
            )
            combined.extend(tail)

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
                    curl_env = {"MIO_EMPTY_SANDBOX_DIR": str(self.empty_sandbox_dir)}
                    if self._curl_sandbox_url:
                        curl_env["MIO_CURL_SANDBOX_URL"] = self._curl_sandbox_url
                        curl_env["MIO_CURL_SANDBOX_SECRET"] = self._curl_sandbox_secret
                    cfg["env"] = curl_env
                elif spec.id in ("browser", "docs", "script", "platform") and runtime_env:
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
                    "transport": "streamable-http",
                    "url": spec.url,
                    "toolCallTimeoutMs": int(max(spec.timeout_sec, 30.0) * 1000),
                    "startupTimeoutMs": 20000,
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
