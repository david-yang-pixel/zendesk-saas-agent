"""Async PostgreSQL repositories for durable Casework state.

Methods intentionally do not commit.  A webhook or worker transaction owns the
commit boundary so the event, queue row and state transition can
be committed atomically.  ``AsyncSession`` is injected, which also keeps the
repository straightforward to exercise with a PostgreSQL test database.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import md5
from typing import Any, Protocol, cast
from uuid import uuid4

from sqlalchemy import insert, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.engine import CursorResult, Result

from casework_persistence.models import (
    Base,
    CaseJobRow,
    ConfigHeadRow,
    ConfigRevisionRow,
    EventRecord,
    HumanHandoffRow,
    TicketState,
)


def utc_now() -> datetime:
    return datetime.now(UTC)


def _rowcount(result: Result[Any]) -> int:
    """Read DML row counts without weakening the async session port type."""

    return int(cast(CursorResult[Any], result).rowcount or 0)


def _default_session_id(job_id: str) -> str:
    candidate = f"session-{job_id}"
    if len(candidate) <= 255:
        return candidate
    digest = md5(job_id.encode(), usedforsecurity=False).hexdigest()
    return f"session-{job_id[:214]}-{digest}"


class ConfigRevisionConflict(RuntimeError):
    """Raised when a configuration writer presents a stale head revision."""


class ConfigRevisionMissing(RuntimeError):
    """Raised before the durable configuration has been bootstrapped."""


class SessionPort(Protocol):
    """Minimal async session surface used by repositories and test fakes."""

    async def execute(self, statement: Any) -> Result[Any]: ...


@dataclass(frozen=True, slots=True)
class ConfigSnapshot:
    """Configuration identity frozen onto every root run and child session."""

    config_revision: str
    root_model_config_id: str
    child_model_config_ids: tuple[str, ...]
    model_digest: str
    skill_digest: str
    tool_digest: str

    def __post_init__(self) -> None:
        fields = (
            self.config_revision,
            self.root_model_config_id,
            self.model_digest,
            self.skill_digest,
            self.tool_digest,
        )
        if any(not value.strip() for value in fields):
            raise ValueError(
                "config revision, root model, and registry digests are required"
            )
        if any(not value.strip() for value in self.child_model_config_ids):
            raise ValueError(
                "child model configuration identifiers must not be blank"
            )
        if len(set(self.child_model_config_ids)) != len(self.child_model_config_ids):
            raise ValueError(
                "child model configuration identifiers must be unique"
            )


@dataclass(frozen=True, slots=True)
class EnqueueResult:
    accepted: bool
    job_id: str | None
    ticket_id: int
    generation: int
    reason: str | None = None


@dataclass(frozen=True, slots=True)
class CancelResult:
    event_id: str
    ticket_id: int
    generation: int
    cancelled_jobs: int
    duplicate_event: bool = False
    # True when a human takeover was already active before this command.
    takeover_already_active: bool = False
    stale_event: bool = False


class EventRepository:
    """Persist normalized webhook events exactly once by event ID."""

    def __init__(self, session: SessionPort) -> None:
        self.session = session

    async def record(
        self,
        *,
        event_id: str,
        ticket_id: int,
        occurred_at: datetime,
        source: str,
        customer_origin: str,
        event_type: str = "ticket.updated",
        message_id: str | None = None,
        customer_seq: int | None = None,
        payload: dict[str, Any] | None = None,
    ) -> bool:
        """Return true only when this event ID was newly inserted."""

        if ticket_id <= 0:
            raise ValueError("ticket_id must be positive")
        if occurred_at.tzinfo is None or occurred_at.utcoffset() is None:
            raise ValueError("occurred_at must be timezone-aware")
        for field_name, value in {
            "event_id": event_id,
            "source": source,
            "customer_origin": customer_origin,
            "event_type": event_type,
        }.items():
            if not value.strip():
                raise ValueError(f"{field_name} must not be blank")

        statement = pg_insert(EventRecord).values(
            event_id=event_id,
            ticket_id=ticket_id,
            occurred_at=occurred_at,
            source=source,
            customer_origin=customer_origin,
            event_type=event_type,
            message_id=message_id,
            customer_seq=customer_seq,
            payload=payload or {},
        )
        statement = statement.on_conflict_do_nothing(
            index_elements=[EventRecord.event_id]
        )
        result = await self.session.execute(statement)
        return _rowcount(result) > 0

    async def tracked_customer_message(
        self, ticket_id: int, message_id: str
    ) -> EventRecord | None:
        result = await self.session.execute(
            select(EventRecord)
            .where(
                EventRecord.ticket_id == ticket_id,
                EventRecord.message_id == message_id,
                or_(
                    EventRecord.customer_seq.is_not(None),
                    EventRecord.answered_by_job_id.is_not(None),
                ),
            )
            .order_by(EventRecord.customer_seq.desc().nulls_last())
            .limit(1)
        )
        return result.scalar_one_or_none()

    async def exists(self, event_id: str) -> bool:
        result = await self.session.execute(
            select(EventRecord.event_id).where(EventRecord.event_id == event_id)
        )
        return result.scalar_one_or_none() is not None

    async def message_event_exists(self, ticket_id: int, message_id: str, event_type: str) -> bool:
        result = await self.session.execute(
            select(EventRecord.event_id).where(
                EventRecord.ticket_id == ticket_id,
                EventRecord.message_id == message_id,
                EventRecord.event_type == event_type,
            ).limit(1)
        )
        return result.scalar_one_or_none() is not None


class ConfigRevisionRepository:
    """Append-only configuration history with a locked singleton head."""

    _HEAD_ID = "current"

    def __init__(self, session: SessionPort) -> None:
        self.session = session

    async def current(self) -> ConfigRevisionRow:
        result = await self.session.execute(
            select(ConfigRevisionRow)
            .join(ConfigHeadRow, ConfigHeadRow.revision == ConfigRevisionRow.revision)
            .where(ConfigHeadRow.head_id == self._HEAD_ID)
        )
        current = result.scalar_one_or_none()
        if current is None:
            raise ConfigRevisionMissing("configuration has not been bootstrapped")
        return current

    async def bootstrap(
        self,
        *,
        revision: str,
        config: dict[str, object],
        actor: str,
        created_at: datetime | None = None,
    ) -> ConfigRevisionRow:
        self._validate(revision=revision, config=config, actor=actor)
        revision_insert = pg_insert(ConfigRevisionRow).values(
            revision=revision,
            config=config,
            actor=actor,
            created_at=created_at or utc_now(),
        )
        await self.session.execute(revision_insert.on_conflict_do_nothing())
        head_insert = pg_insert(ConfigHeadRow).values(
            head_id=self._HEAD_ID,
            revision=revision,
            updated_at=created_at or utc_now(),
        )
        await self.session.execute(head_insert.on_conflict_do_nothing())
        return await self.current()

    async def append(
        self,
        *,
        expected_revision: str,
        revision: str,
        config: dict[str, object],
        actor: str,
        created_at: datetime | None = None,
    ) -> ConfigRevisionRow:
        self._validate(revision=revision, config=config, actor=actor)
        if not expected_revision.strip():
            raise ValueError("expected_revision must not be blank")
        result = await self.session.execute(
            select(ConfigHeadRow)
            .where(ConfigHeadRow.head_id == self._HEAD_ID)
            .with_for_update()
        )
        head = result.scalar_one_or_none()
        if head is None:
            raise ConfigRevisionMissing("configuration has not been bootstrapped")
        if head.revision != expected_revision:
            raise ConfigRevisionConflict("configuration revision is stale")
        timestamp = created_at or utc_now()
        await self.session.execute(
            insert(ConfigRevisionRow).values(
                revision=revision,
                config=config,
                actor=actor,
                created_at=timestamp,
            )
        )
        await self.session.execute(
            update(ConfigHeadRow)
            .where(
                ConfigHeadRow.head_id == self._HEAD_ID,
                ConfigHeadRow.revision == expected_revision,
            )
            .values(revision=revision, updated_at=timestamp)
        )
        return await self.current()

    @staticmethod
    def _validate(*, revision: str, config: dict[str, object], actor: str) -> None:
        if not revision.strip() or not actor.strip():
            raise ValueError("revision and actor must not be blank")
        if not config:
            raise ValueError("configuration must not be empty")

class TicketRepository:
    """Generation and human-cancellation fence operations."""

    def __init__(self, session: SessionPort) -> None:
        self.session = session

    async def ensure_state(self, ticket_id: int) -> TicketState:
        """Create and lock a ticket state row without a read-before-insert race."""

        statement = pg_insert(TicketState).values(ticket_id=ticket_id)
        statement = statement.on_conflict_do_nothing(
            index_elements=[TicketState.ticket_id]
        )
        await self.session.execute(statement)
        result = await self.session.execute(
            select(TicketState)
            .where(TicketState.ticket_id == ticket_id)
            .with_for_update()
        )
        state = result.scalar_one()
        return state


class JobRepository:
    """Enqueue and coalesce work for the current ticket generation."""

    def __init__(self, session: SessionPort) -> None:
        self.session = session
        self.events = EventRepository(session)
        self.tickets = TicketRepository(session)

    async def enqueue(
        self,
        *,
        ticket_id: int,
        event_id: str,
        expected_event_id: str | None = None,
        is_operator_mention: bool = False,
        config: ConfigSnapshot,
        available_at: datetime | None = None,
        created_at: datetime | None = None,
        job_id: str | None = None,
        session_id: str | None = None,
    ) -> EnqueueResult:
        """Create or advance one queued successor for the current generation."""

        if ticket_id <= 0:
            raise ValueError("ticket_id must be positive")
        if not event_id.strip():
            raise ValueError("event_id must not be blank")
        expected_event_id = expected_event_id or event_id
        if not expected_event_id.strip():
            raise ValueError("expected_event_id must not be blank")

        # Reconstruct to apply the invariant checks even when a caller passes
        # a ConfigSnapshot subclass or values reconstructed from JSON.
        config = ConfigSnapshot(
            config_revision=config.config_revision,
            root_model_config_id=config.root_model_config_id,
            child_model_config_ids=tuple(config.child_model_config_ids),
            model_digest=config.model_digest,
            skill_digest=config.skill_digest,
            tool_digest=config.tool_digest,
        )
        state = await self.tickets.ensure_state(ticket_id)
        generation = state.generation
        existing = await self.session.execute(
            select(CaseJobRow).where(CaseJobRow.event_id == event_id)
        )
        duplicate = existing.scalar_one_or_none()
        if duplicate is not None:
            return EnqueueResult(
                accepted=False,
                job_id=duplicate.job_id,
                ticket_id=ticket_id,
                generation=duplicate.generation,
                reason="duplicate_event",
            )

        queued_result = await self.session.execute(
            select(CaseJobRow)
            .where(
                CaseJobRow.ticket_id == ticket_id,
                CaseJobRow.generation == generation,
                CaseJobRow.is_operator_mention.is_(False),
                CaseJobRow.status == "queued",
            )
            .with_for_update()
            .limit(1)
        )
        queued = None if is_operator_mention else queued_result.scalar_one_or_none()
        if queued is not None:
            timestamp = created_at or utc_now()
            queued.expected_event_id = expected_event_id
            queued.attempts = 0
            queued.available_at = available_at or timestamp
            queued.dead_letter_reason = None
            queued.updated_at = timestamp
            return EnqueueResult(
                accepted=True,
                job_id=queued.job_id,
                ticket_id=ticket_id,
                generation=generation,
                reason="coalesced_event",
            )

        new_job_id = job_id or f"job-{uuid4()}"
        new_session_id = session_id or _default_session_id(new_job_id)
        if not new_session_id.strip():
            raise ValueError("session_id must not be blank")
        timestamp = created_at or utc_now()
        await self.session.execute(
            insert(CaseJobRow).values(
                job_id=new_job_id,
                session_id=new_session_id,
                event_id=event_id,
                expected_event_id=expected_event_id,
                is_operator_mention=is_operator_mention,
                ticket_id=ticket_id,
                generation=generation,
                status="queued",
                attempts=0,
                available_at=available_at or utc_now(),
                created_at=timestamp,
                updated_at=timestamp,
                config_revision=config.config_revision,
                root_model_config_id=config.root_model_config_id,
                child_model_config_ids=list(config.child_model_config_ids),
                model_digest=config.model_digest,
                skill_digest=config.skill_digest,
                tool_digest=config.tool_digest,
            )
        )
        return EnqueueResult(
            accepted=True,
            job_id=new_job_id,
            ticket_id=ticket_id,
            generation=generation,
        )


class HumanCancelRepository:
    """Apply a customer ``human`` command and fence all older work atomically."""

    def __init__(self, session: SessionPort) -> None:
        self.session = session
        self.events = EventRepository(session)
        self.tickets = TicketRepository(session)

    async def apply(
        self,
        *,
        event_id: str,
        ticket_id: int,
        occurred_at: datetime,
        reason: str,
        source: str = "zendesk",
        payload: dict[str, Any] | None = None,
        message_id: str | None = None,
        received_at: datetime | None = None,
    ) -> CancelResult:
        if ticket_id <= 0:
            raise ValueError("ticket_id must be positive")
        if occurred_at.tzinfo is None or occurred_at.utcoffset() is None:
            raise ValueError("occurred_at must be timezone-aware")
        if not event_id.strip() or not reason.strip():
            raise ValueError("event_id and reason must not be blank")
        state = await self.tickets.ensure_state(ticket_id)
        duplicate_message = message_id is not None and await self.events.message_event_exists(
            ticket_id, message_id, "human.cancel"
        )
        inserted = await self.events.record(
            event_id=event_id,
            ticket_id=ticket_id,
            occurred_at=occurred_at,
            source=source,
            customer_origin="customer",
            event_type="human.cancel",
            message_id=message_id,
            payload=payload or {"reason": reason},
        )
        resumed_at = state.human_resumed_at
        cancelled_at = state.human_cancelled_at
        stale = any(
            occurred_at < previous.replace(tzinfo=previous.tzinfo or UTC)
            for previous in (resumed_at, cancelled_at) if previous is not None
        )
        if not inserted or duplicate_message or stale:
            return CancelResult(
                event_id=event_id,
                ticket_id=ticket_id,
                generation=state.generation,
                cancelled_jobs=0,
                duplicate_event=not inserted or duplicate_message,
                stale_event=stale,
            )

        takeover_already_active = state.human_cancelled_at is not None
        new_generation = state.generation + 1
        timestamp = received_at or occurred_at
        state.generation = new_generation
        state.last_event_id = event_id
        state.human_cancelled_at = occurred_at
        state.updated_at = timestamp

        jobs = await self.session.execute(
            update(CaseJobRow)
            .where(
                CaseJobRow.ticket_id == ticket_id,
                CaseJobRow.generation < new_generation,
                CaseJobRow.status.in_(("queued", "claimed", "running")),
            )
            .values(
                status="cancelled",
                lease_owner=None,
                lease_expires_at=None,
                heartbeat_at=None,
                updated_at=timestamp,
                finished_at=timestamp,
                dead_letter_reason="human_takeover",
            )
        )
        return CancelResult(
            event_id=event_id,
            ticket_id=ticket_id,
            generation=new_generation,
            cancelled_jobs=_rowcount(jobs),
            takeover_already_active=takeover_already_active,
        )


class HumanHandoffRepository:
    """Record the worker follow-up for one accepted customer ``human`` command."""

    def __init__(self, session: SessionPort) -> None:
        self.session = session

    async def record(
        self,
        *,
        event_id: str,
        ticket_id: int,
        acknowledge: bool,
        customer_message: str | None,
        occurred_at: datetime,
    ) -> None:
        if ticket_id <= 0:
            raise ValueError("ticket_id must be positive")
        if not event_id.strip():
            raise ValueError("event_id must not be blank")
        message = (customer_message or "").strip() or None
        await self.session.execute(
            insert(HumanHandoffRow).values(
                handoff_id=event_id,
                ticket_id=ticket_id,
                acknowledge=acknowledge,
                customer_message=message,
                status="pending",
                attempts=0,
                available_at=occurred_at,
                created_at=occurred_at,
                updated_at=occurred_at,
            )
        )


__all__ = [
    "Base",
    "CancelResult",
    "ConfigRevisionConflict",
    "ConfigRevisionMissing",
    "ConfigRevisionRepository",
    "ConfigSnapshot",
    "EnqueueResult",
    "EventRepository",
    "HumanCancelRepository",
    "HumanHandoffRepository",
    "JobRepository",
    "SessionPort",
    "TicketRepository",
]
