from __future__ import annotations

from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from httpx import ASGITransport, AsyncClient
import pytest
from sqlalchemy import create_engine, insert, update
from sqlalchemy.engine import Result
from sqlalchemy.orm import Session

from casework_admin.app import create_app
from casework_persistence.models import Base, CaseJobRow, RunRecordRow, TicketState
from casework_persistence.repositories import ConfigSnapshot, EventRepository, JobRepository

FROZEN = ConfigSnapshot(
    config_revision="cfg-1",
    root_model_config_id="root",
    child_model_config_ids=("logs",),
    model_digest="sha256:model",
    skill_digest="sha256:skills",
    tool_digest="sha256:tools",
)
SEEDED_AT = datetime(2026, 9, 1, tzinfo=UTC)


class _Gateway:
    def __init__(self, session: Session) -> None:
        self._session = session

    async def execute(self, statement: Any) -> Result[Any]:
        return self._session.execute(statement)


class AdminDb:
    """A SQLite database that stands in for Postgres in admin API unit tests."""

    config = FROZEN

    def __init__(self, path: Path) -> None:
        self._engine = create_engine(f"sqlite:///{path}")
        Base.metadata.create_all(self._engine)

    @asynccontextmanager
    async def transaction(self) -> AsyncGenerator[_Gateway, None]:
        with Session(self._engine, expire_on_commit=False) as session:
            gateway = _Gateway(session)
            try:
                yield gateway
            except Exception:
                session.rollback()
                raise
            else:
                session.commit()

    async def seed_job(
        self,
        *,
        ticket_id: int,
        job_id: str,
        status: str = "completed",
        created_at: datetime | None = None,
        run: dict[str, Any] | None = None,
        ticket_state: dict[str, Any] | None = None,
    ) -> None:
        event_id = f"event-{job_id}"
        async with self.transaction() as gateway:
            await EventRepository(gateway).record(
                event_id=event_id, ticket_id=ticket_id, occurred_at=created_at or SEEDED_AT,
                source="zendesk", customer_origin="customer",
            )
            await JobRepository(gateway).enqueue(
                ticket_id=ticket_id, event_id=event_id, config=FROZEN,
                job_id=job_id, created_at=created_at,
            )
            await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id == job_id).values(status=status))
            if run is not None:
                await gateway.execute(insert(RunRecordRow).values(
                    session_id=f"session-{job_id}", job_id=job_id, ticket_id=ticket_id, generation=1,
                    status=status,
                    tool_call_records=run.get("tool_call_records"),
                    active_question=run.get("active_question"),
                    outcome=run.get("outcome") or {},
                    started_at=run.get("started_at"),
                    finished_at=run.get("finished_at"),
                ))
            if ticket_state is not None:
                await gateway.execute(
                    update(TicketState).where(TicketState.ticket_id == ticket_id).values(**ticket_state)
                )

    async def client(self) -> AsyncClient:
        transport = ASGITransport(app=create_app(transaction_scope=self.transaction))
        return AsyncClient(transport=transport, base_url="http://testserver")


@pytest.fixture
def admin_db(tmp_path: Path) -> AdminDb:
    return AdminDb(tmp_path / "admin.sqlite")
