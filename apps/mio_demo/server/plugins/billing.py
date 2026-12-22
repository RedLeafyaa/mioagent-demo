"""L3 Plugin: Customer-Facing Billing & DeepSeek-Equivalent Quota Accounting.

Billing, model pricing multipliers (DeepSeek 1.0x baseline), and customer quota
balances are strictly L3 business concerns — L1/L2 only execute tasks and emit
neutral raw token telemetry via `on_task_event(ctx, {"type": "task.completed", ...})`.

In MioAgent Demo, billing records persist via the configured `StorageAdapter`
(`usage` namespace). When embedding L1+L2 into a host product (e.g. a restaurant
platform), replace this L3 plugin with a host-specific billing plugin that writes
consumption records directly to MongoDB or your billing ledger.
"""

from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Any

from fastapi import FastAPI, Request

from packages.l2_agent_kernel.models import ModelRegistry
from packages.l2_agent_kernel.plugins import KernelPlugin, TenantContext
from packages.l2_agent_kernel.storage import StorageAdapter

# L3 business pricing multipliers relative to DeepSeek 1.0x baseline.
# Extend or override per host product (e.g. from MongoDB / pricing config).
DEFAULT_MODEL_MULTIPLIERS: dict[str, float] = {
    "deepseek-v4.1-flash": 1.0,
    "deepseek-v4.1-pro": 1.0,
    "hy4flash-free": 1.0,
    "kimi-k3.1-pro": 1.0,
}


def _parse_optional_limit(env_key: str) -> int | None:
    raw = (os.environ.get(env_key) or "").strip()
    if not raw or raw in ("0", "-1", "none", "unlimited"):
        return None
    try:
        val = int(raw)
        return val if val > 0 else None
    except ValueError:
        return None


class QuotaManager:
    """L3 billing engine: tracks raw & DeepSeek-equivalent token usage per owner."""

    def __init__(
        self,
        storage: StorageAdapter,
        models: ModelRegistry,
        *,
        multipliers: dict[str, float] | None = None,
    ) -> None:
        self.storage = storage
        self.models = models
        self.multipliers: dict[str, float] = {
            **DEFAULT_MODEL_MULTIPLIERS,
            **(multipliers or {}),
        }
        self.account_limit_eq: int | None = _parse_optional_limit("MIO_QUOTA_ACCOUNT_EQ_TOKENS")
        self.guest_limit_eq: int | None = _parse_optional_limit("MIO_QUOTA_GUEST_EQ_TOKENS")

    def get_multiplier(self, model_id: str | None) -> float:
        if not model_id:
            return 1.0
        return float(self.multipliers.get(model_id, 1.0))

    def record_usage(
        self,
        owner_key: str,
        *,
        model_id: str | None,
        raw_tokens: int,
    ) -> dict[str, Any]:
        raw = max(0, int(raw_tokens or 0))
        mult = self.get_multiplier(model_id)
        eq_tokens = int(round(raw * mult))
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        u = self.storage.get(
            "usage",
            owner_key,
            {"tasks": 0, "totalTokens": 0, "equivalentTokens": 0, "daily": {}},
        )
        u["tasks"] = int(u.get("tasks", 0)) + 1
        u["totalTokens"] = int(u.get("totalTokens", 0)) + raw
        u["equivalentTokens"] = int(u.get("equivalentTokens", 0)) + eq_tokens

        daily = u.setdefault("daily", {})
        d = daily.get(day, {"date": day, "tasks": 0, "totalTokens": 0, "equivalentTokens": 0})
        d["tasks"] = int(d.get("tasks", 0)) + 1
        d["totalTokens"] = int(d.get("totalTokens", 0)) + raw
        d["equivalentTokens"] = int(d.get("equivalentTokens", 0)) + eq_tokens
        daily[day] = d
        self.storage.set("usage", owner_key, u)
        return {
            "rawTokens": raw,
            "multiplier": mult,
            "equivalentTokens": eq_tokens,
        }

    def get_quota_status(self, owner_key: str, *, mode: str = "guest") -> dict[str, Any]:
        u = self.storage.get(
            "usage",
            owner_key,
            {"tasks": 0, "totalTokens": 0, "equivalentTokens": 0, "daily": {}},
        )
        used_raw = int(u.get("totalTokens", 0))
        used_eq = int(u.get("equivalentTokens", used_raw))
        limit_eq = self.guest_limit_eq if mode == "guest" else self.account_limit_eq

        if limit_eq is None:
            unlimited = True
            remaining_pct = 100
            used_pct = 0
            remaining_eq = None
        else:
            unlimited = False
            used_pct = min(100, int(round((used_eq / max(1, limit_eq)) * 100)))
            remaining_pct = max(0, 100 - used_pct)
            remaining_eq = max(0, limit_eq - used_eq)

        return {
            "baseline": "DeepSeek",
            "mode": mode,
            "unlimited": unlimited,
            "remainingPercent": remaining_pct,
            "usedPercent": used_pct,
            "usedRawTokens": used_raw,
            "usedEquivalentTokens": used_eq,
            "limitEquivalentTokens": limit_eq,
            "remainingEquivalentTokens": remaining_eq,
            "tasks": int(u.get("tasks", 0)),
            "multipliers": [
                {
                    "id": m["id"],
                    "label": m["label"],
                    "multiplier": self.get_multiplier(m["id"]),
                }
                for m in self.models.list_public()
            ],
        }


class BillingPlugin(KernelPlugin):
    """L3 Plugin owning customer-facing token metering, multiplier conversion, and quota APIs."""

    name = "l3-billing"

    def __init__(self, *, multipliers: dict[str, float] | None = None) -> None:
        self._multipliers = multipliers
        self._kernel: Any = None
        self.quota: QuotaManager | None = None

    def get_quota_status(self, owner_key: str, *, mode: str = "guest") -> dict[str, Any] | None:
        if self.quota is None:
            return None
        return self.quota.get_quota_status(owner_key, mode=mode)

    async def on_task_event(self, ctx: TenantContext, event: dict[str, Any]) -> None:
        if self.quota is None or event.get("type") != "task.completed":
            return
        result = event.get("result") or {}
        usage = event.get("usage") or result.get("usage") or {}
        raw_tokens = event.get("rawTokens")
        if raw_tokens is None:
            raw_tokens = int(usage.get("total_tokens") or usage.get("totalTokens") or 0)
        model_id = event.get("model") or result.get("model")
        self.quota.record_usage(
            ctx.owner_key,
            model_id=str(model_id) if model_id else None,
            raw_tokens=int(raw_tokens or 0),
        )

    def register_routes(self, app: FastAPI, kernel: Any) -> None:
        self._kernel = kernel
        self.quota = QuotaManager(kernel.storage, kernel.models, multipliers=self._multipliers)

        @app.get("/api/mirror/usage")
        async def get_usage(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            u = kernel.storage.get("usage", ctx.owner_key, {"tasks": 0, "totalTokens": 0, "equivalentTokens": 0, "daily": {}})
            daily_list = sorted(u.get("daily", {}).values(), key=lambda x: x.get("date", ""), reverse=True)
            sess = kernel.storage.get("auth_sessions", ctx.session_token) if ctx.session_token else None
            mode = (sess or {}).get("mode", "guest" if ctx.user_id.startswith("guest_") else "account")
            quota = self.quota.get_quota_status(ctx.owner_key, mode=mode) if self.quota else None
            return {
                "ok": True,
                "totals": {
                    "tasks": u.get("tasks", 0),
                    "totalTokens": u.get("totalTokens", 0),
                    "equivalentTokens": u.get("equivalentTokens", u.get("totalTokens", 0)),
                },
                "quota": quota,
                "daily": daily_list,
            }

        @app.get("/api/mirror/quota")
        async def get_quota(request: Request) -> dict[str, Any]:
            ctx = await kernel.resolve_ctx(request)
            sess = kernel.storage.get("auth_sessions", ctx.session_token) if ctx.session_token else None
            mode = (sess or {}).get("mode", "guest" if ctx.user_id.startswith("guest_") else "account")
            quota = self.quota.get_quota_status(ctx.owner_key, mode=mode) if self.quota else None
            return {"ok": True, "quota": quota}
