"""L2: DeepSeek-Equivalent Token Quota & Multiplier Accounting Engine.

Models have configurable conversion multipliers relative to DeepSeek (baseline 1.0x).
Quota is tracked in **Equivalent DeepSeek Tokens** rather than raw tokens:
  `equivalent_tokens = round(raw_tokens * model.deepseek_multiplier)`

Currently configured in `unlimited` testing mode (`limit_equivalent_tokens = None`),
so `remainingPercent` reports `100` while still recording exact raw & equivalent
usage for future capacity calibration.
"""

from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Any

from packages.l2_agent_kernel.models import ModelRegistry
from packages.l2_agent_kernel.storage import StorageAdapter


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
    """Tracks raw & DeepSeek-equivalent token usage per owner (account or IP guest)."""

    def __init__(self, storage: StorageAdapter, models: ModelRegistry):
        self.storage = storage
        self.models = models
        self.account_limit_eq: int | None = _parse_optional_limit("MIO_QUOTA_ACCOUNT_EQ_TOKENS")
        self.guest_limit_eq: int | None = _parse_optional_limit("MIO_QUOTA_GUEST_EQ_TOKENS")

    def get_multiplier(self, model_id: str | None) -> float:
        spec = self.models.get(model_id)
        return float(getattr(spec, "deepseek_multiplier", 1.0) or 1.0)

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
                    "multiplier": m.get("deepseekMultiplier", 1.0),
                }
                for m in self.models.list_public()
            ],
        }
