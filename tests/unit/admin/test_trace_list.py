from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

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


def _question(message: str = "", email: str = "") -> dict[str, Any]:
    return {"active_question": {"customer_message": message, "requester_email": email}}


async def _list(admin_db: AdminDb, **params: Any) -> list[dict[str, Any]]:
    async with await admin_db.client() as client:
        response = await client.get("/api/traces", params=params)
    assert response.status_code == 200
    return response.json()["items"]


@pytest.mark.asyncio
async def test_search_matches_partial_ticket_id(admin_db: AdminDb) -> None:
    await admin_db.seed_job(ticket_id=3726, job_id="job-a", created_at=CREATED)
    await admin_db.seed_job(ticket_id=4100, job_id="job-b", created_at=CREATED)
    items = await _list(admin_db, query="372")
    assert [i["ticket_id"] for i in items] == [3726]


@pytest.mark.asyncio
async def test_search_matches_job_id_message_and_is_case_insensitive(admin_db: AdminDb) -> None:
    await admin_db.seed_job(ticket_id=1, job_id="Job-ALPHA", created_at=CREATED)
    await admin_db.seed_job(
        ticket_id=2, job_id="job-b", created_at=CREATED, run=_question("My Workflow is BROKEN"),
    )
    await admin_db.seed_job(ticket_id=3, job_id="job-c", created_at=CREATED)
    assert [i["ticket_id"] for i in await _list(admin_db, query="alpha")] == [1]
    assert [i["ticket_id"] for i in await _list(admin_db, query="workflow is broken")] == [2]


@pytest.mark.asyncio
async def test_search_matches_email_fragment_and_ignores_empty_email(admin_db: AdminDb) -> None:
    await admin_db.seed_job(
        ticket_id=1, job_id="job-a", created_at=CREATED, run=_question("hello", "Dana@Example.com"),
    )
    await admin_db.seed_job(ticket_id=2, job_id="job-b", created_at=CREATED, run=_question("hi", ""))
    await admin_db.seed_job(ticket_id=3, job_id="job-c", created_at=CREATED)
    assert [i["ticket_id"] for i in await _list(admin_db, query="example.COM")] == [1]
    assert await _list(admin_db, query="zzz") == []


@pytest.mark.asyncio
async def test_search_treats_like_wildcards_literally(admin_db: AdminDb) -> None:
    await admin_db.seed_job(ticket_id=1, job_id="job-a", created_at=CREATED, run=_question("it costs 50% more"))
    await admin_db.seed_job(ticket_id=2, job_id="job-b", created_at=CREATED, run=_question("plain text"))
    await admin_db.seed_job(ticket_id=3, job_id="job-c", created_at=CREATED, run=_question("snake_case name"))
    await admin_db.seed_job(ticket_id=4, job_id="job-d", created_at=CREATED, run=_question(r"path C:\temp"))
    assert [i["ticket_id"] for i in await _list(admin_db, query="%")] == [1]
    assert [i["ticket_id"] for i in await _list(admin_db, query="_")] == [3]
    assert [i["ticket_id"] for i in await _list(admin_db, query="\\")] == [4]


@pytest.mark.asyncio
async def test_search_runs_before_the_200_row_limit(admin_db: AdminDb) -> None:
    await admin_db.seed_job(ticket_id=7, job_id="old-needle", created_at=CREATED)
    for n in range(205):
        await admin_db.seed_job(
            ticket_id=1000 + n, job_id=f"job-{n}", created_at=CREATED + timedelta(minutes=n + 1),
        )
    items = await _list(admin_db, query="old-needle")
    assert [i["job_id"] for i in items] == ["old-needle"]


@pytest.mark.asyncio
async def test_running_filter_covers_all_in_progress_states_but_not_queued(admin_db: AdminDb) -> None:
    statuses = ["queued", "claimed", "sandbox_creating", "running", "finalizing", "completed", "failed", "cancelled"]
    for n, status in enumerate(statuses):
        await admin_db.seed_job(ticket_id=n + 1, job_id=f"job-{status}", status=status, created_at=CREATED)
    running = await _list(admin_db, status="running")
    assert sorted(i["status"] for i in running) == ["claimed", "finalizing", "running", "sandbox_creating"]
    for exact in ("queued", "completed", "failed", "cancelled"):
        assert [i["status"] for i in await _list(admin_db, status=exact)] == [exact]
    assert len(await _list(admin_db, status="all")) == len(statuses)
    assert len(await _list(admin_db, status="")) == len(statuses)


@pytest.mark.asyncio
async def test_days_excludes_older_runs(admin_db: AdminDb) -> None:
    now = datetime.now(UTC)
    await admin_db.seed_job(ticket_id=1, job_id="job-old", created_at=now - timedelta(days=10))
    await admin_db.seed_job(ticket_id=2, job_id="job-today", created_at=now - timedelta(minutes=5))
    assert [i["job_id"] for i in await _list(admin_db, days=7)] == ["job-today"]
    assert {i["job_id"] for i in await _list(admin_db, days=30)} == {"job-old", "job-today"}
    assert {i["job_id"] for i in await _list(admin_db)} == {"job-old", "job-today"}


@pytest.mark.asyncio
async def test_days_must_be_positive(admin_db: AdminDb) -> None:
    async with await admin_db.client() as client:
        assert (await client.get("/api/traces", params={"days": 0})).status_code == 422


@pytest.mark.asyncio
async def test_list_does_not_invent_customer_message(admin_db: AdminDb) -> None:
    for n, status in enumerate(["cancelled", "completed", "queued"]):
        await admin_db.seed_job(ticket_id=n + 1, job_id=f"job-{n}", status=status, created_at=CREATED)
    items = await _list(admin_db)
    assert [i["customer_message"] for i in items] == ["", "", ""]


@pytest.mark.asyncio
async def test_list_reports_end_reason_and_duration(admin_db: AdminDb) -> None:
    def run(seconds: int, **extra: Any) -> dict[str, Any]:
        return {"started_at": CREATED, "finished_at": CREATED + timedelta(seconds=seconds), **extra}

    await admin_db.seed_job(
        ticket_id=1, job_id="job-outcome", status="failed", created_at=CREATED,
        run=run(75, outcome={"error": "model_timeout"}),
    )
    await admin_db.seed_job(ticket_id=2, job_id="job-dead", status="failed", created_at=CREATED, run=run(5))
    await admin_db.seed_job(ticket_id=3, job_id="job-ok", status="completed", created_at=CREATED, run=run(12))
    await admin_db.seed_job(ticket_id=4, job_id="job-open", status="running", created_at=CREATED)
    async with admin_db.transaction() as gateway:
        await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id == "job-dead").values(
            dead_letter_reason="human_request",
        ))
    by_job = {i["job_id"]: i for i in await _list(admin_db)}
    assert by_job["job-outcome"]["end_reason"] == "model_timeout"
    assert by_job["job-outcome"]["duration_ms"] == 75_000
    assert by_job["job-dead"]["end_reason"] == "human_request"
    assert by_job["job-dead"]["duration_ms"] == 5_000
    assert by_job["job-ok"]["end_reason"] is None
    assert by_job["job-ok"]["duration_ms"] == 12_000
    assert by_job["job-open"]["end_reason"] is None
    assert by_job["job-open"]["duration_ms"] is None


@pytest.mark.asyncio
async def test_list_duration_is_the_runs_processing_time_not_the_jobs_age(admin_db: AdminDb) -> None:
    started = CREATED + timedelta(hours=3)
    await admin_db.seed_job(
        ticket_id=1, job_id="job-late", status="completed", created_at=CREATED,
        run={"started_at": started, "finished_at": started + timedelta(seconds=30)},
    )
    # A run that never started (or a skipped queued job) has no processing time, whatever the job's times say.
    await admin_db.seed_job(ticket_id=2, job_id="job-unstarted", status="completed", created_at=CREATED, run={})
    await admin_db.seed_job(ticket_id=3, job_id="job-skipped", status="cancelled", created_at=CREATED)
    async with admin_db.transaction() as gateway:
        await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id.in_(["job-unstarted", "job-skipped"])).values(
            finished_at=CREATED + timedelta(hours=5),
        ))
    by_job = {i["job_id"]: i for i in await _list(admin_db)}
    assert by_job["job-late"]["duration_ms"] == 30_000
    assert by_job["job-unstarted"]["duration_ms"] is None
    assert by_job["job-skipped"]["duration_ms"] is None


@pytest.mark.asyncio
async def test_live_logs_report_unavailable_when_docker_is_unreachable(
    admin_db: AdminDb, monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    monkeypatch.setattr(api_v2, "_DOCKER_SOCKET", tmp_path / "missing.sock")
    await admin_db.seed_job(ticket_id=1, job_id="job-a", created_at=CREATED)
    async with await admin_db.client() as client:
        response = await client.get("/api/logs/live")
    assert response.status_code == 200
    assert response.json() == {"lines": [], "total": 0, "available": False}


@pytest.mark.asyncio
async def test_list_duration_is_the_latest_attempts_time_and_absent_while_requeued(admin_db: AdminDb) -> None:
    # started_at keeps the first attempt's start; total_duration_ms is the latest attempt's own time.
    first_start = CREATED + timedelta(hours=1)
    await admin_db.seed_job(
        ticket_id=1, job_id="job-retried", status="completed", created_at=CREATED,
        run={"started_at": first_start, "finished_at": first_start + timedelta(hours=4),
             "outcome": {"total_duration_ms": 30_000}},
    )
    # Re-queued by a retry: the run record still describes the previous attempt.
    await admin_db.seed_job(
        ticket_id=2, job_id="job-requeued", status="completed", created_at=CREATED,
        run={"started_at": first_start, "finished_at": first_start + timedelta(seconds=40),
             "outcome": {"total_duration_ms": 40_000}},
    )
    async with admin_db.transaction() as gateway:
        await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id == "job-requeued").values(
            status="queued", finished_at=None,
        ))
    by_job = {i["job_id"]: i for i in await _list(admin_db)}
    assert by_job["job-retried"]["duration_ms"] == 30_000
    assert by_job["job-requeued"]["duration_ms"] is None

