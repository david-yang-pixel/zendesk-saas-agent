from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import update

from casework_admin import api_v2
from casework_persistence.models import CaseJobRow

if TYPE_CHECKING:
    from conftest import AdminDb

CREATED = datetime(2026, 9, 1, 8, 0, tzinfo=UTC)


@pytest.fixture(autouse=True)
def _no_zendesk(monkeypatch: pytest.MonkeyPatch) -> None:
    async def empty(_ticket_id: int) -> dict[str, str]:
        return {"subject": "", "message": "", "email": ""}

    monkeypatch.setattr(api_v2, "_credential_value", lambda _name: "")
    monkeypatch.setattr(api_v2, "_fetch_zendesk_ticket_meta", empty)


@pytest.mark.asyncio
async def test_trace_detail_returns_rounds_steps_and_duration(admin_db: AdminDb) -> None:
    await admin_db.seed_job(
        ticket_id=3726, job_id="job-1", created_at=CREATED,
        run={
            "started_at": CREATED,
            "finished_at": CREATED + timedelta(seconds=75),
            "active_question": {"customer_message": "Help me"},
            "tool_call_records": [
                {"type": "thinking", "thinking": "plan"},
                {"type": "tool_call", "toolCallId": "call-a", "toolName": "execute_action",
                 "arguments": {"q": 1}, "result": "ok", "status": "succeeded"},
                {"type": "tool_call", "toolCallId": "call-b", "toolName": "execute_action",
                 "arguments": {}, "result": "ok"},
                {"type": "answer", "text": "Final reply"},
            ],
            "outcome": {"final_reply": "Final reply", "rounds": [
                {"round": 1, "durationMs": 8200, "toolCallCount": 1, "toolCalls": [
                    {"toolCallId": "call-a", "toolName": "zendesk.get_ticket", "status": "succeeded", "durationMs": 1800},
                ]},
                {"round": 2, "durationMs": 900, "toolCallCount": 1, "toolCalls": [
                    {"toolCallId": "call-b", "toolName": "docs.search", "status": "failed", "durationMs": None},
                ]},
            ]},
        },
    )
    async with await admin_db.client() as client:
        response = await client.get("/api/traces/3726", params={"job_id": "job-1"})
    assert response.status_code == 200
    body = response.json()
    assert body["duration_ms"] == 75_000
    assert [r["round"] for r in body["rounds"]] == [1, 2]
    assert body["rounds"][0]["tool_calls"][0] == {
        "call_id": "call-a", "tool_name": "zendesk.get_ticket", "status": "succeeded", "duration_ms": 1800,
    }
    steps = body["steps"]
    assert [(s["type"], s["round"]) for s in steps] == [("thinking", 1), ("tool_call", 1), ("tool_call", 2)]
    assert [s.get("display_name") for s in steps[1:]] == ["zendesk.get_ticket", "docs.search"]
    assert [s.get("duration_ms") for s in steps[1:]] == [1800, None]
    assert [s.get("status") for s in steps[1:]] == ["succeeded", "failed"]
    assert body["final_reply"] == "Final reply"


@pytest.mark.asyncio
async def test_trace_detail_duration_is_the_runs_processing_time_not_the_jobs_age(admin_db: AdminDb) -> None:
    # A retried job keeps its original created_at; the run started three hours later.
    started = CREATED + timedelta(hours=3)
    await admin_db.seed_job(
        ticket_id=3726, job_id="job-1", created_at=CREATED,
        run={"started_at": started, "finished_at": started + timedelta(seconds=30)},
    )
    async with admin_db.transaction() as gateway:
        await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id == "job-1").values(
            finished_at=started + timedelta(seconds=31),
        ))
    async with await admin_db.client() as client:
        body = (await client.get("/api/traces/3726", params={"job_id": "job-1"})).json()
    assert body["duration_ms"] == 30_000


@pytest.mark.asyncio
async def test_trace_detail_duration_counts_up_to_now_when_the_run_has_no_finish_time(admin_db: AdminDb) -> None:
    started = datetime.now(UTC) - timedelta(seconds=90)
    await admin_db.seed_job(ticket_id=3726, job_id="job-1", status="failed", created_at=CREATED, run={"started_at": started})
    async with await admin_db.client() as client:
        body = (await client.get("/api/traces/3726", params={"job_id": "job-1"})).json()
    assert 89_000 <= body["duration_ms"] < 120_000


@pytest.mark.asyncio
async def test_trace_detail_duration_is_null_without_a_started_run(admin_db: AdminDb) -> None:
    # A skipped queued job never ran, even though the job itself has a finish time.
    await admin_db.seed_job(ticket_id=3726, job_id="job-1", status="cancelled", created_at=CREATED)
    await admin_db.seed_job(ticket_id=3727, job_id="job-2", status="completed", created_at=CREATED, run={})
    async with admin_db.transaction() as gateway:
        await gateway.execute(update(CaseJobRow).values(finished_at=CREATED + timedelta(hours=1)))
    async with await admin_db.client() as client:
        skipped = (await client.get("/api/traces/3726", params={"job_id": "job-1"})).json()
        unstarted = (await client.get("/api/traces/3727", params={"job_id": "job-2"})).json()
    assert skipped["duration_ms"] is None
    assert unstarted["duration_ms"] is None


@pytest.mark.asyncio
async def test_trace_detail_duration_is_null_while_unfinished(admin_db: AdminDb) -> None:
    await admin_db.seed_job(ticket_id=3726, job_id="job-1", status="queued", created_at=CREATED)
    async with await admin_db.client() as client:
        body = (await client.get("/api/traces/3726", params={"job_id": "job-1"})).json()
    assert body["duration_ms"] is None
    assert body["rounds"] is None


@pytest.mark.asyncio
async def test_trace_detail_does_not_invent_thinking_or_customer_message(admin_db: AdminDb) -> None:
    await admin_db.seed_job(
        ticket_id=3726, job_id="job-1",
        run={
            "active_question": {}, "tool_call_records": [],
            "outcome": {"final_reply": "A reply the agent wrote"},
        },
    )
    async with await admin_db.client() as client:
        response = await client.get("/api/traces/3726", params={"job_id": "job-1"})
    assert response.status_code == 200
    body = response.json()
    assert body["final_reply"] == "A reply the agent wrote"
    assert body["steps"] == []
    assert body["customer_message"] == ""


@pytest.mark.asyncio
async def test_trace_detail_reports_null_rounds_for_malformed_telemetry(admin_db: AdminDb) -> None:
    await admin_db.seed_job(
        ticket_id=3726, job_id="job-1",
        run={
            "tool_call_records": [{"type": "tool_call", "toolCallId": "call-a", "toolName": "docs.search"}],
            "outcome": {"rounds": "bad"},
        },
    )
    async with await admin_db.client() as client:
        response = await client.get("/api/traces/3726", params={"job_id": "job-1"})
    assert response.status_code == 200
    body = response.json()
    assert body["rounds"] is None
    assert [s["round"] for s in body["steps"]] == [None]


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", [
    {"final_reply": {"text": "legacy"}},
    {"internal_draft": ["legacy"]},
    {"answer": 42},
])
async def test_trace_detail_tolerates_non_string_reply_fields(admin_db: AdminDb, outcome: dict[str, object]) -> None:
    await admin_db.seed_job(
        ticket_id=3727, job_id="job-legacy", created_at=CREATED,
        run={"tool_call_records": [{"type": "answer", "text": "Draft"}], "outcome": outcome},
    )
    async with await admin_db.client() as client:
        response = await client.get("/api/traces/3727", params={"job_id": "job-legacy"})
    assert response.status_code == 200
    assert response.json()["final_reply"] == ""


@pytest.mark.asyncio
@pytest.mark.parametrize(("status", "expected"), [("completed", 30_000), ("queued", None), ("running", None)])
async def test_trace_detail_duration_is_the_latest_attempts_time_and_absent_while_in_progress(
    admin_db: AdminDb, status: str, expected: int | None,
) -> None:
    first_start = CREATED + timedelta(hours=1)
    await admin_db.seed_job(
        ticket_id=3726, job_id="job-1", status="completed", created_at=CREATED,
        run={"started_at": first_start, "finished_at": first_start + timedelta(hours=4),
             "outcome": {"total_duration_ms": 30_000}},
    )
    # A retry re-queues the same job; its run record still describes the earlier attempt.
    async with admin_db.transaction() as gateway:
        await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id == "job-1").values(status=status))
    async with await admin_db.client() as client:
        body = (await client.get("/api/traces/3726", params={"job_id": "job-1"})).json()
    assert body["duration_ms"] == expected

