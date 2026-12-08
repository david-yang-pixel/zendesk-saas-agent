"""PostgreSQL-backed, evidence-honest Admin console read models."""

from __future__ import annotations

from collections.abc import AsyncGenerator, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from datetime import UTC, datetime
from typing import cast

from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from casework_admin.read_models import TicketCoverage
from casework_persistence.models import CaseJobRow, RunRecordRow, TicketState
from casework_persistence.repositories import SessionPort

TransactionScope = Callable[[], AbstractAsyncContextManager[SessionPort]]


def postgres_read_transaction_scope(
    sessions: async_sessionmaker[AsyncSession],
) -> TransactionScope:
    @asynccontextmanager
    async def scope() -> AsyncGenerator[SessionPort, None]:
        async with sessions() as session, session.begin():
            yield cast(SessionPort, session)

    return scope


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def select_runs_with_ticket_state() -> Select[tuple[CaseJobRow, RunRecordRow, TicketState]]:
    return (
        select(CaseJobRow, RunRecordRow, TicketState)
        .outerjoin(RunRecordRow, RunRecordRow.job_id == CaseJobRow.job_id)
        .outerjoin(TicketState, TicketState.ticket_id == CaseJobRow.ticket_id)
    )


def ticket_coverage(state: TicketState | None, *, now: datetime) -> TicketCoverage:
    if state is None:
        return TicketCoverage()

    latest_seq = state.latest_customer_seq or None
    answered_seq = state.answered_customer_seq or None
    latest_at = _utc(state.latest_customer_at) if state.latest_customer_at is not None else None
    pending = state.latest_customer_seq > state.answered_customer_seq
    cancelled_at = state.human_cancelled_at
    return TicketCoverage(
        status="unknown" if latest_seq is None else "pending" if pending else "answered",
        latest_customer_seq=latest_seq,
        latest_customer_at=latest_at,
        answered_customer_seq=answered_seq,
        answered_by_job_id=state.answered_by_job_id,
        pending_age_seconds=(
            max(0, int((now - latest_at).total_seconds()))
            if pending and latest_at is not None
            else None
        ),
        human_takeover=cancelled_at is not None,
        human_cancelled_at=_utc(cancelled_at) if cancelled_at is not None else None,
    )
