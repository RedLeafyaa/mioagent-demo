"""L2: Model Registry, Thinking Capability Matrix & Real-Time Streaming Model Proxy.

Handles all 4 model thinking capability modes cleanly:
  - always_on  : reasoning-only models (e.g. deepseek-reasoner / R1); never sends disable params
  - toggleable : models that support turning thinking ON/OFF (e.g. DeepSeek-V3.2 / Qwen3)
  - effort     : models with reasoning effort levels (low / medium / high, e.g. o3 / gpt-5 / claude-4)
  - none       : fast non-thinking models; omits thinking parameters cleanly

Also provides a real-time SSE streaming proxy/caller via httpx.AsyncClient.stream()
so both `thinking.delta` and `chat.delta` stream token-by-token immediately.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Literal

import httpx

ThinkingMode = Literal["always_on", "toggleable", "effort", "none"]


@dataclass(frozen=True)
class ThinkingCapability:
    mode: ThinkingMode
    levels: tuple[str, ...] = ()
    default_enabled: bool = False
    default_effort: str | None = None
    wire_style: str = "deepseek"  # deepseek | openai_effort | qwen_flag | anthropic_budget | none

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "mode": self.mode,
            "defaultEnabled": self.default_enabled,
        }
        if self.levels:
            out["levels"] = list(self.levels)
        if self.default_effort:
            out["defaultEffort"] = self.default_effort
        return out


@dataclass(frozen=True)
class ModelSpec:
    id: str
    label: str
    provider: str
    thinking: ThinkingCapability
    upstream_model: str = ""
    vision: bool = False
    deepseek_multiplier: float = 1.0  # Equivalent DeepSeek token conversion ratio (1.0x baseline)
    tags: tuple[str, ...] = field(default_factory=tuple)

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.label,
            "label": self.label,
            "provider": self.provider,
            "vision": self.vision,
            "deepseekMultiplier": self.deepseek_multiplier,
            "thinkingCapability": self.thinking.to_dict(),
            "tags": list(self.tags),
        }


DEFAULT_MODEL_CATALOG: tuple[ModelSpec, ...] = (
    ModelSpec(
        id="deepseek-v4.1-flash",
        label="DeepSeek-V4.1-Flash",
        provider="deepseek-official",
        upstream_model="deepseek-v4.1-flash",
        vision=True,
        thinking=ThinkingCapability(
            mode="toggleable",
            default_enabled=False,
            wire_style="deepseek",
        ),
        tags=("fast", "vision", "toggleable-thinking"),
    ),
    ModelSpec(
        id="deepseek-v4.1-pro",
        label="DeepSeek-V4.1-Pro",
        provider="deepseek-official",
        upstream_model="deepseek-v4.1-pro",
        vision=True,
        thinking=ThinkingCapability(
            mode="effort",
            levels=("low", "medium", "high"),
            default_enabled=True,
            default_effort="medium",
            wire_style="openai_effort",
        ),
        tags=("pro", "vision", "effort-thinking"),
    ),
    ModelSpec(
        id="hy4flash-free",
        label="HY4 Flash Free",
        provider="deepseek-official",
        upstream_model="hy4flash-free",
        vision=False,
        thinking=ThinkingCapability(
            mode="none",
            default_enabled=False,
            wire_style="none",
        ),
        tags=("fast", "no-thinking"),
    ),
    ModelSpec(
        id="kimi-k3.1-pro",
        label="Kimi K3.1 Pro",
        provider="deepseek-official",
        upstream_model="kimi-k3.1-pro",
        vision=False,
        thinking=ThinkingCapability(
            mode="always_on",
            default_enabled=True,
            wire_style="none",
        ),
        tags=("reasoning", "always-on-thinking"),
    ),
    ModelSpec(
        id="glm-5.4",
        label="GLM-5.4",
        provider="deepseek-official",
        upstream_model="glm-5.4",
        vision=False,
        thinking=ThinkingCapability(
            mode="toggleable",
            default_enabled=False,
            wire_style="deepseek",
        ),
        tags=("toggleable-thinking",),
    ),
    ModelSpec(
        id="minimax-m4",
        label="MiniMax M4",
        provider="deepseek-official",
        upstream_model="minimax-m4",
        vision=False,
        thinking=ThinkingCapability(
            mode="effort",
            levels=("low", "medium", "high"),
            default_enabled=True,
            default_effort="medium",
            wire_style="openai_effort",
        ),
        tags=("effort-thinking",),
    ),
)


class ModelRegistry:
    """Resolves model metadata and applies provider-safe thinking parameters."""

    def __init__(self, extra_models: list[ModelSpec] | None = None):
        self._models: dict[str, ModelSpec] = {m.id: m for m in DEFAULT_MODEL_CATALOG}
        for m in extra_models or []:
            self._models[m.id] = m

    def list_public(self) -> list[dict[str, Any]]:
        return [m.to_public_dict() for m in self._models.values()]

    def get(self, model_id: str | None) -> ModelSpec:
        if model_id and model_id in self._models:
            return self._models[model_id]
        # Auto-infer capability for custom / unknown model names
        if model_id:
            low = model_id.lower()
            if "reasoner" in low or "r1" in low or "qwq" in low:
                return ModelSpec(
                    id=model_id,
                    label=model_id,
                    provider="openai-compatible",
                    upstream_model=model_id,
                    thinking=ThinkingCapability(mode="always_on", default_enabled=True, wire_style="none"),
                )
            if any(k in low for k in ("o1", "o3", "o4", "gpt-5", "claude-3-7", "claude-sonnet-4", "gemini-2.5", "gemini-3")):
                return ModelSpec(
                    id=model_id,
                    label=model_id,
                    provider="openai-compatible",
                    upstream_model=model_id,
                    thinking=ThinkingCapability(
                        mode="effort",
                        levels=("low", "medium", "high"),
                        default_enabled=True,
                        default_effort="medium",
                        wire_style="openai_effort",
                    ),
                )
            if "qwen3" in low or "glm-4.5" in low or "deepseek-v3" in low or "deepseek-v4" in low:
                return ModelSpec(
                    id=model_id,
                    label=model_id,
                    provider="openai-compatible",
                    upstream_model=model_id,
                    thinking=ThinkingCapability(
                        mode="toggleable",
                        default_enabled=False,
                        wire_style="qwen_flag" if "qwen" in low else "deepseek",
                    ),
                )
            return ModelSpec(
                id=model_id,
                label=model_id,
                provider="openai-compatible",
                upstream_model=model_id,
                thinking=ThinkingCapability(mode="none", default_enabled=False, wire_style="none"),
            )
        return DEFAULT_MODEL_CATALOG[0]

    def apply_thinking_params(
        self,
        payload: dict[str, Any],
        model_id: str | None,
        thinking_req: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Normalize and apply thinking parameters safely for any model capability mode."""
        spec = self.get(model_id)
        cap = spec.thinking
        req = thinking_req if isinstance(thinking_req, dict) else {}
        out = dict(payload)
        if spec.upstream_model:
            out["model"] = spec.upstream_model

        # Remove stale conflicting keys before applying normalized policy
        for k in ("thinking", "enable_thinking", "reasoning_effort"):
            out.pop(k, None)

        if cap.mode == "always_on":
            # Reasoning-only model: NEVER send disable flags (providers reject them)
            return out

        if cap.mode == "none":
            # Non-thinking model: omit all thinking controls
            return out

        if cap.mode == "toggleable":
            enabled = req.get("enabled")
            if enabled is None:
                enabled = cap.default_enabled
            enabled = bool(enabled)
            if cap.wire_style == "qwen_flag":
                out["enable_thinking"] = enabled
            else:
                out["thinking"] = {"type": "enabled" if enabled else "disabled"}
            return out

        if cap.mode == "effort":
            effort = str(req.get("effort") or cap.default_effort or "medium").lower()
            if cap.levels and effort not in cap.levels:
                effort = cap.default_effort or cap.levels[0]
            out["reasoning_effort"] = effort
            return out

        return out


async def stream_openai_compatible_chat(
    *,
    base_url: str,
    api_key: str,
    model_id: str,
    messages: list[dict[str, Any]],
    registry: ModelRegistry,
    thinking_req: dict[str, Any] | None = None,
    timeout_sec: float = 120.0,
) -> AsyncIterator[dict[str, Any]]:
    """True token-by-token SSE streaming client (yields thinking.delta & chat.delta live)."""
    url = base_url.rstrip("/")
    if not url.endswith("/chat/completions"):
        url = f"{url}/chat/completions"

    raw_payload: dict[str, Any] = {
        "model": model_id,
        "messages": messages,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    payload = registry.apply_thinking_params(raw_payload, model_id, thinking_req)

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
    }

    async with httpx.AsyncClient(timeout=httpx.Timeout(timeout_sec, connect=15.0)) as client:
        async with client.stream("POST", url, json=payload, headers=headers) as resp:
            if resp.status_code >= 400:
                body = (await resp.aread()).decode("utf-8", errors="replace")[:500]
                yield {"type": "error", "message": f"LLM upstream HTTP {resp.status_code}: {body}"}
                return

            async for line in resp.aiter_lines():
                if not line or not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if data_str == "[DONE]":
                    break
                try:
                    chunk = json.loads(data_str)
                except json.JSONDecodeError:
                    continue

                usage = chunk.get("usage")
                if isinstance(usage, dict) and usage:
                    yield {"type": "usage", "usage": usage}

                choices = chunk.get("choices") or []
                if not choices:
                    continue
                delta = choices[0].get("delta") or {}

                # Reasoning / thinking stream (DeepSeek reasoning_content / OpenAI reasoning)
                reasoning = delta.get("reasoning_content") or delta.get("reasoning")
                if isinstance(reasoning, str) and reasoning:
                    yield {"type": "thinking.delta", "delta": reasoning}

                # Content stream
                content = delta.get("content")
                if isinstance(content, str) and content:
                    yield {"type": "chat.delta", "delta": content}
