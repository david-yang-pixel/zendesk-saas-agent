"""Connection test and capability lookup for the Anthropic Messages API.

The agent talks to Anthropic through its own SDK runtime; these checks use the
official Python SDK against the same base URL, model and key.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

import anthropic

# Lets the Models API publish the model's allowed fallback models, and the
# agent send `fallbacks: "default"`.
FALLBACK_BETA = "server-side-fallback-2026-07-01"

# Anthropic effort values, lowest first. "off" is thinking type "disabled".
EFFORT_LEVELS = ("low", "medium", "high", "xhigh", "max")
LEVELS = ("off", *EFFORT_LEVELS)


def api_base(base_url: str) -> str:
    """The SDK appends /v1/messages itself, so drop a /v1 the operator typed."""
    url = base_url.strip().rstrip("/")
    return url.removesuffix("/v1")


def client(base_url: str, api_key: str, *, timeout: float) -> anthropic.AsyncAnthropic:
    # Tests replace this factory to inject a mock transport.
    return anthropic.AsyncAnthropic(
        api_key=api_key, base_url=api_base(base_url), timeout=timeout, max_retries=0
    )


@dataclass
class PingResult:
    ok: bool
    status_code: int
    latency_ms: int
    message: str
    sample_text: str = ""


@dataclass
class LevelsResult:
    ok: bool
    message: str
    levels: list[str] = field(default_factory=list)
    refusal_fallback: bool = False


async def ping(base_url: str, model: str, api_key: str) -> PingResult:
    start = time.perf_counter()

    def elapsed() -> int:
        return int((time.perf_counter() - start) * 1000)

    try:
        async with client(base_url, api_key, timeout=15.0) as api:
            message = await api.messages.create(
                model=model,
                # Room for the thinking that current models always do first.
                max_tokens=1024,
                messages=[{"role": "user", "content": "Respond with 'pong'"}],
            )
    # Upstream bodies can carry account details; report the status only.
    except anthropic.APIStatusError as error:
        return PingResult(
            ok=False,
            status_code=error.status_code,
            latency_ms=elapsed(),
            message=f"Model endpoint returned HTTP {error.status_code}",
        )
    except anthropic.APIConnectionError:
        return PingResult(
            ok=False,
            status_code=500,
            latency_ms=elapsed(),
            message="Could not connect to the model endpoint",
        )
    sample = "\n".join(block.text for block in message.content if block.type == "text")
    return PingResult(
        ok=True,
        status_code=200,
        latency_ms=elapsed(),
        message="Connection successful",
        sample_text=sample.strip()[:200],
    )


def _supported(node: Any, name: str) -> bool:
    child = getattr(node, name, None) if node is not None else None
    return bool(child is not None and getattr(child, "supported", False))


async def reasoning_levels(base_url: str, model: str, api_key: str) -> LevelsResult:
    """Read the levels from the Models API instead of probing with billed requests."""
    try:
        async with client(base_url, api_key, timeout=30.0) as api:
            info = await api.beta.models.retrieve(model, betas=[FALLBACK_BETA])
    except anthropic.NotFoundError:
        return LevelsResult(ok=False, message="思考程度检测未完成（找不到这个模型），请确认模型名称后重试")
    except anthropic.APIStatusError as error:
        return LevelsResult(
            ok=False,
            message=f"思考程度检测未完成（HTTP {error.status_code}），请确认连通性后重试",
        )
    except anthropic.APIConnectionError:
        return LevelsResult(ok=False, message="思考程度检测未完成（无法连接），请确认连通性后重试")

    refusal_fallback = bool(info.allowed_fallback_models)
    capabilities = info.capabilities
    thinking = capabilities.thinking if capabilities else None
    types = thinking.types if thinking and thinking.supported else None
    efforts = capabilities.effort if capabilities else None
    levels: list[str] = []
    # The agent sets depth through effort with adaptive thinking. A model
    # without both runs its own default, so offer nothing to choose.
    if _supported(types, "adaptive") and efforts is not None and efforts.supported:
        levels = [level for level in EFFORT_LEVELS if _supported(efforts, level)]
        if levels and _supported(types, "disabled"):
            levels.insert(0, "off")
    if not levels:
        return LevelsResult(
            ok=True,
            message="该模型不接受指定推理深度，将使用模型默认值",
            refusal_fallback=refusal_fallback,
        )
    return LevelsResult(
        ok=True,
        levels=levels,
        message=f"检测到 {len(levels)} 档思考程度",
        refusal_fallback=refusal_fallback,
    )
