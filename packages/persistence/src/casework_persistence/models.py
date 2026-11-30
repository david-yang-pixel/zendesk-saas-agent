"""SQLAlchemy persistence schema for the Greenfield Casework queue.

The schema is deliberately boring: PostgreSQL is the queue and the source of
truth. State transitions are performed by repository methods, while the
database enforces event de-duplication and one queued customer successor per
ticket. Explicit operator mentions have their own jobs.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

ACTIVE_JOB_STATUSES = frozenset(
    {"queued", "claimed", "sandbox_creating", "running", "finalizing"}
)


class Base(DeclarativeBase):
    """Declarative metadata shared by the migration and repositories."""


class EventRecord(Base):
    __tablename__ = "events"

    event_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    ticket_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    occurred_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False
    )
    source: Mapped[str] = mapped_column(String(100), nullable=False)
    customer_origin: Mapped[str] = mapped_column(String(100), nullable=False)
    event_type: Mapped[str] = mapped_column(String(100), nullable=False)
    message_id: Mapped[str | None] = mapped_column(String(255))
    customer_seq: Mapped[int | None] = mapped_column(BigInteger)
    answered_by_staff: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    answered_by_job_id: Mapped[str | None] = mapped_column(Text)
    payload: Mapped[dict[str, object]] = mapped_column(JSON, nullable=False)
    received_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        CheckConstraint("ticket_id > 0", name="ck_events_ticket_id_positive"),
        Index("ix_events_ticket_message_id", "ticket_id", "message_id"),
        Index("uq_events_ticket_customer_seq", "ticket_id", "customer_seq", unique=True),
    )


class TicketState(Base):
    """One row per ticket used as the generation and cancellation fence."""

    __tablename__ = "ticket_states"

    ticket_id: Mapped[int] = mapped_column(
        BigInteger, primary_key=True, autoincrement=False
    )
    generation: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=1, server_default="1"
    )
    last_event_id: Mapped[str | None] = mapped_column(
        String(255), ForeignKey("events.event_id")
    )
    human_cancelled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    human_resumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    human_resume_cursor: Mapped[str | None] = mapped_column(String(255))
    latest_customer_seq: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default="0"
    )
    answered_customer_seq: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default="0"
    )
    latest_customer_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    answered_by_job_id: Mapped[str | None] = mapped_column(Text)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        CheckConstraint("ticket_id > 0", name="ck_ticket_states_ticket_id_positive"),
        CheckConstraint("generation >= 1", name="ck_ticket_states_generation_positive"),
    )


class ConfigRevisionRow(Base):
    """One immutable management configuration revision."""

    __tablename__ = "config_revisions"

    revision: Mapped[str] = mapped_column(String(255), primary_key=True)
    config: Mapped[dict[str, object]] = mapped_column(JSON, nullable=False)
    actor: Mapped[str] = mapped_column(String(255), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class ConfigHeadRow(Base):
    """Singleton pointer serialized by configuration compare-and-swap writes."""

    __tablename__ = "config_head"

    head_id: Mapped[str] = mapped_column(
        String(32), primary_key=True, default="current", server_default="current"
    )
    revision: Mapped[str] = mapped_column(
        String(255), ForeignKey("config_revisions.revision"), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        CheckConstraint("head_id = 'current'", name="ck_config_head_singleton"),
    )


class CaseJobRow(Base):
    """Durable worker queue row and immutable configuration snapshot."""

    __tablename__ = "case_jobs"

    job_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    session_id: Mapped[str] = mapped_column(String(255), nullable=False, unique=True)
    event_id: Mapped[str] = mapped_column(
        String(255), ForeignKey("events.event_id"), nullable=False, unique=True
    )
    expected_event_id: Mapped[str] = mapped_column(String(255), nullable=False)
    is_operator_mention: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )
    ticket_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    generation: Mapped[int] = mapped_column(BigInteger, nullable=False)
    status: Mapped[str] = mapped_column(
        String(32), nullable=False, default="queued", server_default="queued"
    )
    attempts: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )
    available_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    lease_owner: Mapped[str | None] = mapped_column(String(255))
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    config_revision: Mapped[str] = mapped_column(String(255), nullable=False)
    root_model_config_id: Mapped[str] = mapped_column(String(255), nullable=False)
    child_model_config_ids: Mapped[list[str]] = mapped_column(JSON, nullable=False)
    model_digest: Mapped[str] = mapped_column(String(255), nullable=False)
    skill_digest: Mapped[str] = mapped_column(String(255), nullable=False)
    tool_digest: Mapped[str] = mapped_column(String(255), nullable=False)
    dead_letter_reason: Mapped[str | None] = mapped_column(Text)
    snapshot_wait_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    snapshot_alert_after: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    __table_args__ = (
        CheckConstraint("ticket_id > 0", name="ck_case_jobs_ticket_id_positive"),
        CheckConstraint("generation >= 1", name="ck_case_jobs_generation_positive"),
        CheckConstraint("attempts >= 0", name="ck_case_jobs_attempts_nonnegative"),
        CheckConstraint(
            "status IN ('queued', 'claimed', 'sandbox_creating', 'running', "
            "'finalizing', 'completed', 'awaiting_customer', 'human_takeover', "
            "'failed', 'cancelled')",
            name="ck_case_jobs_status",
        ),
        Index(
            "uq_case_jobs_one_queued_ticket",
            "ticket_id",
            unique=True,
            postgresql_where=text("status = 'queued' AND NOT is_operator_mention"),
            sqlite_where=text("status = 'queued' AND NOT is_operator_mention"),
        ),
        Index("ix_case_jobs_claimable", "status", "available_at", "created_at"),
        Index("ix_case_jobs_ticket_generation", "ticket_id", "generation"),
    )


class PublicDelivery(Base):
    """Durable intent and receipt for a Worker public reply."""

    __tablename__ = "public_deliveries"

    job_id: Mapped[str] = mapped_column(String(255), ForeignKey("case_jobs.job_id"), primary_key=True)
    delivery_id: Mapped[str] = mapped_column(Uuid(as_uuid=False), nullable=False, unique=True)
    ticket_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False)
    messages: Mapped[list[dict[str, object]]] = mapped_column(JSON().with_variant(JSONB(), "postgresql"))
    reply_body: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    receipt: Mapped[dict[str, object] | None] = mapped_column(JSON().with_variant(JSONB(), "postgresql"))
    last_error: Mapped[str | None] = mapped_column(Text)
    next_check_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    alert_sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class InvestigationCheckpoint(Base):
    """Latest complete investigation digest for one ticket generation."""

    __tablename__ = "investigation_checkpoints"
    __table_args__ = (
        CheckConstraint("generation > 0 AND version > 0", name="ck_investigation_checkpoints_positive"),
    )

    ticket_id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=False)
    generation: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=False)
    job_id: Mapped[str] = mapped_column(String(255), nullable=False)
    lease_owner: Mapped[str] = mapped_column(String(255), nullable=False)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    digest: Mapped[dict[str, object]] = mapped_column(JSON().with_variant(JSONB(), "postgresql"), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class OutboxMessage(Base):
    """Controller-owned customer reply with a generation cancellation fence."""

    __tablename__ = "outbox_messages"

    outbox_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    job_id: Mapped[str | None] = mapped_column(
        String(255), ForeignKey("case_jobs.job_id")
    )

    ticket_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    generation: Mapped[int] = mapped_column(BigInteger, nullable=False)
    snapshot_cursor: Mapped[str] = mapped_column(String(255), nullable=False)
    locale: Mapped[str] = mapped_column(String(32), nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    idempotency_key: Mapped[str] = mapped_column(
        String(512), nullable=False, unique=True
    )
    status: Mapped[str] = mapped_column(
        String(32), nullable=False, default="pending", server_default="pending"
    )
    provider_message_id: Mapped[str | None] = mapped_column(String(255))
    attempt_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        CheckConstraint("ticket_id > 0", name="ck_outbox_ticket_id_positive"),
        CheckConstraint("generation >= 1", name="ck_outbox_generation_positive"),
        CheckConstraint("attempt_count >= 0", name="ck_outbox_attempts_nonnegative"),
        CheckConstraint(
            "status IN ('pending', 'attempted', 'sent', 'confirmed', "
            "'ambiguous', 'cancelled')",
            name="ck_outbox_status",
        ),
        UniqueConstraint(
            "ticket_id",
            "generation",
            "snapshot_cursor",
            name="uq_outbox_ticket_generation_cursor",
        ),
        Index("ix_outbox_claimable", "status", "created_at"),
        Index("ix_outbox_ticket_generation", "ticket_id", "generation"),
    )


class RunRecordRow(Base):
    """Bounded and queryable projection of one finalized sandbox run."""

    __tablename__ = "run_records"

    session_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    job_id: Mapped[str] = mapped_column(
        String(255), ForeignKey("case_jobs.job_id"), nullable=False, unique=True
    )
    ticket_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    generation: Mapped[int] = mapped_column(BigInteger, nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    telemetry_version: Mapped[str | None] = mapped_column(String(64))
    active_question: Mapped[dict[str, object] | None] = mapped_column(JSON)
    todo_total: Mapped[int | None] = mapped_column(Integer)
    todo_completed: Mapped[int | None] = mapped_column(Integer)
    todo_statuses: Mapped[list[dict[str, object]] | None] = mapped_column(JSON)
    tool_calls: Mapped[int | None] = mapped_column(Integer)
    tool_call_records: Mapped[list[dict[str, object]] | None] = mapped_column(JSON)
    subagents: Mapped[int | None] = mapped_column(Integer)
    subagent_tasks: Mapped[list[dict[str, object]] | None] = mapped_column(JSON)
    evidence_count: Mapped[int | None] = mapped_column(Integer)
    evidence_ids: Mapped[list[str] | None] = mapped_column(JSON)
    context_checkpoint: Mapped[dict[str, object] | None] = mapped_column(JSON)
    sandbox_lifecycle: Mapped[list[dict[str, object]] | None] = mapped_column(JSON)
    outcome: Mapped[dict[str, object]] = mapped_column(JSON, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        CheckConstraint("ticket_id > 0", name="ck_run_records_ticket_id_positive"),
        CheckConstraint("generation >= 1", name="ck_run_records_generation_positive"),
        CheckConstraint(
            "status IN ('completed', 'awaiting_customer', 'human_takeover', "
            "'failed', 'cancelled')",
            name="ck_run_records_status",
        ),
        CheckConstraint(
            "todo_total IS NULL OR todo_total >= 0",
            name="ck_run_records_todo_total_nonnegative",
        ),
        CheckConstraint(
            "todo_completed IS NULL OR todo_completed >= 0",
            name="ck_run_records_todo_completed_nonnegative",
        ),
        CheckConstraint(
            "tool_calls IS NULL OR tool_calls >= 0",
            name="ck_run_records_tool_calls_nonnegative",
        ),
        CheckConstraint(
            "subagents IS NULL OR subagents >= 0",
            name="ck_run_records_subagents_nonnegative",
        ),
        CheckConstraint(
            "evidence_count IS NULL OR evidence_count >= 0",
            name="ck_run_records_evidence_count_nonnegative",
        ),
        Index("ix_run_records_ticket_generation", "ticket_id", "generation"),
        Index("ix_run_records_finished_at", "finished_at"),
    )


class RunEventRow(Base):
    """Append-only lifecycle event for the bounded run projection."""

    __tablename__ = "run_events"

    event_id: Mapped[str] = mapped_column(String(255), primary_key=True)
    session_id: Mapped[str] = mapped_column(
        String(255), ForeignKey("run_records.session_id"), nullable=False
    )
    job_id: Mapped[str] = mapped_column(
        String(255), ForeignKey("case_jobs.job_id"), nullable=False
    )
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    payload: Mapped[dict[str, object]] = mapped_column(JSON, nullable=False)
    occurred_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        Index("ix_run_events_session_occurred", "session_id", "occurred_at"),
        Index("ix_run_events_job_occurred", "job_id", "occurred_at"),
    )


class RunLogExportRow(Base):
    """Durable checkpoint for the SaaS Agent run, round, and tool export."""

    __tablename__ = "run_log_exports"

    job_id: Mapped[str] = mapped_column(
        String(255), ForeignKey("case_jobs.job_id"), primary_key=True
    )
    remote_run_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    rounds_reported: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    round_remote_ids: Mapped[dict[str, int]] = mapped_column(
        JSON().with_variant(JSONB, "postgresql"), nullable=False, server_default="{}"
    )
    tool_calls_reported: Mapped[dict[str, int]] = mapped_column(
        JSON().with_variant(JSONB, "postgresql"), nullable=False, server_default="{}"
    )
    pending_operation: Mapped[str | None] = mapped_column(String(50), nullable=True)
    source_updated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    synced_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class HumanHandoffRow(Base):
    """Durable follow-up work for one customer ``human`` command.

    Ingress records the row in the same transaction as the cancellation; the
    worker alerts Feishu, tags the ticket and, for the first request of a
    takeover, acknowledges the customer. Each step keeps its own marker so a
    retried row never repeats a step that already happened.
    """

    __tablename__ = "human_handoffs"

    handoff_id: Mapped[str] = mapped_column(
        String(255), ForeignKey("events.event_id"), primary_key=True
    )
    ticket_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    acknowledge: Mapped[bool] = mapped_column(Boolean, nullable=False)
    customer_message: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="pending", server_default="pending"
    )
    attempts: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )
    available_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    alerted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    tagged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ack_state: Mapped[str | None] = mapped_column(String(20))
    ack_sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        CheckConstraint("ticket_id > 0", name="ck_human_handoffs_ticket_id_positive"),
        CheckConstraint(
            "status IN ('pending', 'processing', 'completed', 'failed')",
            name="ck_human_handoffs_status",
        ),
        CheckConstraint(
            "ack_state IS NULL OR ack_state IN "
            "('attempting', 'sent', 'skipped', 'failed', 'uncertain')",
            name="ck_human_handoffs_ack_state",
        ),
        Index("ix_human_handoffs_claimable", "status", "available_at"),
    )


__all__ = [
    "ACTIVE_JOB_STATUSES",
    "Base",
    "CaseJobRow",
    "ConfigHeadRow",
    "ConfigRevisionRow",
    "EventRecord",
    "HumanHandoffRow",
    "OutboxMessage",
    "RunEventRow",
    "RunRecordRow",
    "TicketState",
]
