from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from casework_ingress.postgres_admission import PostgresAdmission, postgres_transaction_scope
from casework_persistence.models import (
    CaseJobRow,
    EventRecord,
    TicketState,
)
from casework_persistence.repositories import (
    ConfigRevisionConflict,
    ConfigRevisionRepository,
    ConfigSnapshot,
    EventRepository,
    HumanCancelRepository,
    JobRepository,
)
from tests.unit.ingress.test_postgres_admission import CONFIG as ADMISSION_CONFIG
from tests.unit.ingress.test_postgres_admission import _event, _operator_mention

NOW = datetime(2026, 9, 1, tzinfo=UTC)
CONFIG = ConfigSnapshot(
    config_revision="cfg-1",
    root_model_config_id="root-1",
    child_model_config_ids=("logs-1", "db-1"),
    model_digest="sha256:model",
    skill_digest="sha256:skills",
    tool_digest="sha256:tools",
)


async def _seed_job(
    sessions: async_sessionmaker[AsyncSession],
    *,
    event_id: str,
    ticket_id: int,
    job_id: str,
    available_at: datetime = NOW,
) -> None:
    async with sessions() as session, session.begin():
        await EventRepository(session).record(
            event_id=event_id,
            ticket_id=ticket_id,
            occurred_at=available_at,
            source="zendesk",
            customer_origin="customer",
        )
        await JobRepository(session).enqueue(
            ticket_id=ticket_id,
            event_id=event_id,
            config=CONFIG,
            job_id=job_id,
            available_at=available_at,
            created_at=available_at,
        )


async def _rows(
    sessions: async_sessionmaker[AsyncSession], model: type[object]
) -> list[object]:
    async with sessions() as session:
        result = await session.execute(select(model))
        return list(result.scalars().all())


@pytest.mark.asyncio
async def test_atomic_event_to_job_rolls_back_together(
    postgres_sessions: async_sessionmaker[AsyncSession],
) -> None:
    with pytest.raises(RuntimeError, match="rollback admission"):
        async with postgres_sessions() as session, session.begin():
            await EventRepository(session).record(
                event_id="evt-rollback",
                ticket_id=4100,
                occurred_at=NOW,
                source="zendesk",
                customer_origin="customer",
            )
            await JobRepository(session).enqueue(
                ticket_id=4100,
                event_id="evt-rollback",
                config=CONFIG,
                job_id="job-rollback",
                available_at=NOW,
            )
            raise RuntimeError("rollback admission")

    assert await _rows(postgres_sessions, EventRecord) == []
    assert await _rows(postgres_sessions, CaseJobRow) == []
    assert await _rows(postgres_sessions, TicketState) == []


@pytest.mark.asyncio
async def test_human_cancels_queued_job_and_preserves_trigger(
    postgres_sessions: async_sessionmaker[AsyncSession],
) -> None:
    async with postgres_sessions() as session, session.begin():
        await EventRepository(session).record(
            event_id="evt-snapshot",
            ticket_id=4106,
            occurred_at=NOW,
            source="zendesk",
            customer_origin="customer",
        )
        await JobRepository(session).enqueue(
            ticket_id=4106,
            event_id="evt-snapshot",
            expected_event_id="messaging:evt-snapshot",
            config=CONFIG,
            job_id="job-snapshot",
            available_at=NOW,
            created_at=NOW,
        )
        await HumanCancelRepository(session).apply(
            event_id="evt-human-snapshot",
            ticket_id=4106,
            occurred_at=NOW + timedelta(seconds=1),
            reason="human",
        )

    async with postgres_sessions() as session:
        cancelled = await session.get(CaseJobRow, "job-snapshot")
        assert cancelled is not None
        assert cancelled.expected_event_id == "messaging:evt-snapshot"
        assert cancelled.status == "cancelled"


@pytest.mark.asyncio
async def test_running_job_accepts_one_coalescing_queued_successor(
    postgres_sessions: async_sessionmaker[AsyncSession],
) -> None:
    await _seed_job(
        postgres_sessions,
        event_id="evt-running",
        ticket_id=4107,
        job_id="job-running",
    )
    async with postgres_sessions() as session, session.begin():
        await session.execute(update(CaseJobRow).values(status="running"))
    async with postgres_sessions() as session, session.begin():
        events = EventRepository(session)
        jobs = JobRepository(session)
        for offset, event_id in enumerate(("evt-next", "evt-latest"), start=1):
            occurred_at = NOW + timedelta(seconds=offset)
            await events.record(
                event_id=event_id,
                ticket_id=4107,
                occurred_at=occurred_at,
                source="zendesk",
                customer_origin="customer",
            )
            result = await jobs.enqueue(
                ticket_id=4107,
                event_id=event_id,
                expected_event_id=f"messaging:{event_id}",
                config=CONFIG,
                job_id=f"job-{event_id}",
                available_at=occurred_at,
            )
            assert result.accepted

    async with postgres_sessions() as session:
        rows = list(
            (
                await session.execute(
                    select(CaseJobRow)
                    .where(CaseJobRow.ticket_id == 4107)
                    .order_by(CaseJobRow.created_at)
                )
            )
            .scalars()
            .all()
        )
    assert len(rows) == 2
    queued = next(row for row in rows if row.status == "queued")
    assert queued.event_id == "evt-next"
    assert queued.expected_event_id == "messaging:evt-latest"
    assert queued.attempts == 0


@pytest.mark.asyncio
async def test_postgres_config_compare_and_swap_allows_one_concurrent_writer(
    postgres_sessions: async_sessionmaker[AsyncSession],
) -> None:
    async with postgres_sessions() as session, session.begin():
        await ConfigRevisionRepository(session).bootstrap(
            revision="cfg-bootstrap", config={"version": 1}, actor="bootstrap"
        )

    async def append(revision: str) -> str:
        try:
            async with postgres_sessions() as session, session.begin():
                await ConfigRevisionRepository(session).append(
                    expected_revision="cfg-bootstrap",
                    revision=revision,
                    config={"version": revision},
                    actor=revision,
                )
            return "success"
        except ConfigRevisionConflict:
            return "conflict"

    results = await asyncio.gather(append("cfg-a"), append("cfg-b"))
    assert sorted(results) == ["conflict", "success"]
    async with postgres_sessions() as session:
        current = await ConfigRevisionRepository(session).current()
    assert current.revision in {"cfg-a", "cfg-b"}


@pytest.mark.asyncio
async def test_postgres_human_cancel_advances_generation_and_cancels_running_job(
    postgres_sessions: async_sessionmaker[AsyncSession],
) -> None:
    await _seed_job(
        postgres_sessions,
        event_id="evt-human-job",
        ticket_id=4104,
        job_id="job-human",
    )
    async with postgres_sessions() as session, session.begin():
        await session.execute(update(CaseJobRow).values(status="running"))
    async with postgres_sessions() as session, session.begin():
        result = await HumanCancelRepository(session).apply(
            event_id="evt-human-cancel",
            ticket_id=4104,
            occurred_at=NOW + timedelta(seconds=1),
            reason="human",
        )
        assert result.generation == 2
        assert result.cancelled_jobs == 1

    async with postgres_sessions() as session, session.begin():
        job = (await session.execute(select(CaseJobRow))).scalar_one()
        state = (await session.execute(select(TicketState))).scalar_one()
        assert job.status == "cancelled"
        assert state.generation == 2

    await _seed_job(
        postgres_sessions,
        event_id="evt-human-new",
        ticket_id=4104,
        job_id="job-human-new",
    )
    async with postgres_sessions() as session:
        row = (
            await session.execute(
                select(CaseJobRow).where(CaseJobRow.job_id == "job-human-new")
            )
        ).scalar_one()
        assert row.generation == 2


@pytest.mark.asyncio
async def test_concurrent_resume_and_newer_takeover_are_ordered_by_provider_time(postgres_sessions):
    async with postgres_sessions() as session, session.begin():
        await ConfigRevisionRepository(session).bootstrap(revision="cfg-1", config=ADMISSION_CONFIG, actor="test")
    admission = PostgresAdmission(transaction_scope=postgres_transaction_scope(postgres_sessions))
    oldest = NOW + timedelta(seconds=1)
    resumed = NOW + timedelta(seconds=2)
    later_resume = NOW + timedelta(seconds=3)
    newest = NOW + timedelta(seconds=4)
    receipt = NOW + timedelta(seconds=5)

    assert (await admission.admit(_event(event_id="old-request", message="human", occurred_at=oldest))).action == "cancel"
    resume = _operator_mention("resume", occurred_at=resumed, received_at=receipt, comment_id="1234")
    equivalent = _operator_mention("resume-redelivered", occurred_at=resumed, received_at=receipt, comment_id="1234")
    responses = await asyncio.gather(admission.admit(resume), admission.admit(equivalent))
    assert sorted(response.action for response in responses) == ["duplicate", "enqueue"]

    older_note = _operator_mention("older-note", occurred_at=later_resume, received_at=receipt, comment_id="1235")
    new_request = _event(event_id="new-request", message="human", occurred_at=newest, received_at=receipt)
    note, request = await asyncio.gather(admission.admit(older_note), admission.admit(new_request))
    assert note.action in {"enqueue", "ignore"}
    assert request.action == "cancel"
    async with postgres_sessions() as session:
        state = (await session.execute(select(TicketState))).scalar_one()
        assert state.human_cancelled_at == newest
        assert (state.human_resumed_at, state.human_resume_cursor) == (
            (later_resume, "mention:1235") if note.action == "enqueue" else (resumed, "mention:1234")
        )
