from __future__ import annotations

from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from httpx import ASGITransport, AsyncClient
import pytest
from sqlalchemy import create_engine, insert, update
from sqlalchemy.engine import Result
from sqlalchemy.orm import Session

from casework_admin import api_v2
from casework_admin.app import create_app
from casework_persistence.models import Base, CaseJobRow, OutboxMessage, PublicDelivery, RunRecordRow, TicketState
from casework_persistence.repositories import (
    ConfigSnapshot,
    EventRepository,
    JobRepository,
)

NOW = datetime(2026, 9, 1, tzinfo=UTC)
FROZEN = ConfigSnapshot(
    config_revision="cfg-1",
    root_model_config_id="root",
    child_model_config_ids=("logs",),
    model_digest="sha256:model",
    skill_digest="sha256:skills",
    tool_digest="sha256:tools",
)


class _Gateway:
    def __init__(self, session: Session) -> None:
        self._session = session

    async def execute(self, statement: Any) -> Result[Any]:
        return self._session.execute(statement)


class _Sessions:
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


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["cancelled", "completed"])
async def test_trace_detail_does_not_invent_a_reason_for_a_run_without_reply(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: str,
) -> None:
    sessions = _Sessions(tmp_path / "trace.sqlite")
    monkeypatch.setattr(api_v2, "_credential_value", lambda _name: "")
    async with sessions.transaction() as gateway:
        await EventRepository(gateway).record(
            event_id="event-1", ticket_id=3726, occurred_at=NOW,
            source="zendesk", customer_origin="customer",
        )
        await JobRepository(gateway).enqueue(
            ticket_id=3726, event_id="event-1", config=FROZEN, job_id="job-1",
        )
        await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id == "job-1").values(status=status))
    transport = ASGITransport(app=create_app(transaction_scope=sessions.transaction))
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        trace = await client.get("/api/traces/3726", params={"job_id": "job-1"})
    assert trace.status_code == 200
    assert trace.json()["error"] is None


@pytest.mark.asyncio
async def test_trace_detail_shows_a_run_record_without_a_trace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions = _Sessions(tmp_path / "trace.sqlite")
    monkeypatch.setattr(api_v2, "_credential_value", lambda _name: "")
    reason = "lease_expired_max_attempts_exceeded"
    async with sessions.transaction() as gateway:
        await EventRepository(gateway).record(
            event_id="event-1", ticket_id=3726, occurred_at=NOW,
            source="zendesk", customer_origin="customer",
        )
        await JobRepository(gateway).enqueue(ticket_id=3726, event_id="event-1", config=FROZEN, job_id="job-1")
        await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id == "job-1").values(status="failed"))
        await gateway.execute(insert(RunRecordRow).values(
            session_id="pi-session-job-1", job_id="job-1", ticket_id=3726, generation=1,
            status="failed", tool_call_records=[],
            outcome={"status": "failed", "error": reason, "final_reply": "", "delivery": None},
        ))
    transport = ASGITransport(app=create_app(transaction_scope=sessions.transaction))
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        trace = await client.get("/api/traces/3726", params={"job_id": "job-1"})
    assert trace.status_code == 200
    assert trace.json()["steps"] == []
    assert trace.json()["error"] == reason


@pytest.mark.asyncio
async def test_outbox_fallback_shows_status_without_an_invented_duration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions = _Sessions(tmp_path / "outbox-trace.sqlite")
    monkeypatch.setattr(api_v2, "_credential_value", lambda _name: "")
    async with sessions.transaction() as gateway:
        await EventRepository(gateway).record(
            event_id="event-1", ticket_id=3726, occurred_at=NOW,
            source="zendesk", customer_origin="customer",
        )
        await JobRepository(gateway).enqueue(
            ticket_id=3726, event_id="event-1", config=FROZEN, job_id="job-1",
        )
        await gateway.execute(insert(OutboxMessage).values(
            outbox_id="outbox-1", job_id="job-1", ticket_id=3726, generation=1,
            snapshot_cursor="event-1", locale="en", body="Historical reply",
            idempotency_key="job-1", status="sent",
        ))
    transport = ASGITransport(app=create_app(transaction_scope=sessions.transaction))
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        trace = await client.get("/api/traces/3726", params={"job_id": "job-1"})
    assert trace.status_code == 200
    delivery = trace.json()["delivery"]
    assert delivery["status"] == "sent"
    assert "total_duration_ms" not in delivery


@pytest.mark.asyncio
async def test_admin_routes_show_current_ticket_coverage_without_run_telemetry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions = _Sessions(tmp_path / "admin-coverage.sqlite")
    latest_at = datetime.now(UTC).replace(microsecond=0) - timedelta(minutes=12)
    private_message = "Private follow-up from the event payload"
    monkeypatch.setattr(api_v2, "_credential_value", lambda _name: "")
    async with sessions.transaction() as gateway:
        events = EventRepository(gateway)
        jobs = JobRepository(gateway)
        for ticket_id, job_id in (
            (3726, "job-old"), (3726, "job-queued"),
            (3727, "job-answered"), (3728, "job-historical"),
        ):
            event_id = f"event-{job_id}"
            await events.record(
                event_id=event_id,
                ticket_id=ticket_id,
                occurred_at=latest_at,
                source="zendesk",
                customer_origin="customer",
                payload={"body": private_message},
            )
            await jobs.enqueue(
                ticket_id=ticket_id, event_id=event_id, config=FROZEN,
                job_id=job_id, session_id=f"session-{job_id}",
            )
            if job_id != "job-queued":
                await gateway.execute(
                    update(CaseJobRow).where(CaseJobRow.job_id == job_id)
                    .values(status="completed", finished_at=latest_at)
                )
                await gateway.execute(insert(OutboxMessage).values(
                    outbox_id=f"outbox-{job_id}", job_id=job_id, ticket_id=ticket_id,
                    generation=1, snapshot_cursor=event_id, locale="en",
                    body="Previously delivered reply", idempotency_key=job_id, status="sent",
                ))
        delivery_id = "54812148-0e8f-468c-9dde-da77cb8528da"
        await gateway.execute(insert(PublicDelivery).values(
            job_id="job-answered", ticket_id=3727, delivery_id=delivery_id, status="uncertain",
            messages=[], reply_body="Private candidate draft", started_at=latest_at,
        ))
        await gateway.execute(update(CaseJobRow).where(CaseJobRow.job_id == "job-answered").values(status="failed"))
        await gateway.execute(
            update(TicketState).where(TicketState.ticket_id == 3726).values(
                latest_customer_seq=8, answered_customer_seq=7, latest_customer_at=latest_at,
                answered_by_job_id="job-old", human_cancelled_at=latest_at,
                last_event_id="event-job-queued",
            )
        )
        await gateway.execute(
            update(TicketState).where(TicketState.ticket_id == 3727).values(
                latest_customer_seq=3, answered_customer_seq=3, latest_customer_at=latest_at,
                answered_by_job_id="job-answered",
            )
        )

    transport = ASGITransport(app=create_app(transaction_scope=sessions.transaction))
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        traces = await client.get("/api/traces")
        assert traces.status_code == 200
        by_job = {item["job_id"]: item for item in traces.json()["items"]}
        assert by_job["job-old"]["status"] == "completed"
        assert by_job["job-old"]["delivery_status"] == "sent"
        assert by_job["job-queued"]["has_trace"] is False
        assert by_job["job-answered"]["delivery_status"] == "uncertain"
        receipt = await client.get(f"/api/deliveries/{delivery_id}")
        assert receipt.status_code == 200
        assert receipt.json()["status"] == "uncertain"
        assert receipt.json()["job_id"] == "job-answered"
        assert "Private candidate draft" not in receipt.text
        assert (await client.post("/api/traces/job-answered/retry")).status_code == 409
        resolution = f"/api/deliveries/{delivery_id}/staff-resolution"
        for _ in range(2):
            assert (await client.post(resolution, json={"message_id": "zendesk:201"})).json() == {"status": "staff_handled"}
        assert (await client.post(resolution, json={"message_id": "zendesk:other"})).status_code == 409
        disposition = (await client.get(f"/api/deliveries/{delivery_id}")).json()
        assert disposition["confirmed_at"] is None
        assert disposition["status"] == "staff_handled"
        assert (await client.post("/api/traces/job-answered/retry")).status_code == 409
        assert by_job["job-old"]["ticket_coverage"] == by_job["job-queued"]["ticket_coverage"]

        old_trace = await client.get("/api/traces/3726", params={"job_id": "job-old"})
        assert old_trace.status_code == 200
        assert old_trace.json()["delivery"]["status"] == "sent"

        for response in (traces, old_trace):
            assert private_message not in response.text

    for coverage in (
        by_job["job-old"]["ticket_coverage"], old_trace.json()["ticket_coverage"],
    ):
        assert coverage["status"] == "pending"
        assert coverage["latest_customer_seq"] == 8
        assert coverage["answered_customer_seq"] == 7
        assert coverage["answered_by_job_id"] == "job-old"
        assert coverage["human_takeover"] is True
        assert datetime.fromisoformat(coverage["human_cancelled_at"]) == latest_at
        assert datetime.fromisoformat(coverage["latest_customer_at"]) == latest_at
        assert 720 <= coverage["pending_age_seconds"] <= (datetime.now(UTC) - latest_at).total_seconds()

    answered = by_job["job-answered"]["ticket_coverage"]
    assert answered["status"] == "answered"
    assert answered["latest_customer_seq"] == answered["answered_customer_seq"] == 3
    assert answered["answered_by_job_id"] == "job-answered"
    assert answered["pending_age_seconds"] is None
    assert answered["human_takeover"] is False

    historical = by_job["job-historical"]
    assert historical["delivery_status"] == "sent"
    assert historical["ticket_coverage"]["status"] == "unknown"
    assert historical["ticket_coverage"]["latest_customer_seq"] is None
    assert historical["ticket_coverage"]["pending_age_seconds"] is None
    assert historical["ticket_coverage"]["answered_by_job_id"] is None
