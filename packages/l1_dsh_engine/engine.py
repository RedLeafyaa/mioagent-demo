"""L1: DeepSeek Harness (DSH) Engine Manager.

Pure backend process & version-pointer layer. Zero frontend UI.
Resolves the active DSH executable at spawn time so community upgrades via
`.dsh-runtime.json` take effect on the very next task without restarting L2/L3.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

SAFE_VERSION_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$")
SAFE_SEGMENT_RE = re.compile(r"[^A-Za-z0-9._-]")


def sanitize_segment(value: str, fallback: str = "default") -> str:
    cleaned = SAFE_SEGMENT_RE.sub("_", (value or "").strip())[:96]
    return cleaned if cleaned and cleaned not in {".", ".."} else fallback


@dataclass
class DshRuntimeInfo:
    bin_path: str | None
    version: str | None
    source: str  # env | pointer | legacy | missing
    exists: bool
    warnings: list[str]


class DshEngine:
    """L1 Engine Adapter — isolates upstream DeepSeek Harness CLI & upgrades."""

    def __init__(self, repo_root: Path | None = None, env: dict[str, str] | None = None):
        self.env = dict(os.environ if env is None else env)
        default_root = Path(__file__).resolve().parents[2]
        self.root = Path(self.env.get("MIRROR_ROOT") or repo_root or default_root).resolve()
        self.dsh_standalone = self.root / "dsh-standalone"
        self.dsh_home = Path(
            self.env.get("MIRROR_DSH_HOME") or (self.dsh_standalone / ".dsh-home")
        ).resolve()
        self.runtimes_dir = Path(
            self.env.get("MIRROR_DSH_RUNTIME_DIR") or (self.dsh_standalone / ".dsh-runtimes")
        ).resolve()
        self.pointer_path = Path(
            self.env.get("MIRROR_DSH_RUNTIME_POINTER") or (self.dsh_standalone / ".dsh-runtime.json")
        ).resolve()
        self.legacy_dir = self.dsh_standalone / ".dsh-runtime"
        self.model_env_path = Path(
            self.env.get("MIRROR_MODEL_ENV") or (self.dsh_standalone / "config" / "model.env")
        ).resolve()
        self.workspaces_root = Path(
            self.env.get("MIRROR_WORKSPACES_ROOT") or (self.root / ".agent-workspaces")
        ).resolve()
        self.node_bin = self.env.get("MIRROR_NODE_BIN") or shutil.which("node") or "node"
        bridges_dir = Path(__file__).resolve().parent / "bridges"
        self.stream_bridge_js = bridges_dir / "assistant-stream-bridge.js"
        self.daemon_bridge_js = bridges_dir / "dsh-daemon-bridge.js"
        self.sandbox_jobs_plugin_js = bridges_dir / "dsh-sandbox-jobs-plugin.js"
        self.mcp_docs_server = Path(
            self.env.get("MIRROR_MCP_DOCS_SERVER")
            or (self.dsh_standalone / "mcp-docs" / "server.js")
        ).resolve()
        self._prepared = False

    def prepare(self) -> dict[str, Any]:
        """L1 bootstrap preflight (invoked automatically by L2.boot())."""
        self.dsh_home.mkdir(parents=True, exist_ok=True)
        (self.dsh_home / "tmp").mkdir(parents=True, exist_ok=True)
        self.workspaces_root.mkdir(parents=True, exist_ok=True)
        rt = self.resolve_runtime()
        self._prepared = True
        return {
            "ok": rt.exists,
            "layer": "L1-dsh-engine",
            "bin": rt.bin_path,
            "version": rt.version,
            "source": rt.source,
            "streamBridgeAvailable": self.stream_bridge_js.is_file(),
            "daemonBridgeAvailable": self.daemon_bridge_js.is_file(),
            "warnings": rt.warnings,
        }

    def resolve_runtime(self) -> DshRuntimeInfo:
        warnings: list[str] = []
        explicit = (self.env.get("MIRROR_DSH_BIN") or "").strip()
        if explicit:
            p = Path(explicit)
            ok = p.is_file() and os.access(p, os.X_OK)
            return DshRuntimeInfo(str(p), self._version_from_bin(p), "env", ok, warnings)

        # 2. Versioned pointer (.dsh-runtime.json)
        if self.pointer_path.is_file():
            try:
                raw = json.loads(self.pointer_path.read_text(encoding="utf-8"))
                ver = raw.get("current")
                if isinstance(ver, str) and SAFE_VERSION_RE.match(ver):
                    ptr_bin = raw.get("bin")
                    cand = (
                        Path(ptr_bin)
                        if isinstance(ptr_bin, str) and ptr_bin.strip() and Path(ptr_bin).is_absolute()
                        else (self.root / ptr_bin if isinstance(ptr_bin, str) and ptr_bin.strip() else self.runtimes_dir / ver / "node_modules" / ".bin" / "dsh")
                    )
                    if cand.is_file() and os.access(cand, os.X_OK):
                        return DshRuntimeInfo(str(cand), ver, "pointer", True, warnings)
                    warnings.append(f"pointer binary missing: {cand}")
            except Exception as exc:
                warnings.append(f"pointer unreadable: {exc}")

        # 3. Legacy .dsh-runtime
        legacy_bin = self.legacy_dir / "node_modules" / ".bin" / "dsh"
        if legacy_bin.is_file() and os.access(legacy_bin, os.X_OK):
            return DshRuntimeInfo(
                str(legacy_bin), self._version_from_bin(legacy_bin), "legacy", True, warnings
            )

        return DshRuntimeInfo(None, None, "missing", False, warnings + ["DSH binary not found"])

    def _version_from_bin(self, bin_path: Path) -> str | None:
        try:
            prefix = bin_path.parent.parent.parent
            pkg = prefix / "node_modules" / "@deepseek-ai" / "dsh" / "package.json"
            if pkg.is_file():
                ver = json.loads(pkg.read_text(encoding="utf-8")).get("version")
                if isinstance(ver, str) and SAFE_VERSION_RE.match(ver):
                    return ver
        except Exception:
            pass
        return None

    def load_model_env(self) -> dict[str, str]:
        """Load upstream LLM API key & base URL from model.env (never logged)."""
        parsed: dict[str, str] = {}
        if self.model_env_path.is_file():
            for raw_line in self.model_env_path.read_text(encoding="utf-8").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k:
                    parsed[k] = v
        # Allow explicit process env overrides
        for key in (
            "DEEPSEEK_API_KEY",
            "DEEPSEEK_BASE_URL",
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_BASE_URL",
            "DEFAULT_MODEL",
        ):
            if self.env.get(key):
                parsed[key] = self.env[key]
        return parsed

    def ensure_workspace(self, tenant_id: str, user_id: str, conversation_id: str) -> Path:
        ws = (
            self.workspaces_root
            / sanitize_segment(tenant_id, "default")
            / sanitize_segment(user_id, "anon")
            / sanitize_segment(conversation_id, "conv")
        )
        ws.mkdir(parents=True, exist_ok=True)
        return ws

    def write_ephemeral_patch(self, prefix: str, content: str) -> Path:
        """Write a mode-0600 temporary --patch YAML inside DSH_HOME/tmp."""
        tmp_dir = self.dsh_home / "tmp"
        tmp_dir.mkdir(parents=True, exist_ok=True)
        patch_file = tmp_dir / f"{prefix}-{secrets.token_hex(8)}.yml"
        fd = os.open(str(patch_file), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, content.encode("utf-8"))
        finally:
            os.close(fd)
        try:
            os.chmod(patch_file, stat.S_IRUSR | stat.S_IWUSR)
        except OSError:
            pass
        return patch_file

    def _host_tool_sandbox_overrides(self) -> list[dict[str, Any]]:
        """Disable host shell/filesystem tools in multi-tenant sandbox mode unless explicitly opted in."""
        allow_host = str(self.env.get("MIO_ALLOW_HOST_TOOLS") or os.environ.get("MIO_ALLOW_HOST_TOOLS") or "").strip().lower() in (
            "1",
            "true",
            "yes",
        )
        if allow_host:
            return []
        return [
            {"id": "tool-bash", "disabled": True},
            {"id": "tool-pwsh", "disabled": True},
            {"id": "tool-fs", "disabled": True},
            {"id": "tool-fs-search", "disabled": True},
            {"id": "tool-plugin-manager", "disabled": True},
            {"id": "tool-web", "disabled": True},
        ]

    def build_stream_bridge_patch(self, proxy_base_url: str | None = None) -> Path | None:
        """Mount V109 assistant-stream-bridge.js, disable wasted title LLM call, and bind L2 proxy."""
        doc: list[dict[str, Any]] = [
            {"id": "session-title-llm", "disabled": True},
            *self._host_tool_sandbox_overrides(),
        ]
        if proxy_base_url:
            doc.append({"id": "llm-deepseek", "config": {"baseURL": proxy_base_url}})
        if self.stream_bridge_js.is_file():
            doc.append(
                {
                    "insert": [
                        {
                            "id": "muse-assistant-stream",
                            "name": str(self.stream_bridge_js),
                        }
                    ]
                }
            )
        return self.write_ephemeral_patch("stream-bridge", yaml.safe_dump(doc, sort_keys=False))

    def build_daemon_patch(self, proxy_base_url: str | None = None) -> Path | None:
        """Mount persistent dsh-daemon-bridge.js, disable headless-runner & title LLM, and bind L2 proxy."""
        if not self.daemon_bridge_js.is_file():
            return None
        doc: list[dict[str, Any]] = [
            {"id": "headless-runner", "disabled": True},
            {"id": "session-title-llm", "disabled": True},
            *self._host_tool_sandbox_overrides(),
        ]
        if proxy_base_url:
            doc.append({"id": "llm-deepseek", "config": {"baseURL": proxy_base_url}})
        inserts: list[dict[str, Any]] = [
            {
                "id": "muse-dsh-daemon",
                "name": str(self.daemon_bridge_js),
            }
        ]
        if self.sandbox_jobs_plugin_js.is_file():
            inserts.append(
                {
                    "id": "muse-sandbox-jobs",
                    "name": str(self.sandbox_jobs_plugin_js),
                }
            )
        doc.append({"insert": inserts})
        return self.write_ephemeral_patch("dsh-daemon", yaml.safe_dump(doc, sort_keys=False))

    def build_dsh_env(self, proxy_base_url: str | None = None, model_id: str | None = None) -> dict[str, str]:
        """Build isolated subprocess env for DSH (routes LLM calls via L2 ModelStreamProxy)."""
        child_env = {
            "PATH": self.env.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "HOME": str(self.dsh_home),
            "DSH_HOME": str(self.dsh_home),
            "DSH_TELEMETRY_MODE": "DISABLED",
            "npm_config_cache": str(self.dsh_standalone / ".npm-cache"),
        }
        if proxy_base_url:
            # Route DSH model calls through L2's local ModelStreamProxy so L2
            # enforces Thinking Capability policies & real-time token streaming
            # without exposing real upstream API keys to the DSH subprocess.
            child_env["DEEPSEEK_BASE_URL"] = proxy_base_url
            child_env["OPENAI_BASE_URL"] = proxy_base_url
            child_env["DEEPSEEK_API_KEY"] = "proxy-managed"
            child_env["OPENAI_API_KEY"] = "proxy-managed"
        else:
            child_env.update(self.load_model_env())
        if model_id:
            child_env["DSH_MODEL"] = model_id
        return child_env
