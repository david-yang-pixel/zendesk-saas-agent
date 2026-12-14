import json
from collections.abc import Callable
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any

import anthropic
import httpx2
import pytest
from starlette.testclient import TestClient

import casework_admin.api_v2 as api_v2
from casework_admin import anthropic_model
from casework_admin.api_v2 import register_modern_routes
from casework_admin.app import create_app


@asynccontextmanager
async def no_saved_settings():
    yield None


def saved_settings(value: dict[str, Any], writes: list[dict[str, Any]] | None = None):
    """A transaction scope whose model_config row is ``value``; INSERTs land in ``writes``."""

    class Session:
        async def execute(self, _statement: Any, params: dict[str, Any] | None = None) -> Any:
            if params and "value" in params and writes is not None:
                writes.append(json.loads(params["value"]))
            return SimpleNamespace(first=lambda: (value,))

    @asynccontextmanager
    async def scope():
        yield Session()

    return scope


def client_for(scope: Callable[[], Any] = no_saved_settings) -> TestClient:
    app = create_app()
    register_modern_routes(app, scope)
    return TestClient(app)


def mock_anthropic(monkeypatch: pytest.MonkeyPatch, respond: Callable[[httpx2.Request], httpx2.Response]) -> list[httpx2.Request]:
    sent: list[httpx2.Request] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        sent.append(request)
        return respond(request)

    def factory(base_url: str, api_key: str, *, timeout: float) -> anthropic.AsyncAnthropic:
        return anthropic.AsyncAnthropic(
            api_key=api_key,
            base_url=anthropic_model.api_base(base_url),
            timeout=timeout,
            max_retries=0,
            http_client=anthropic.DefaultAsyncHttpxClient(transport=httpx2.MockTransport(handler)),
        )

    monkeypatch.setattr(anthropic_model, "client", factory)
    return sent


def model_info(
    *, adaptive: bool = True, disabled: bool = False, efforts: tuple[str, ...] = anthropic_model.EFFORT_LEVELS,
    fallbacks: list[str] | None = None,
) -> dict[str, Any]:
    support = lambda value: {"supported": value}  # noqa: E731
    return {
        "type": "model",
        "id": "claude-sonnet-5-5",
        "display_name": "Claude Sonnet 5.5",
        "created_at": "2026-11-01T00:00:00Z",
        "lifecycle": "active",
        "allowed_fallback_models": [{"model": model} for model in fallbacks or []],
        "capabilities": {
            "thinking": {
                "supported": True,
                "types": {
                    "adaptive": support(adaptive),
                    "enabled": support(not adaptive),
                    "disabled": support(disabled),
                    "between_tools": support(not disabled),
                },
            },
            "effort": {
                "supported": bool(efforts),
                **{level: support(level in efforts) for level in anthropic_model.EFFORT_LEVELS},
            },
        },
    }


def test_anthropic_ping_uses_the_messages_api(monkeypatch: pytest.MonkeyPatch) -> None:
    def respond(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json={
            "id": "msg_test", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5",
            "content": [{"type": "thinking", "thinking": "", "signature": "sig"}, {"type": "text", "text": "pong"}],
            "stop_reason": "end_turn", "stop_sequence": None, "usage": {"input_tokens": 9, "output_tokens": 3},
        })

    sent = mock_anthropic(monkeypatch, respond)
    response = client_for().post("/api/settings/model/test", json={
        "provider": "anthropic", "base_url": "https://api.anthropic.com/v1/", "model": "claude-sonnet-5-5",
        "api_key": "sk-ant-test",
    })

    assert response.json()["ok"] is True
    assert response.json()["sample_text"] == "pong"
    assert [str(request.url) for request in sent] == ["https://api.anthropic.com/v1/messages"]
    assert sent[0].headers["x-api-key"] == "sk-ant-test"
    assert json.loads(sent[0].content)["model"] == "claude-sonnet-5-5"


def test_anthropic_ping_does_not_echo_upstream_error_details(monkeypatch: pytest.MonkeyPatch) -> None:
    mock_anthropic(monkeypatch, lambda _request: httpx2.Response(401, json={
        "type": "error", "error": {"type": "authentication_error", "message": "secret upstream details"},
    }))
    response = client_for().post("/api/settings/model/test", json={
        "provider": "anthropic", "base_url": "https://api.anthropic.com", "model": "claude-sonnet-5-5", "api_key": "bad",
    })

    assert response.json()["ok"] is False
    assert response.json()["status_code"] == 401
    assert "secret upstream details" not in response.text


def test_anthropic_levels_come_from_the_models_api_without_billed_requests(monkeypatch: pytest.MonkeyPatch) -> None:
    sent = mock_anthropic(monkeypatch, lambda _request: httpx2.Response(200, json=model_info(fallbacks=["claude-sonnet-5"])))
    response = client_for().post("/api/settings/model/reasoning-levels", json={
        "provider": "anthropic", "base_url": "https://api.anthropic.com", "model": "claude-sonnet-5-5", "api_key": "sk-ant-test",
    })

    assert response.json() == {
        "ok": True, "levels": ["low", "medium", "high", "xhigh", "max"], "refusal_fallback": True,
        "message": "检测到 5 档思考程度",
    }
    assert [(request.method, request.url.host, request.url.path) for request in sent] == [
        ("GET", "api.anthropic.com", "/v1/models/claude-sonnet-5-5"),
    ]
    assert anthropic_model.FALLBACK_BETA in sent[0].headers["anthropic-beta"]


@pytest.mark.parametrize(("info", "levels"), [
    # Thinking can be turned off: "off" is offered first.
    (model_info(disabled=True, efforts=("low", "medium", "high", "max")), ["off", "low", "medium", "high", "max"]),
    # No adaptive thinking (a thinking budget model): nothing to choose.
    (model_info(adaptive=False, disabled=True, efforts=()), []),
])
def test_anthropic_levels_follow_the_published_capabilities(
    monkeypatch: pytest.MonkeyPatch, info: dict[str, Any], levels: list[str],
) -> None:
    mock_anthropic(monkeypatch, lambda _request: httpx2.Response(200, json=info))
    response = client_for().post("/api/settings/model/reasoning-levels", json={
        "provider": "anthropic", "base_url": "https://api.anthropic.com", "model": "claude-test", "api_key": "sk-ant-test",
    })

    assert response.json()["ok"] is True
    assert response.json()["levels"] == levels
    assert response.json()["refusal_fallback"] is False


def test_anthropic_levels_report_an_unknown_model(monkeypatch: pytest.MonkeyPatch) -> None:
    mock_anthropic(monkeypatch, lambda _request: httpx2.Response(404, json={
        "type": "error", "error": {"type": "not_found_error", "message": "model: claude-typo"},
    }))
    response = client_for().post("/api/settings/model/reasoning-levels", json={
        "provider": "anthropic", "base_url": "https://api.anthropic.com", "model": "claude-typo", "api_key": "sk-ant-test",
    })

    assert response.json()["ok"] is False
    assert "找不到这个模型" in response.json()["message"]


@pytest.mark.parametrize(("provider", "levels", "effort"), [
    ("anthropic", ["minimal", "low"], "low"),  # not an Anthropic effort
    ("openai", ["low", "max"], "max"),  # never probed on the Responses API
    ("bedrock", ["low"], "low"),
])
def test_model_settings_only_accept_levels_the_interface_can_detect(
    provider: str, levels: list[str], effort: str,
) -> None:
    response = client_for().post("/api/settings/model", json={
        "provider": provider, "base_url": "https://api.anthropic.com", "model": "claude-sonnet-5-5",
        "api_key": "sk-ant-test", "reasoning_levels": levels, "reasoning_effort": effort,
    })

    assert response.status_code == 422


def test_anthropic_settings_save_the_refusal_fallback() -> None:
    writes: list[dict[str, Any]] = []
    saved = {"provider": "anthropic", "base_url": "https://api.anthropic.com", "model": "claude-opus-5-5", "api_key": "sk-ant-saved"}
    response = client_for(saved_settings(saved, writes)).post("/api/settings/model", json={
        "provider": "anthropic", "base_url": "https://api.anthropic.com/v1", "model": "claude-sonnet-5-5",
        "reasoning_levels": ["low", "medium", "high", "xhigh", "max"], "reasoning_effort": "max", "refusal_fallback": True,
    })

    assert response.status_code == 200
    assert writes == [{
        "provider": "anthropic", "base_url": "https://api.anthropic.com/v1", "model": "claude-sonnet-5-5",
        "reasoning_levels": ["low", "medium", "high", "xhigh", "max"], "reasoning_effort": "max",
        "refusal_fallback": True, "api_key": "sk-ant-saved",
    }]


def test_the_saved_key_is_never_sent_to_another_interface_or_host(monkeypatch: pytest.MonkeyPatch) -> None:
    sent = mock_anthropic(monkeypatch, lambda _request: httpx2.Response(500))
    saved = {"provider": "openai", "base_url": "https://api.tokener.ai/v1", "model": "claude-sonnet-5-5", "api_key": "sk-gateway"}
    client = client_for(saved_settings(saved))
    anthropic_request = {"provider": "anthropic", "base_url": "https://api.anthropic.com", "model": "claude-sonnet-5-5"}

    assert client.post("/api/settings/model/test", json=anthropic_request).json()["message"] == "未配置 API Key"
    assert client.post("/api/settings/model/reasoning-levels", json=anthropic_request).json()["message"] == "未配置 API Key"
    assert sent == []
    response = client.post("/api/settings/model", json={
        **anthropic_request, "reasoning_levels": ["low", "high"], "reasoning_effort": "high",
    })
    assert response.status_code == 400
    assert "Enter the API key" in response.json()["detail"]


@pytest.mark.parametrize(("provider", "base_url", "reused"), [
    ("openai", "https://api.tokener.ai", True),  # same host, path spelling differs
    ("openai", "https://API.tokener.ai:443/v1/", True),  # same origin, spelled out
    ("openai", "https://api.tokener.ai:8443/v1", False),
    ("openai", "https://other.example/v1", False),
    ("anthropic", "https://api.tokener.ai/v1", False),
])
def test_saved_key_is_bound_to_protocol_and_origin(provider: str, base_url: str, reused: bool) -> None:
    saved = {"provider": "openai", "base_url": "https://api.tokener.ai/v1", "api_key": "sk-gateway"}
    assert (
        api_v2._model_endpoint_identity(provider, base_url) == api_v2._model_endpoint_identity(saved["provider"], saved["base_url"])
    ) is reused


def test_model_settings_report_the_interface_the_agent_uses() -> None:
    saved = {"provider": "azure", "base_url": "https://api.tokener.ai/v1", "model": "claude-sonnet-5-5", "api_key": "sk-gateway",
             "refusal_fallback": True}
    data = client_for(saved_settings(saved)).get("/api/settings/model").json()

    assert data["provider"] == "openai"
    assert data["refusal_fallback"] is False
