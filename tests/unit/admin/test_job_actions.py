from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import delete, select, update

from casework_persistence.models import CaseJobRow, EventRecord, HumanHandoffRow, TicketState

if TYPE_CHECKING:
    from conftest import AdminDb

CREATED = datetime(2026, 9, 1, 8, 0, tzinfo=UTC)


async def _job(admin_db: AdminDb, job_id: str) -> CaseJobRow:
    async with admin_db.transaction() as gateway:
        return (await gateway.execute(select(CaseJobRow).where(CaseJobRow.job_id == job_id))).scalar_one()


async def _ticket_state(admin_db: AdminDb, ticket_id: int) -> TicketState | None:
    async with admin_db.transaction() as gateway:
        return (await gateway.execute(select(TicketState).where(TicketState.ticket_id == ticket_id))).scalar_one_or_none()


async def _handoffs(admin_db: AdminDb, ticket_id: int) -> list[HumanHandoffRow]:
    async with admin_db.transaction() as gateway:
        return list((await gateway.execute(
            select(HumanHandoffRow).where(HumanHandoffRow.ticket_id == ticket_id)
        )).scalars())


async def _leased(admin_db: AdminDb, job_id: str, status: str) -> None:
    """Seed a job in ``status`` that still carries lease fields."""
    await admin_db.seed_job(ticket_id=3726, job_id=job_id, status=status, created_at=CREATED)
    async with admin_db.transaction() as gateway:
        await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id == job_id).values(
            lease_owner="worker-1", lease_expires_at=CREATED + timedelta(minutes=5),
        ))


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["queued", "failed"])
async def test_skip_cancels_a_queued_or_failed_job(admin_db: AdminDb, status: str) -> None:
    await _leased(admin_db, "job-1", status)
    async with await admin_db.client() as client:
        response = await client.post("/api/traces/job-1/skip")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "job_id": "job-1", "message": "Job skipped"}
    job = await _job(admin_db, "job-1")
    assert job.status == "cancelled"
    assert job.dead_letter_reason == "skipped_by_operator"
    assert job.finished_at is not None
    assert job.lease_owner is None
    assert job.lease_expires_at is None


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["running", "completed", "cancelled"])
async def test_skip_refuses_other_states(admin_db: AdminDb, status: str) -> None:
    await admin_db.seed_job(ticket_id=3726, job_id="job-1", status=status, created_at=CREATED)
    async with await admin_db.client() as client:
        response = await client.post("/api/traces/job-1/skip")
    assert response.status_code == 409
    assert (await _job(admin_db, "job-1")).status == status


@pytest.mark.asyncio
async def test_skip_unknown_job_is_404(admin_db: AdminDb) -> None:
    async with await admin_db.client() as client:
        response = await client.post("/api/traces/nope/skip")
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_skip_leaves_other_jobs_of_the_ticket_alone(admin_db: AdminDb) -> None:
    # Seed the failed job first: enqueueing coalesces into an existing queued job.
    await admin_db.seed_job(ticket_id=3726, job_id="job-2", status="failed", created_at=CREATED)
    await admin_db.seed_job(ticket_id=3726, job_id="job-1", status="queued", created_at=CREATED + timedelta(minutes=1))
    async with await admin_db.client() as client:
        # The ticket id is not a job id: it must not match anything.
        by_ticket = await client.post("/api/traces/3726/skip")
        assert by_ticket.status_code == 404
        assert (await client.post("/api/traces/job-1/skip")).status_code == 200
    assert (await _job(admin_db, "job-1")).status == "cancelled"
    other = await _job(admin_db, "job-2")
    assert other.status == "failed"
    assert other.dead_letter_reason is None
    assert other.finished_at is None


@pytest.mark.asyncio
async def test_escalate_records_takeover_event_and_handoff(admin_db: AdminDb) -> None:
    await admin_db.seed_job(ticket_id=3726, job_id="job-1", status="completed", created_at=CREATED)
    async with await admin_db.client() as client:
        response = await client.post("/api/traces/job-1/escalate")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "ticket_id": 3726, "message": "Job escalated to human successfully"}
    state = await _ticket_state(admin_db, 3726)
    assert state is not None and state.human_cancelled_at is not None
    handoff, = await _handoffs(admin_db, 3726)
    assert re.fullmatch(r"handoff:operator:job-1:[0-9a-f]{8}", handoff.handoff_id)
    async with admin_db.transaction() as gateway:
        event = (await gateway.execute(select(EventRecord).where(
            EventRecord.event_id == handoff.handoff_id
        ))).scalar_one()
    assert event.ticket_id == 3726
    assert event.source == "admin"
    assert event.customer_origin == "internal"
    assert event.event_type == "human.handoff_requested_by_operator"
    assert event.payload == {"job_id": "job-1", "actor": "local-admin"}
    assert handoff.acknowledge is False
    assert handoff.customer_message is None
    assert handoff.status == "pending"
    assert handoff.attempts == 0
    # A finished job is left as it was.
    assert (await _job(admin_db, "job-1")).status == "completed"


@pytest.mark.asyncio
async def test_escalate_cancels_a_queued_job_but_not_a_running_one(admin_db: AdminDb) -> None:
    await _leased(admin_db, "job-q", "queued")
    await admin_db.seed_job(ticket_id=3727, job_id="job-r", status="running", created_at=CREATED)
    async with await admin_db.client() as client:
        assert (await client.post("/api/traces/job-q/escalate")).status_code == 200
        assert (await client.post("/api/traces/job-r/escalate")).status_code == 200
    queued = await _job(admin_db, "job-q")
    assert queued.status == "cancelled"
    assert queued.dead_letter_reason == "escalated_by_operator"
    assert queued.finished_at is not None
    assert queued.lease_owner is None
    running = await _job(admin_db, "job-r")
    assert running.status == "running"
    assert running.dead_letter_reason is None
    # The running job's ticket is still handed over: the worker aborts it itself.
    state = await _ticket_state(admin_db, 3727)
    assert state is not None and state.human_cancelled_at is not None


@pytest.mark.asyncio
async def test_escalate_twice_records_one_handoff(admin_db: AdminDb) -> None:
    # Seed the failed job first: enqueueing coalesces into an existing queued job.
    await admin_db.seed_job(ticket_id=3726, job_id="job-2", status="failed", created_at=CREATED)
    await admin_db.seed_job(ticket_id=3726, job_id="job-1", status="queued", created_at=CREATED + timedelta(minutes=1))
    async with await admin_db.client() as client:
        first = await client.post("/api/traces/job-1/escalate")
        taken_at = (await _ticket_state(admin_db, 3726)).human_cancelled_at  # type: ignore[union-attr]
        second = await client.post("/api/traces/job-2/escalate")
    assert first.status_code == 200
    assert second.status_code == 200
    assert second.json() == {"ok": True, "ticket_id": 3726, "message": "Ticket already under human control"}
    assert len(await _handoffs(admin_db, 3726)) == 1
    assert (await _ticket_state(admin_db, 3726)).human_cancelled_at == taken_at  # type: ignore[union-attr]
    async with admin_db.transaction() as gateway:
        events = (await gateway.execute(select(EventRecord.event_id).where(
            EventRecord.event_type == "human.handoff_requested_by_operator"
        ))).scalars().all()
    assert len(events) == 1
    assert re.fullmatch(r"handoff:operator:job-1:[0-9a-f]{8}", events[0])
    # The repeat call writes nothing, including to the second job.
    assert (await _job(admin_db, "job-2")).status == "failed"


@pytest.mark.asyncio
async def test_escalate_again_after_the_takeover_was_lifted_adds_a_second_handoff(admin_db: AdminDb) -> None:
    await admin_db.seed_job(ticket_id=3726, job_id="job-1", status="completed", created_at=CREATED)
    async with await admin_db.client() as client:
        first = await client.post("/api/traces/job-1/escalate")
        async with admin_db.transaction() as gateway:
            await gateway.execute(update(TicketState).where(TicketState.ticket_id == 3726).values(human_cancelled_at=None))
        second = await client.post("/api/traces/job-1/escalate")
    assert first.status_code == 200
    assert second.status_code == 200
    assert second.json()["message"] == "Job escalated to human successfully"
    handoffs = await _handoffs(admin_db, 3726)
    assert len(handoffs) == 2
    ids = {handoff.handoff_id for handoff in handoffs}
    assert len(ids) == 2
    assert all(re.fullmatch(r"handoff:operator:job-1:[0-9a-f]{8}", handoff_id) for handoff_id in ids)
    state = await _ticket_state(admin_db, 3726)
    assert state is not None and state.human_cancelled_at is not None


@pytest.mark.asyncio
async def test_escalate_creates_missing_ticket_state(admin_db: AdminDb) -> None:
    await admin_db.seed_job(ticket_id=3726, job_id="job-1", status="queued", created_at=CREATED)
    async with admin_db.transaction() as gateway:
        await gateway.execute(delete(TicketState).where(TicketState.ticket_id == 3726))
    assert await _ticket_state(admin_db, 3726) is None
    async with await admin_db.client() as client:
        response = await client.post("/api/traces/job-1/escalate")
    assert response.status_code == 200
    state = await _ticket_state(admin_db, 3726)
    assert state is not None and state.human_cancelled_at is not None
    assert len(await _handoffs(admin_db, 3726)) == 1


@pytest.mark.asyncio
async def test_escalate_unknown_job_is_404(admin_db: AdminDb) -> None:
    async with await admin_db.client() as client:
        response = await client.post("/api/traces/nope/escalate")
        by_ticket = await client.post("/api/traces/3726/escalate")
    assert response.status_code == 404
    assert by_ticket.status_code == 404
