from __future__ import annotations

import json
from pathlib import Path
from typing import Protocol, cast

import httpx
import pytest
from fastapi.testclient import TestClient

from casework_admin.app import create_app
from casework_admin.auth import AdminAuthStore, hash_password
from casework_admin.config import (
    AdminConfig,
    InMemoryConfigRepository,
    ModelConfig,
    ProcessingRulesConfig,
)

class _Client(Protocol):
    def get(
        self, url: str, *, headers: dict[str, str] | None = None
    ) -> httpx.Response: ...

    def post(
        self,
        url: str,
        *,
        json: object | None = None,
        headers: dict[str, str] | None = None,
    ) -> httpx.Response: ...

    def put(
        self,
        url: str,
        *,
        json: object,
        headers: dict[str, str] | None = None,
    ) -> httpx.Response: ...


class _Readiness:
    def __init__(self, ready: bool) -> None:
        self.ready = ready

    async def check(self) -> bool:
        return self.ready


def _config() -> AdminConfig:
    return AdminConfig(
        desired_state="paused",
        root_model=ModelConfig(
            provider="openai", model="root", credential_ref="secret/root"
        ),
        rules=ProcessingRulesConfig(
            saas_tag="saas", saas_assignee="saas-support", reply_enabled=False
        ),
    )


def _client() -> _Client:
    repository = InMemoryConfigRepository(initial=_config())
    return cast(_Client, TestClient(create_app(repository=repository)))


def _authenticated_client(tmp_path: Path, *, force_change: bool = False) -> _Client:
    auth_file = tmp_path / "admin_auth.json"
    auth_file.write_text(
        json.dumps(
            {
                "users": {
                    "admin": {
                        "password": hash_password("correct-password"),
                        "force_password_change": force_change,
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    return cast(
        _Client,
        TestClient(
            create_app(
                repository=InMemoryConfigRepository(initial=_config()),
                auth_store=AdminAuthStore(auth_file),
                internal_token="internal-token-with-at-least-thirty-two-characters",
                public_origin="https://admin.example.com",
                session_cookie_path="/",
                secure_cookie=False,
            )
        ),
    )


def test_admin_api_requires_session_and_csrf(tmp_path: Path) -> None:
    client = _authenticated_client(tmp_path)

    assert client.get("/api/config").status_code == 401
    assert (
        client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "correct-password"},
        ).status_code
        == 403
    )
    login = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "correct-password"},
        headers={"Origin": "https://admin.example.com"},
    )

    assert login.status_code == 200
    assert "HttpOnly" in login.headers["set-cookie"]
    assert "SameSite=strict" in login.headers["set-cookie"]
    csrf = login.json()["csrf_token"]
    current = client.get("/api/config")
    update = {
        "expected_revision": current.json()["revision"],
        "config": current.json()["config"],
    }
    assert (
        client.put(
            "/api/config",
            json=update,
            headers={"Origin": "https://admin.example.com"},
        ).status_code
        == 403
    )
    saved = client.put(
        "/api/config",
        json=update,
        headers={
            "Origin": "https://admin.example.com",
            "X-CSRF-Token": csrf,
        },
    )
    assert saved.status_code == 200
    assert saved.json()["actor"] == "admin"


def test_internal_deployment_token_bypasses_browser_session(tmp_path: Path) -> None:
    client = _authenticated_client(tmp_path)
    response = client.get(
        "/api/config",
        headers={
            "Authorization": (
                "Bearer internal-token-with-at-least-thirty-two-characters"
            )
        },
    )

    assert response.status_code == 200


def test_login_rate_limit_returns_retry_after_without_echoing_password(
    tmp_path: Path,
) -> None:
    client = _authenticated_client(tmp_path)
    password = "incorrect-password-must-not-leak"
    responses = [
        client.post(
            "/api/auth/login",
            json={"username": "admin", "password": password},
            headers={"Origin": "https://admin.example.com"},
        )
        for _ in range(6)
    ]

    assert [response.status_code for response in responses] == [
        401,
        401,
        401,
        401,
        401,
        429,
    ]
    assert int(responses[-1].headers["retry-after"]) > 0
    assert all(password not in response.text for response in responses)


def test_forced_password_change_blocks_console_until_completed(tmp_path: Path) -> None:
    client = _authenticated_client(tmp_path, force_change=True)
    login = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "correct-password"},
        headers={"Origin": "https://admin.example.com"},
    )
    csrf = login.json()["csrf_token"]

    assert client.get("/api/config").status_code == 403
    changed = client.post(
        "/api/auth/change-password",
        json={
            "current_password": "correct-password",
            "new_password": "new-correct-password",
        },
        headers={
            "Origin": "https://admin.example.com",
            "X-CSRF-Token": csrf,
        },
    )
    assert changed.status_code == 200
    assert client.get("/api/config").status_code == 401


def test_admin_health() -> None:
    client = _client()

    assert client.get("/healthz").json() == {"status": "ok"}

def test_admin_readiness_fails_closed_when_postgres_is_unavailable() -> None:
    unavailable = cast(
        _Client,
        TestClient(
            create_app(
                repository=InMemoryConfigRepository(initial=_config()),
                readiness=_Readiness(False),
            )
        ),
    )
    available = cast(
        _Client,
        TestClient(
            create_app(
                repository=InMemoryConfigRepository(initial=_config()),
                readiness=_Readiness(True),
            )
        ),
    )

    assert unavailable.get("/healthz").status_code == 200
    assert unavailable.get("/readyz").status_code == 503
    assert available.get("/readyz").json() == {"status": "ready"}


def test_config_update_requires_current_revision() -> None:
    client = _client()
    current = client.get("/api/config").json()
    body = {
        "expected_revision": current["revision"],
        "config": {**current["config"], "desired_state": "running"},
    }

    updated = client.put(
        "/api/config", json=body, headers={"X-Admin-Actor": "operator@example.com"}
    )
    stale = client.put(
        "/api/config", json=body, headers={"X-Admin-Actor": "operator@example.com"}
    )

    assert updated.status_code == 200
    assert updated.json()["config"]["desired_state"] == "running"
    assert updated.json()["actor"] == "operator@example.com"
    assert stale.status_code == 409


def test_config_update_accepts_independent_subagent_limits() -> None:
    client = _client()
    current = client.get("/api/config").json()
    config = {
        **current["config"],
        "subagent_slots": [
            {
                "slot_id": "investigator",
                "enabled": True,
                "provider": "openai",
                "base_url": "https://api.openai.com",
                "model": "gpt-5.6-luna",
                "credential_ref": "secret/child",
                "context_window_tokens": 24_000,
                "max_tool_rounds": 8,
                "max_parallel": 2,
            }
        ],
    }

    response = client.put(
        "/api/config",
        json={"expected_revision": current["revision"], "config": config},
        headers={"X-Admin-Actor": "operator@example.com"},
    )

    assert response.status_code == 200
    assert response.json()["config"]["subagent_slots"] == [
        {
            "slot_id": "investigator",
            "enabled": True,
            "provider": "openai",
            "base_url": "https://api.openai.com",
            "model": "gpt-5.6-luna",
            "credential_ref": "secret/child",
            "context_window_tokens": 24_000,
            "max_tool_rounds": 8,
            "max_parallel": 2,
        }
    ]


def test_admin_image_serves_built_web_console(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<main>Casework console</main>", encoding="utf-8")
    monkeypatch.setenv("ADMIN_WEB_DIST", str(dist))

    client = _client()

    response = client.get("/")
    assert response.status_code == 200
    assert "Casework console" in response.text


def test_admin_image_falls_back_to_spa_entry_for_history_routes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<main>Casework console</main>", encoding="utf-8")
    monkeypatch.setenv("ADMIN_WEB_DIST", str(dist))

    client = _client()

    response = client.get("/harness")

    assert response.status_code == 200
    assert "Casework console" in response.text


def test_admin_image_does_not_turn_unknown_api_requests_into_html(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<main>Casework console</main>", encoding="utf-8")
    monkeypatch.setenv("ADMIN_WEB_DIST", str(dist))

    client = _client()

    response = client.get("/api/unknown")

    assert response.status_code == 404


def test_config_validation_does_not_echo_rejected_credential_material() -> None:
    client = _client()
    current = client.get("/api/config").json()
    secret = "sk-live-should-never-be-returned"

    response = client.put(
        "/api/config",
        json={
            "expected_revision": current["revision"],
            "config": {
                **current["config"],
                "root_model": {
                    **current["config"]["root_model"],
                    "credential_ref": secret,
                },
            },
        },
        headers={"X-Admin-Actor": "operator@example.com"},
    )

    assert response.status_code == 422
    assert secret not in response.text
