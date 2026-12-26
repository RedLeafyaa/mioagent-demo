"""L2: Multi-Tenant Context & L3 Plugin Extension Host."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from fastapi import FastAPI, Request

from packages.l2_agent_kernel.mcp_projector import McpServerSpec


@dataclass
class TenantContext:
    tenant_id: str = "default"
    user_id: str = "anon"
    conversation_id: str = "conv-default"
    session_token: str = ""
    lang: str = ""
    roles: tuple[str, ...] = ()
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def owner_key(self) -> str:
        return f"{self.tenant_id}:{self.user_id}"


class KernelPlugin:
    """Base class for L3 Business Shell Plugins mounted onto L2 AgentKernel."""

    name: str = "unnamed-plugin"

    async def resolve_identity(self, request: Request, ctx: TenantContext) -> TenantContext:
        """Hook 1: Enrich or override multi-tenant identity from L3 auth."""
        return ctx

    async def before_prompt(self, ctx: TenantContext, prompt_parts: list[str]) -> list[str]:
        """Hook 2: Inject L3 context (SOUL, memory, restaurant SOP) before execution."""
        return prompt_parts

    async def resolve_mcp_servers(self, ctx: TenantContext) -> list[McpServerSpec]:
        """Hook 3: Return L3 business & user-specific MCP servers for runtime projection."""
        return []

    async def on_task_event(self, ctx: TenantContext, event: dict[str, Any]) -> None:
        """Hook 4: Observe neutral L2 task events (e.g. L3 billing/MongoDB metering, inbox, memory)."""
        return None

    def register_routes(self, app: FastAPI, kernel: Any) -> None:
        """Hook 5: Mount L3 business REST endpoints onto the unified server."""
        return None

    async def on_startup(self, kernel: Any) -> None:
        """Hook 6: Optional async startup hook (e.g. background schedulers)."""
        return None

    async def on_shutdown(self) -> None:
        """Hook 7: Optional async shutdown hook."""
        return None


class PluginHost:
    def __init__(self) -> None:
        self._plugins: list[KernelPlugin] = []

    def register(self, plugin: KernelPlugin) -> None:
        self._plugins.append(plugin)

    @property
    def plugins(self) -> list[KernelPlugin]:
        return list(self._plugins)

    async def run_resolve_identity(self, request: Request, ctx: TenantContext) -> TenantContext:
        current = ctx
        for p in self._plugins:
            current = await p.resolve_identity(request, current)
        return current

    async def run_before_prompt(self, ctx: TenantContext, base_parts: list[str]) -> list[str]:
        parts = list(base_parts)
        for p in self._plugins:
            parts = await p.before_prompt(ctx, parts)
        return parts

    async def run_resolve_mcp_servers(self, ctx: TenantContext) -> list[McpServerSpec]:
        collected: list[McpServerSpec] = []
        for p in self._plugins:
            items = await p.resolve_mcp_servers(ctx)
            if items:
                collected.extend(items)
        return collected

    async def emit_task_event(self, ctx: TenantContext, event: dict[str, Any]) -> None:
        for p in self._plugins:
            try:
                await p.on_task_event(ctx, event)
            except Exception:
                # A faulty L3 observer must never break core streaming
                pass

    def mount_all_routes(self, app: FastAPI, kernel: Any) -> None:
        for p in self._plugins:
            p.register_routes(app, kernel)

    async def run_startup(self, kernel: Any) -> None:
        for p in self._plugins:
            await p.on_startup(kernel)

    async def run_shutdown(self) -> None:
        for p in self._plugins:
            await p.on_shutdown()
