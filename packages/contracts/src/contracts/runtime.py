"""Versioned, secret-free runtime configuration passed to a sandbox."""

from __future__ import annotations

import hashlib
import json
from urllib.parse import urlsplit

from pydantic import Field, field_validator

from contracts._base import ContractModel


def _credential_reference(value: str) -> str:
    """Accept a reference, never an inline provider credential."""

    normalized = value.strip().casefold()
    if "\n" in value or "\r" in value:
        raise ValueError("credential_ref must be a single-line reference")
    if normalized.startswith(("sk-", "sk_", "api_key=", "bearer ", "ghp_")):
        raise ValueError(
            "credential_ref must reference a secret, not contain secret material"
        )
    return value


class ModelBinding(ContractModel):
    """Provider/model selection with a handle resolved outside the sandbox."""

    provider: str = Field(min_length=1)
    base_url: str = Field(default="https://api.openai.com", min_length=1)
    model: str = Field(min_length=1)
    credential_ref: str = Field(min_length=1, max_length=255)

    _validate_credential_ref = field_validator("credential_ref")(_credential_reference)

    @field_validator("base_url")
    @classmethod
    def _validate_base_url(cls, value: str) -> str:
        parsed = urlsplit(value)
        if (
            parsed.scheme != "https"
            or not parsed.hostname
            or parsed.username
            or parsed.password
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("model base_url must be a safe HTTPS origin or path")
        return value.rstrip("/")


class ChildModelBinding(ModelBinding):
    """An enabled depth-one child slot with an independent model binding."""

    slot_id: str = Field(min_length=1)
    enabled: bool = True
    context_window_tokens: int = Field(default=32_000, gt=0, le=1_000_000)
    max_tool_rounds: int = Field(default=12, gt=0, le=100)
    max_parallel: int = Field(default=1, ge=1, le=8)


def runtime_model_digest(
    root: ModelBinding, children: tuple[ChildModelBinding, ...]
) -> str:
    """Return the canonical cross-service digest for explicit model bindings."""

    return registry_digest(
        {
            "root": root.model_dump(mode="json"),
            "children": [child.model_dump(mode="json") for child in children],
        }
    )


def registry_digest(value: object) -> str:
    """Hash one JSON-compatible immutable registry projection."""

    encoded = json.dumps(
        value, ensure_ascii=True, sort_keys=True, separators=(",", ":")
    ).encode()
    return f"sha256:{hashlib.sha256(encoded).hexdigest()}"


__all__ = [
    "ChildModelBinding",
    "ModelBinding",
    "registry_digest",
    "runtime_model_digest",
]
