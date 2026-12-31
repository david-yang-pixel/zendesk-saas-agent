"""Modern API endpoints for Pi Agent Admin Console (Apple x OpenAI Architecture)."""

from __future__ import annotations

import json
import math
import os
import time
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import httpx
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import String, cast as sql_cast, desc, func, insert, or_, select, text, update

from casework_admin import anthropic_model
from casework_admin.postgres_reads import select_runs_with_ticket_state, ticket_coverage
from casework_admin.read_models import TicketCoverage
from casework_admin.skills_store import (
    SkillConflict,
    SkillEditsUnavailable,
    SkillNotFound,
    SkillStore,
    SkillValidationError,
    SkillView,
)
from casework_admin.trace_steps import normalize_steps, parse_rounds
from casework_persistence.models import (
    CaseJobRow,
    EventRecord,
    HumanHandoffRow,
    OutboxMessage,
    PublicDelivery,
    RunRecordRow,
    TicketState,
)


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------

class TraceListItem(BaseModel):
    ticket_id: int
    job_id: str
    session_id: str | None = None
    status: str
    created_at: str
    finished_at: str | None = None
    duration: str
    duration_ms: int | None = None
    end_reason: str | None = None
    customer_message: str = ""
    requester_email: str = ""
    model: str = ""
    tool_calls_count: int = 0
    reply_preview: str = ""
    delivery_status: str | None = None
    has_trace: bool = False
    ticket_coverage: TicketCoverage = Field(default_factory=TicketCoverage)


class TraceListResponse(BaseModel):
    items: list[TraceListItem]
    total: int


# Pi thinking levels the agent can request, with the Responses API
# `reasoning.effort` value Pi sends for each ("off" is sent as "none").
REASONING_EFFORTS: dict[str, str] = {
    "off": "none",
    "minimal": "minimal",
    "low": "low",
    "medium": "medium",
    "high": "high",
    "xhigh": "xhigh",
}

# Wire protocol the agent speaks: the OpenAI Responses API or the Anthropic
# Messages API. The agent treats any other saved value as "openai".
ModelProvider = Literal["openai", "anthropic"]

# Levels each protocol can be detected with.
PROVIDER_LEVELS: dict[str, tuple[str, ...]] = {
    "openai": tuple(REASONING_EFFORTS),
    "anthropic": anthropic_model.LEVELS,
}


class ModelConfigPayload(BaseModel):
    provider: ModelProvider = "openai"
    base_url: str = Field(..., min_length=1)
    model: str = Field(..., min_length=1)
    api_key: str | None = None
    # Levels detected for this model by /settings/model/reasoning-levels.
    # None means the model was never probed; [] means it accepts no explicit
    # reasoning effort, so the gateway's own default applies.
    reasoning_levels: list[str] | None = None
    reasoning_effort: str | None = None
    # Anthropic only, from the same detection: the model publishes fallback
    # models, so a policy decline is retried on the one Anthropic recommends.
    refusal_fallback: bool = False

    @model_validator(mode="after")
    def _require_detected_effort(self) -> ModelConfigPayload:
        if self.reasoning_levels is None:
            raise ValueError("Detect the model's reasoning levels before saving")
        known = PROVIDER_LEVELS[self.provider]
        unknown = [level for level in self.reasoning_levels if level not in known]
        if unknown:
            raise ValueError(f"Unknown reasoning levels: {', '.join(unknown)}")
        if self.reasoning_levels:
            if self.reasoning_effort not in self.reasoning_levels:
                raise ValueError("Choose one of the model's supported reasoning levels")
        elif self.reasoning_effort is not None:
            raise ValueError("This model does not accept a reasoning level")
        return self


class ModelTestRequest(BaseModel):
    provider: ModelProvider = "openai"
    base_url: str
    model: str
    api_key: str | None = None


class ModelTestResponse(BaseModel):
    ok: bool
    status_code: int
    latency_ms: int
    message: str
    sample_text: str = ""


class ReasoningLevelsResponse(BaseModel):
    ok: bool
    levels: list[str] = []
    message: str
    refusal_fallback: bool = False


def _model_endpoint_identity(provider: Any, base_url: Any) -> tuple[str, str]:
    """Protocol and origin a model API key is bound to."""
    parsed = urlsplit(base_url.strip() if isinstance(base_url, str) else "")
    hostname = (parsed.hostname or "").lower()
    scheme = parsed.scheme.lower()
    try:
        port = parsed.port
    except ValueError:
        port = None
    if (scheme, port) in {("https", 443), ("http", 80)}:
        port = None
    origin = f"{scheme}://{hostname}{f':{port}' if port else ''}"
    return ("anthropic" if provider == "anthropic" else "openai", origin)


class McpServiceStatus(BaseModel):
    id: str
    name: str
    label: str
    service_type: Literal["query", "action"]
    endpoint: str
    online: bool
    latency_ms: int
    tool_count: int
    tools: list[dict[str, Any]] = []
    error: str | None = None


class McpMeshResponse(BaseModel):
    services: list[McpServiceStatus]
    total_tools: int


class SkillItem(BaseModel):
    id: str
    name: str
    description: str
    content: str
    revision: str
    edited: bool
    repo_changed_since_edit: bool


class SkillSaveRequest(BaseModel):
    content: str
    expected_revision: str


class ModeUpdateRequest(BaseModel):
    mode: Literal["live", "dry_run", "paused"]


class ModeResponse(BaseModel):
    mode: str


class FeishuTestRequest(BaseModel):
    webhook_url: str | None = None


class FeishuTestResponse(BaseModel):
    ok: bool
    status_code: int
    latency_ms: int
    message: str


class SafetyConfigPayload(BaseModel):
    escalation_keywords: list[str] = Field(default_factory=list)
    auto_escalate_on_fail: bool = True
    max_retries: int = 2
    ticket_blacklist: list[int] = Field(default_factory=list)
    requester_blacklist: list[str] = Field(default_factory=list)
    feishu_webhook_url: str = ""


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _utc(value: datetime | None) -> str:
    if value is None:
        return ""
    aware = value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
    return aware.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _elapsed_ms(start: datetime, end: datetime | None) -> int:
    """Milliseconds from ``start`` to ``end`` (now when unfinished), never negative.

    Naive datetimes (SQLite) are read as UTC, aware ones (Postgres) are converted.
    """
    s = start.replace(tzinfo=UTC) if start.tzinfo is None else start.astimezone(UTC)
    e = (end.replace(tzinfo=UTC) if end.tzinfo is None else end.astimezone(UTC)) if end else datetime.now(UTC)
    return max(0, int((e - s).total_seconds() * 1000))


def _run_duration_ms(run: RunRecordRow | None, job_status: str) -> int | None:
    """Processing time of the job's latest attempt, or None when there is none to show.

    Not the job's ``created_at``: a retried job keeps its original one, and a skipped
    queued job never ran. While the job is queued or in progress its run record, if
    any, belongs to an earlier attempt (a retry re-queues the same job), so there is
    no time yet. The attempt's own ``outcome.total_duration_ms`` comes first: the
    agent writes it on every finish, while ``started_at`` keeps the first attempt's.
    """
    if run is None or job_status == "queued" or job_status in _RUNNING_STATUSES:
        return None
    outcome = run.outcome if isinstance(run.outcome, dict) else {}
    total = outcome.get("total_duration_ms")
    if isinstance(total, (int, float)) and not isinstance(total, bool) and math.isfinite(total) and total >= 0:
        return int(total)
    if run.started_at is None:
        return None
    return _elapsed_ms(run.started_at, run.finished_at)


def _calc_duration(start: datetime | None, end: datetime | None) -> str:
    if start is None:
        return "-"
    m, remainder = divmod(_elapsed_ms(start, end) // 1000, 60)
    return f"{m}m {remainder}s" if m else f"{remainder}s"


def _mask_key(key: str | None) -> str:
    if not key or len(key) < 8:
        return "********"
    return f"{key[:6]}...{key[-4:]}"


def _get_skills_dir() -> Path:
    candidates = [
        Path("/app/skills"),
        Path.cwd() / "skills",
        Path.cwd().parent / "skills",
        Path.cwd().parent.parent / "skills",
    ]
    for c in candidates:
        if c.exists() and c.is_dir():
            return c
    return candidates[0]


_MCP_PROTOCOL_VERSION = "2026-07-28"


class _McpProbeError(ValueError):
    """A safe, user-visible MCP probe failure without upstream body content."""


def _mcp_result_from_response(body: str) -> dict[str, Any]:
    """Read the final JSON-RPC result from JSON or streamable HTTP SSE."""
    stripped = body.strip()
    if stripped.startswith("{"):
        try:
            message = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise _McpProbeError("Invalid MCP response") from exc
    else:
        message = None
        for frame in body.replace("\r\n", "\n").split("\n\n"):
            data = "\n".join(
                line[5:].lstrip() for line in frame.split("\n") if line.startswith("data:")
            ).strip()
            if not data or data == "[DONE]":
                continue
            try:
                candidate = json.loads(data)
            except json.JSONDecodeError:
                continue
            if isinstance(candidate, dict) and ("result" in candidate or "error" in candidate):
                message = candidate

    if not isinstance(message, dict):
        raise _McpProbeError("Invalid MCP response")
    if message.get("error") is not None:
        raise _McpProbeError("MCP protocol error")
    result = message.get("result")
    if not isinstance(result, dict) or result.get("isError"):
        raise _McpProbeError("Invalid MCP result")
    return result


def _mcp_tools_from_response(body: str) -> list[dict[str, Any]]:
    tools = _mcp_result_from_response(body).get("tools")
    if not isinstance(tools, list) or any(
        not isinstance(tool, dict) or not isinstance(tool.get("name"), str)
        for tool in tools
    ):
        raise _McpProbeError("Invalid MCP tool list")
    return tools


async def _probe_mcp_tools(
    client: httpx.AsyncClient, endpoint: str, credential: str
) -> list[dict[str, Any]]:
    if not credential:
        raise _McpProbeError("Credential not configured")
    response = await client.post(
        endpoint,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {credential}",
            "MCP-Protocol-Version": _MCP_PROTOCOL_VERSION,
            "MCP-Method": "tools/list",
        },
        json={
            "jsonrpc": "2.0",
            "id": "mesh-probe",
            "method": "tools/list",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": _MCP_PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {},
                }
            },
        },
        timeout=5.0,
    )
    if response.status_code != 200:
        raise _McpProbeError(f"HTTP {response.status_code}")
    return _mcp_tools_from_response(response.text)


# ---------------------------------------------------------------------------
# Endpoints: Traces & Runs
# ---------------------------------------------------------------------------

_TICKET_META_CACHE: dict[int, dict[str, str]] = {}

def _credential_value(name: str, *, for_mesh: bool = False) -> str:
    value = os.environ.get(name, "").strip()
    if value:
        return value.strip("\"'") if for_mesh else value
    credential_file = os.environ.get(
        "CASEWORK_CREDENTIAL_FILE", "/run/casework-credentials/credentials.env" if for_mesh else ""
    )
    candidates = [
        credential_file,
        "/run/casework-credentials/credentials.env",
        "/app/credentials.env",
        "/opt/zd-agent/greenfield/credentials/credentials.env",
    ]
    for path_str in candidates:
        if not path_str:
            continue
        path = Path(path_str)
        if not path.is_file():
            continue
        try:
            for line in path.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, raw = line.split("=", 1)
                if key.strip() == name:
                    value = raw.strip().strip("\"'")
                    if value or not for_mesh:
                        return value
        except Exception:
            continue
    return ""

def _count_run_tool_calls(run: Any) -> int:
    if not run:
        return 0
    if run.tool_calls is not None and isinstance(run.tool_calls, int):
        return run.tool_calls
    if not run.tool_call_records or not isinstance(run.tool_call_records, (list, tuple)):
        return 0
    return sum(
        1 for st in run.tool_call_records
        if isinstance(st, dict) and (st.get("type") == "tool_call" or st.get("tool_name") or st.get("toolName") or st.get("call_id"))
    )


def _run_reply(run: Any, outbox_body: str = "") -> tuple[str, Literal["public", "internal_draft"]]:
    """Return the reply this run produced and where it went.

    ``outbox_body`` must come from this run's own outbox message: a ticket's
    newest message can belong to an earlier run that answered another question.
    """
    outcome = run.outcome if run and isinstance(run.outcome, dict) else {}
    if outcome.get("internal_draft"):
        return _str_or_empty(outcome["internal_draft"]), "internal_draft"
    delivery = outcome.get("delivery")
    if isinstance(delivery, dict) and delivery.get("channel") == "zendesk-internal-note":
        # Runs recorded before internal_draft existed keep the delivered draft
        # only in the reviewed answer step.
        records = run.tool_call_records if isinstance(run.tool_call_records, list) else []
        answers = [_str_or_empty(st.get("text")) for st in records if isinstance(st, dict) and st.get("type") == "answer"]
        marker = "=== CUSTOMER REPLY ==="
        if answers and marker in answers[-1]:
            return answers[-1].split(marker, 1)[1].split("=== INTERNAL NOTE ===", 1)[0].strip(), "internal_draft"
        return "", "internal_draft"
    return _str_or_empty(outcome.get("final_reply")) or _str_or_empty(outcome.get("answer")) or outbox_body or "", "public"


def _str_or_empty(value: object) -> str:
    """Legacy run outcomes may hold non-string values; treat them as absent."""
    return value if isinstance(value, str) else ""


def _cancel_job(job: CaseJobRow, reason: str) -> None:
    """Cancel a job on an operator's behalf and release its lease."""
    now = datetime.now(UTC)
    job.status = "cancelled"
    job.dead_letter_reason = reason
    job.lease_owner = job.lease_expires_at = None
    job.finished_at = job.updated_at = now


# Job states that count as "in progress" for the list's status=running filter.
_RUNNING_STATUSES = ("claimed", "sandbox_creating", "running", "finalizing")
_DOCKER_SOCKET = Path("/var/run/docker.sock")


def _like_contains(term: str) -> str:
    """LIKE pattern matching ``term`` literally; pair with ``escape="\\"``."""
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"

async def _fetch_zendesk_ticket_meta(ticket_id: int) -> dict[str, str]:
    if ticket_id in _TICKET_META_CACHE:
        return _TICKET_META_CACHE[ticket_id]
    key = _credential_value("CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME")
    if not key:
        return {"subject": "", "message": "", "email": ""}
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            res = await client.post(
                os.environ.get(
                    "CASEWORK_OPENCONNECTOR_MCP_URL",
                    "https://open-connector.yyg066340.workers.dev/mcp",
                ),
                headers={
                    "Authorization": f"Bearer {key}",
                    "Content-Type": "application/json",
                    "Accept": "application/json, text/event-stream",
                    "MCP-Protocol-Version": _MCP_PROTOCOL_VERSION,
                    "MCP-Method": "tools/call",
                    "MCP-Name": "execute_action",
                },
                json={
                    "jsonrpc": "2.0",
                    "id": f"ticket-{ticket_id}",
                    "method": "tools/call",
                    "params": {
                        "_meta": {
                            "io.modelcontextprotocol/protocolVersion": _MCP_PROTOCOL_VERSION,
                            "io.modelcontextprotocol/clientCapabilities": {},
                        },
                        "name": "execute_action",
                        "arguments": {
                            "actionId": "zendesk_mcp.get_ticket",
                            "connectionName": "default",
                            "input": {"ticket_id": ticket_id},
                        },
                    },
                },
            )
            if res.status_code == 200:
                result = _mcp_result_from_response(res.text)
                payload = result.get("structuredContent")
                if payload is None:
                    payload = json.loads(result["content"][0]["text"])
                if payload.get("ok") is True and "success" in payload.get("data", {}):
                    payload = payload["data"]
                ticket_data = payload.get("data", {}).get("ticket")
                if payload.get("ok") is not False and payload.get("success") is not False and ticket_data:
                    subject = ticket_data.get("subject") or ""
                    desc = ticket_data.get("description") or ""
                    meta = {
                        "subject": subject,
                        "message": desc if desc else subject,
                        "email": str(ticket_data.get("requester_id") or "客户"),
                    }
                    _TICKET_META_CACHE[ticket_id] = meta
                    return meta
    except Exception:
        pass
    return {"subject": "", "message": "", "email": ""}


class StaffDeliveryResolution(BaseModel):
    message_id: str = Field(min_length=1, max_length=255, pattern=r"^[\w:-]+$")


def register_modern_routes(app: Any, transaction_scope: Any) -> None:
    router = APIRouter(prefix="/api", tags=["modern_admin"])

    @router.get("/deliveries/{delivery_id}")
    async def public_delivery(delivery_id: UUID) -> dict[str, Any]:
        async with transaction_scope() as session:
            result = await session.execute(select(
                PublicDelivery.delivery_id, PublicDelivery.job_id, PublicDelivery.ticket_id,
                PublicDelivery.status, PublicDelivery.started_at, PublicDelivery.confirmed_at,
                PublicDelivery.next_check_at,
            ).where(PublicDelivery.delivery_id == str(delivery_id)))
            row = result.mappings().one_or_none()
        if row is None:
            raise HTTPException(status_code=404, detail="Delivery not found")
        return dict(row)

    @router.post("/deliveries/{delivery_id}/staff-resolution")
    async def resolve_public_delivery(delivery_id: UUID, body: StaffDeliveryResolution, request: Request) -> dict[str, str]:
        async with transaction_scope() as session:
            ticket = (await session.execute(select(TicketState).join(
                PublicDelivery, PublicDelivery.ticket_id == TicketState.ticket_id
            ).where(PublicDelivery.delivery_id == str(delivery_id)).with_for_update(of=TicketState))).scalar_one_or_none()
            if ticket is None:
                raise HTTPException(status_code=404, detail="Delivery not found")
            delivery = (await session.execute(select(PublicDelivery).where(
                PublicDelivery.delivery_id == str(delivery_id)
            ).with_for_update())).scalar_one()
            if delivery.status == "staff_handled" and (delivery.receipt or {}).get("message_id") == body.message_id:
                return {"status": "staff_handled"}
            if delivery.status != "uncertain":
                raise HTTPException(status_code=409, detail="Only an uncertain delivery can be resolved by staff")
            now = datetime.now(UTC)
            delivery.status = "staff_handled"
            delivery.next_check_at = None
            delivery.updated_at = now
            delivery.receipt = {"source": "staff_attestation", "message_id": body.message_id,
                                "actor": getattr(request.state, "admin_actor", "local-admin"), "at": now.isoformat()}
            ticket.human_cancelled_at = now
            ticket.updated_at = now
            cursors = {cursor for msg in delivery.messages for cursor in msg.get("cursors", []) if isinstance(cursor, str)}
            if cursors:
                await session.execute(update(EventRecord).where(
                    EventRecord.ticket_id == ticket.ticket_id, EventRecord.message_id.in_(cursors),
                    EventRecord.customer_seq.is_not(None), EventRecord.answered_by_job_id.is_(None),
                ).values(answered_by_staff=True))
                first_pending = (await session.execute(select(func.min(EventRecord.customer_seq)).where(
                    EventRecord.ticket_id == ticket.ticket_id, EventRecord.answered_by_job_id.is_(None),
                    EventRecord.answered_by_staff.is_(False),
                ))).scalar_one()
                frontier = ticket.latest_customer_seq if first_pending is None else first_pending - 1
                if frontier > ticket.answered_customer_seq:
                    ticket.answered_customer_seq = frontier
                    ticket.answered_by_job_id = (await session.execute(select(EventRecord.answered_by_job_id).where(
                        EventRecord.ticket_id == ticket.ticket_id, EventRecord.customer_seq == frontier,
                    ))).scalar_one_or_none()
        return {"status": "staff_handled"}

    @router.get("/traces", response_model=TraceListResponse)
    async def list_traces(
        query: str = Query(default=""),
        status: str = Query(default=""),
        days: int | None = Query(default=None, ge=1),
    ) -> TraceListResponse:
        stmt = select_runs_with_ticket_state()
        if status == "running":
            stmt = stmt.where(CaseJobRow.status.in_(_RUNNING_STATUSES))
        elif status and status != "all":
            stmt = stmt.where(CaseJobRow.status == status)
        if days is not None:
            stmt = stmt.where(CaseJobRow.created_at >= datetime.now(UTC) - timedelta(days=days))
        term = query.strip()
        if term:
            pattern = _like_contains(term)
            stmt = stmt.where(or_(
                sql_cast(CaseJobRow.ticket_id, String).ilike(pattern, escape="\\"),
                CaseJobRow.job_id.ilike(pattern, escape="\\"),
                RunRecordRow.active_question["customer_message"].as_string().ilike(pattern, escape="\\"),
                RunRecordRow.active_question["requester_email"].as_string().ilike(pattern, escape="\\"),
            ))
        async with transaction_scope() as session:
            stmt = stmt.order_by(desc(CaseJobRow.created_at)).limit(200)
            res = await session.execute(stmt)
            rows = res.all()

            job_ids = [job.job_id for job, _run, _state in rows]
            outbox_res = await session.execute(
                select(OutboxMessage)
                .where(OutboxMessage.job_id.in_(job_ids))
                .order_by(OutboxMessage.created_at)
            )
            # Oldest first, so each job keeps its newest message.
            outbox_msgs = {msg.job_id: msg for msg in outbox_res.scalars().all()}
            journal = await session.execute(select(PublicDelivery.job_id, PublicDelivery.status)
                .where(PublicDelivery.job_id.in_(job_ids)))
            public_statuses = dict(journal.all())

        items: list[TraceListItem] = []
        now = datetime.now(UTC)
        for job, run, state in rows:
            active_q = (run.active_question if run and isinstance(run.active_question, dict) else {})
            outcome = (run.outcome if run and isinstance(run.outcome, dict) else {})

            customer_msg = (
                active_q.get("customer_message")
                or active_q.get("original_request")
                or active_q.get("question")
                or ""
            )
            if not customer_msg:
                meta = _TICKET_META_CACHE.get(job.ticket_id)
                if meta:
                    customer_msg = meta.get("subject") or meta.get("message") or ""

            email = active_q.get("requester_email") or ""
            model_used = active_q.get("model") or ""
            outbox_msg = outbox_msgs.get(job.job_id)
            reply, _reply_kind = _run_reply(run, outbox_msg.body if outbox_msg else "")
            delivery = outcome.get("delivery") or {}
            delivery_status = delivery.get("status") if isinstance(delivery, dict) else None
            delivery_status = public_statuses.get(job.job_id, delivery_status)
            if not delivery_status and outbox_msg:
                delivery_status = outbox_msg.status

            tool_count = _count_run_tool_calls(run)

            items.append(
                TraceListItem(
                    ticket_id=job.ticket_id,
                    job_id=job.job_id,
                    session_id=run.session_id if run else None,
                    status=job.status,
                    created_at=_utc(job.created_at),
                    finished_at=_utc(job.finished_at),
                    duration=_calc_duration(job.created_at, job.finished_at),
                    duration_ms=_run_duration_ms(run, job.status),
                    end_reason=_str_or_empty(outcome.get("error")) or job.dead_letter_reason or None,
                    customer_message=customer_msg,
                    requester_email=email,
                    model=model_used,
                    tool_calls_count=tool_count,
                    reply_preview=reply[:160] if reply else "",
                    delivery_status=delivery_status,
                    has_trace=bool(run and (tool_count > 0 or run.tool_call_records or reply)),
                    ticket_coverage=ticket_coverage(state, now=now),
                )
            )

        return TraceListResponse(items=items, total=len(items))

    @router.get("/traces/{ticket_id}")
    async def get_ticket_trace(ticket_id: int, job_id: str = Query(default="")) -> dict[str, Any]:
        async with transaction_scope() as session:
            stmt = (
                select_runs_with_ticket_state()
                .where(CaseJobRow.ticket_id == ticket_id)
                .order_by(desc(CaseJobRow.created_at))
            )
            if job_id:
                stmt = stmt.where(CaseJobRow.job_id == job_id)
            res = await session.execute(stmt)
            rows = res.all()

            if not rows:
                raise HTTPException(status_code=404, detail="Trace for ticket not found")

            # Without a job_id, pick the best job & run (prioritizing one that
            # ran tools, then one with an answer).
            best_job, best_run, state = rows[0]
            found = False
            for j, r, _state in rows:
                if r and _count_run_tool_calls(r) > 0:
                    best_job, best_run = j, r
                    found = True
                    break
            if not found:
                for j, r, _state in rows:
                    if r and _run_reply(r)[0]:
                        best_job, best_run = j, r
                        break

            outbox_res = await session.execute(
                select(OutboxMessage)
                .where(OutboxMessage.job_id == best_job.job_id)
                .order_by(desc(OutboxMessage.created_at))
            )
            outbox_msg = outbox_res.scalars().first()
            journal = (await session.execute(select(PublicDelivery.delivery_id, PublicDelivery.status)
                .where(PublicDelivery.job_id == best_job.job_id))).one_or_none()

        active_q = (best_run.active_question if best_run and isinstance(best_run.active_question, dict) else {})
        outcome = (best_run.outcome if best_run and isinstance(best_run.outcome, dict) else {})

        customer_message = (
            active_q.get("customer_message")
            or active_q.get("original_request")
            or active_q.get("question")
            or ""
        )
        if not customer_message:
            meta = await _fetch_zendesk_ticket_meta(ticket_id)
            customer_message = meta.get("message") or meta.get("subject") or ""

        requester_email = active_q.get("requester_email") or ""
        model_used = active_q.get("model") or ""

        final_reply, reply_kind = _run_reply(best_run, outbox_msg.body if outbox_msg else "")

        delivery = outcome.get("delivery")
        if journal is not None:
            delivery = {**(delivery if isinstance(delivery, dict) else {}), "channel": "browser-relay",
                        "delivery_id": journal.delivery_id, "status": journal.status}
        elif not delivery and outbox_msg:
            delivery = {
                "channel": "browser-relay",
                "status": outbox_msg.status,
            }

        error_reason = (
            outcome.get("error")
            or outcome.get("reason")
            or best_job.dead_letter_reason
            or None
        )

        duration_ms = _run_duration_ms(best_run, best_job.status)
        rounds = parse_rounds(outcome.get("rounds"))
        steps = normalize_steps(
            best_run.tool_call_records if best_run else None, rounds, final_reply,
        )

        return {
            "ticket_id": best_job.ticket_id,
            "job_id": best_job.job_id,
            "status": best_job.status,
            "created_at": _utc(best_job.created_at),
            "finished_at": _utc(best_job.finished_at),
            "duration": _calc_duration(best_job.created_at, best_job.finished_at),
            "duration_ms": duration_ms,
            "customer_message": customer_message,
            "requester_email": requester_email,
            "model": model_used,
            "steps": steps,
            "rounds": rounds,
            "final_reply": final_reply,
            "reply_kind": reply_kind,
            "delivery": delivery,
            "error": error_reason,
            "ticket_coverage": ticket_coverage(state, now=datetime.now(UTC)).model_dump(mode="json"),
        }

    @router.post("/traces/{job_id}/retry")
    async def retry_job(job_id: str) -> dict[str, Any]:
        async with transaction_scope() as session:
            state = (await session.execute(select(TicketState).join(
                CaseJobRow, TicketState.ticket_id == CaseJobRow.ticket_id
            ).where(CaseJobRow.job_id == job_id).with_for_update(of=TicketState))).scalar_one_or_none()
            if state is None:
                raise HTTPException(status_code=404, detail="Job not found")
            job = (await session.execute(select(CaseJobRow).where(
                CaseJobRow.job_id == job_id
            ).with_for_update())).scalar_one()
            if job.status == "queued":
                return {"ok": True, "job_id": job_id, "message": "Job already queued"}
            if job.status not in {"failed", "cancelled"} or job.generation != state.generation:
                raise HTTPException(status_code=409, detail="Only a failed or cancelled job from the current generation can retry")
            if not job.is_operator_mention:
                attempted = (await session.execute(select(PublicDelivery.delivery_id).where(
                    PublicDelivery.ticket_id == job.ticket_id,
                    (PublicDelivery.status.in_(("pending", "uncertain"))) |
                    ((PublicDelivery.job_id == job_id) & PublicDelivery.status.in_(("sent", "staff_handled"))),
                ).limit(1))).scalar_one_or_none()
                if attempted is not None:
                    raise HTTPException(status_code=409, detail=f"Check public delivery {attempted} before retrying")
                queued = (await session.execute(select(CaseJobRow.job_id).where(
                    CaseJobRow.ticket_id == job.ticket_id, CaseJobRow.status == "queued",
                    CaseJobRow.is_operator_mention.is_(False),
                ).limit(1))).scalar_one_or_none()
                if state.human_cancelled_at or queued:
                    raise HTTPException(status_code=409, detail="Ticket is under human control or already has a pending job")
            job.status = "queued"
            job.lease_owner = job.lease_expires_at = job.finished_at = job.dead_letter_reason = None
            job.updated_at = job.available_at = datetime.now(UTC)
            job.attempts = 0
        return {"ok": True, "job_id": job_id, "message": "Job re-queued successfully"}

    @router.post("/traces/{job_id}/skip")
    async def skip_job(job_id: str) -> dict[str, Any]:
        async with transaction_scope() as session:
            job = (await session.execute(select(CaseJobRow).where(
                CaseJobRow.job_id == job_id
            ).with_for_update())).scalar_one_or_none()
            if job is None:
                raise HTTPException(status_code=404, detail="Job not found")
            if job.status not in {"queued", "failed"}:
                raise HTTPException(status_code=409, detail="Only a queued or failed job can be skipped")
            _cancel_job(job, "skipped_by_operator")
        return {"ok": True, "job_id": job_id, "message": "Job skipped"}

    @router.post("/traces/{job_id}/escalate")
    async def escalate_job(job_id: str, request: Request) -> dict[str, Any]:
        # Lock order matches retry_job and resolve_public_delivery: the ticket
        # row first, then the job. The job is read unlocked only to find its ticket.
        async with transaction_scope() as session:
            ticket_id = (await session.execute(select(CaseJobRow.ticket_id).where(
                CaseJobRow.job_id == job_id
            ))).scalar_one_or_none()
            if ticket_id is None:
                raise HTTPException(status_code=404, detail="Job not found")
            state = (await session.execute(select(TicketState).where(
                TicketState.ticket_id == ticket_id
            ).with_for_update())).scalar_one_or_none()
            if state is None:
                await session.execute(insert(TicketState).values(ticket_id=ticket_id))
                state = (await session.execute(select(TicketState).where(
                    TicketState.ticket_id == ticket_id
                ).with_for_update())).scalar_one()
            if state.human_cancelled_at is not None:
                return {"ok": True, "ticket_id": ticket_id, "message": "Ticket already under human control"}
            job = (await session.execute(select(CaseJobRow).where(
                CaseJobRow.job_id == job_id
            ).with_for_update())).scalar_one()
            now = datetime.now(UTC)
            # Unique per escalation: a takeover that was lifted can be escalated again, and
            # the event and handoff primary keys must not collide. The pi-agent tells operator
            # handoffs apart by this prefix.
            handoff_id = f"handoff:operator:{job_id}:{uuid4().hex[:8]}"
            state.human_cancelled_at = now
            state.updated_at = now
            await session.execute(insert(EventRecord).values(
                event_id=handoff_id, ticket_id=ticket_id, source="admin", customer_origin="internal",
                event_type="human.handoff_requested_by_operator",
                payload={"job_id": job_id, "actor": getattr(request.state, "admin_actor", None) or "local-admin"},
                occurred_at=now, received_at=now,
            ))
            await session.execute(insert(HumanHandoffRow).values(
                handoff_id=handoff_id, ticket_id=ticket_id, acknowledge=False, customer_message=None,
                status="pending", attempts=0, available_at=now,
            ))
            if job.status in {"queued", "failed"}:
                _cancel_job(job, "escalated_by_operator")
        return {"ok": True, "ticket_id": ticket_id, "message": "Job escalated to human successfully"}

    # -----------------------------------------------------------------------
    # Endpoints: Model Studio & Live Ping
    # -----------------------------------------------------------------------

    @router.get("/settings/model")
    async def get_model_settings() -> dict[str, Any]:
        # This page is the only source of model settings. Until it is saved,
        # report an empty configuration rather than a built-in model.
        config = {
            "provider": "openai",
            "base_url": "",
            "model": "",
            "api_key_masked": "",
            "has_key": False,
            "reasoning_levels": None,
            "reasoning_effort": None,
            "refusal_fallback": False,
        }
        try:
            async with transaction_scope() as session:
                res = await session.execute(
                    text("SELECT value FROM system_settings WHERE key = 'model_config'")
                )
                row = res.first()
                if row and isinstance(row[0], dict):
                    val = row[0]
                    # Report the protocol the agent actually uses for the saved value.
                    config["provider"] = "anthropic" if val.get("provider") == "anthropic" else "openai"
                    config["refusal_fallback"] = config["provider"] == "anthropic" and val.get("refusal_fallback") is True
                    config["base_url"] = val.get("base_url", config["base_url"])
                    config["model"] = val.get("model", config["model"])
                    key = val.get("api_key") or ""
                    config["api_key_masked"] = _mask_key(key)
                    config["has_key"] = bool(key)
                    config["reasoning_levels"] = val.get("reasoning_levels")
                    config["reasoning_effort"] = val.get("reasoning_effort")
        except Exception:
            pass

        return config

    @router.post("/settings/model")
    async def save_model_settings(payload: ModelConfigPayload) -> dict[str, Any]:
        save_val = {
            "provider": payload.provider,
            "base_url": payload.base_url.rstrip("/"),
            "model": payload.model.strip(),
            "reasoning_levels": payload.reasoning_levels,
            "reasoning_effort": payload.reasoning_effort,
        }
        if payload.provider == "anthropic":
            save_val["refusal_fallback"] = payload.refusal_fallback
        if payload.api_key:
            save_val["api_key"] = payload.api_key.strip()
        else:
            # Keep the saved key only for the interface type and host it was saved for.
            saved_key = await _saved_model_key(payload.provider, payload.base_url)
            if saved_key:
                save_val["api_key"] = saved_key
            elif await _saved_model_key(None, None):
                raise HTTPException(
                    status_code=400,
                    detail="Enter the API key: the saved key belongs to another interface type or address",
                )

        async with transaction_scope() as session:
            await session.execute(
                text("""
                    INSERT INTO system_settings (key, value, updated_at)
                    VALUES ('model_config', :value, NOW())
                    ON CONFLICT (key) DO UPDATE SET
                        value = EXCLUDED.value,
                        updated_at = NOW()
                """),
                {"value": json.dumps(save_val)},
            )

        return {"ok": True, "message": "Model configuration saved and active."}

    async def _saved_model_key(provider: str | None, base_url: str | None) -> str | None:
        """The saved API key, if it was saved for this interface type and host.

        A key belongs to one service: never send it to another host or speak
        another protocol with it. ``None`` for both arguments skips the check.
        """
        try:
            async with transaction_scope() as session:
                res = await session.execute(
                    text("SELECT value FROM system_settings WHERE key = 'model_config'")
                )
                row = res.first()
        except Exception:
            return None
        if not row or not isinstance(row[0], dict) or not row[0].get("api_key"):
            return None
        saved = row[0]
        if provider is not None and _model_endpoint_identity(provider, base_url) != _model_endpoint_identity(
            saved.get("provider"), saved.get("base_url")
        ):
            return None
        return saved["api_key"]

    async def _model_test_key(payload: ModelTestRequest) -> str | None:
        if payload.api_key:
            return payload.api_key
        return await _saved_model_key(payload.provider, payload.base_url)

    def _responses_api_base(base_url: str) -> str:
        url = base_url.rstrip("/")
        return url if url.endswith("/v1") else url + "/v1"

    @router.post("/settings/model/test", response_model=ModelTestResponse)
    async def test_model_connection(payload: ModelTestRequest) -> ModelTestResponse:
        key = await _model_test_key(payload)
        if not key:
            return ModelTestResponse(ok=False, status_code=400, latency_ms=0, message="未配置 API Key")

        if payload.provider == "anthropic":
            result = await anthropic_model.ping(payload.base_url, payload.model, key)
            return ModelTestResponse(**asdict(result))

        url = _responses_api_base(payload.base_url)

        # Pi Agent uses the Responses API; the ping must exercise that same protocol.
        test_endpoint = f"{url}/responses"
        start = time.perf_counter()

        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {key}",
        }
        req_body = {
            "model": payload.model,
            "input": "Respond with 'pong'",
            "max_output_tokens": 256,
        }

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                res = await client.post(test_endpoint, headers=headers, json=req_body)
                latency = int((time.perf_counter() - start) * 1000)

                if res.status_code == 200:
                    data = res.json()
                    sample = data.get("output_text", "")
                    if not isinstance(sample, str) or not sample.strip():
                        sample = "\n".join(
                            content.get("text", "")
                            for item in data.get("output", [])
                            if isinstance(item, dict) and item.get("type") == "message"
                            for content in item.get("content", [])
                            if isinstance(content, dict) and content.get("type") == "output_text"
                            and isinstance(content.get("text"), str)
                        )
                    return ModelTestResponse(
                        ok=True,
                        status_code=res.status_code,
                        latency_ms=latency,
                        message="Connection successful",
                        sample_text=sample.strip()[:200],
                    )
                else:
                    return ModelTestResponse(
                        ok=False,
                        status_code=res.status_code,
                        latency_ms=latency,
                        message=f"Model endpoint returned HTTP {res.status_code}",
                    )
        except Exception:
            latency = int((time.perf_counter() - start) * 1000)
            return ModelTestResponse(
                ok=False,
                status_code=500,
                latency_ms=latency,
                message="Could not connect to the model endpoint",
            )

    @router.post("/settings/model/reasoning-levels", response_model=ReasoningLevelsResponse)
    async def detect_reasoning_levels(payload: ModelTestRequest) -> ReasoningLevelsResponse:
        # OpenAI-compatible APIs do not list the reasoning efforts a model
        # accepts, so ask the model itself: send each effort the way Pi Agent
        # would and keep the ones the endpoint does not reject.
        import asyncio

        key = await _model_test_key(payload)
        if not key:
            return ReasoningLevelsResponse(ok=False, message="未配置 API Key")

        if payload.provider == "anthropic":
            detected = await anthropic_model.reasoning_levels(payload.base_url, payload.model, key)
            return ReasoningLevelsResponse(**asdict(detected))

        endpoint = f"{_responses_api_base(payload.base_url)}/responses"
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {key}"}

        async def _probe(client: httpx.AsyncClient, effort: str) -> bool | str:
            """True/False when the endpoint accepted/rejected the effort, else why it could not tell."""
            body: dict[str, Any] = {
                "model": payload.model,
                "input": "Respond with 'pong'",
                "max_output_tokens": 16,
                "store": False,
            }
            if effort == "none":
                body["reasoning"] = {"effort": effort}
            else:
                body["reasoning"] = {"effort": effort, "summary": "auto"}
                body["include"] = ["reasoning.encrypted_content"]
            try:
                res = await client.post(endpoint, headers=headers, json=body)
            except Exception:
                return "无法连接"
            if res.status_code in (400, 422):
                return False
            if not res.is_success:
                return f"HTTP {res.status_code}"
            try:
                echoed = (res.json().get("reasoning") or {}).get("effort")
            except Exception:
                echoed = None
            # A gateway that silently rewrites the effort does not honour it.
            return not isinstance(echoed, str) or echoed == effort

        async with httpx.AsyncClient(timeout=30.0) as client:
            results = await asyncio.gather(*(_probe(client, effort) for effort in REASONING_EFFORTS.values()))

        failures = [r for r in results if isinstance(r, str)]
        if failures:
            return ReasoningLevelsResponse(ok=False, message=f"思考程度检测未完成（{failures[0]}），请确认连通性后重试")

        levels = [level for level, supported in zip(REASONING_EFFORTS, results, strict=True) if supported]
        if not levels:
            return ReasoningLevelsResponse(ok=True, message="该模型/网关不接受 reasoning.effort，将使用服务端默认思考程度")
        return ReasoningLevelsResponse(ok=True, levels=levels, message=f"检测到 {len(levels)} 档思考程度")

    # -----------------------------------------------------------------------
    # Endpoints: MCP Mesh (7 Services)
    # -----------------------------------------------------------------------

    MCP_SERVICES_SPEC = [
        {"id": "openconnector", "name": "openconnector", "label": "OpenConnector Read-only Investigation Gateway", "type": "query", "url": os.environ.get("CASEWORK_OPENCONNECTOR_MCP_URL", "https://open-connector.yyg066340.workers.dev/mcp"), "key_env": "CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME"},
        {"id": "zendesk-browser-relay", "name": "zendesk-browser-relay", "label": "Zendesk Browser Relay (Delivery)", "type": "action", "url": "https://zendesk.smlershou.top/zendesk-browser-relay", "key_env": "CASEWORK_BROWSER_RELAY_API_KEY"},
    ]

    @router.get("/mcp/mesh", response_model=McpMeshResponse)
    async def get_mcp_mesh() -> McpMeshResponse:
        import asyncio

        async def _probe_single(client: httpx.AsyncClient, spec: dict[str, str]) -> McpServiceStatus:
            key = _credential_value(spec["key_env"], for_mesh=True)
            start = time.perf_counter()
            online = False
            latency = 0
            tools: list[dict[str, Any]] = []
            err_msg: str | None = None

            auth_headers: dict[str, str] = {}
            if key:
                auth_headers["Authorization"] = f"Bearer {key}"

            try:
                if spec["type"] == "action":
                    res = await client.get(
                        f"{spec['url']}/health",
                        headers=auth_headers,
                        timeout=5.0,
                    )
                    latency = int((time.perf_counter() - start) * 1000)
                    online = res.status_code == 200
                    if online:
                        tools = [
                            {
                                "name": "send_zendesk_native_message",
                                "description": "Send a customer-visible Zendesk native messaging reply through server browser relay.",
                                "inputSchema": {
                                    "type": "object",
                                    "properties": {
                                        "ticket_id": {"type": "integer"},
                                        "body": {"type": "string"},
                                    },
                                    "required": ["ticket_id", "body"],
                                },
                            }
                        ]
                    else:
                        err_msg = f"HTTP {res.status_code}"
                else:
                    tools = await _probe_mcp_tools(client, spec["url"], key)
                    latency = int((time.perf_counter() - start) * 1000)
                    online = True
            except _McpProbeError as exc:
                latency = int((time.perf_counter() - start) * 1000)
                err_msg = str(exc)
            except httpx.TimeoutException:
                latency = int((time.perf_counter() - start) * 1000)
                err_msg = "Probe timed out"
            except Exception:
                latency = int((time.perf_counter() - start) * 1000)
                err_msg = "Connection probe failed"

            return McpServiceStatus(
                id=spec["id"],
                name=spec["name"],
                label=spec["label"],
                service_type=cast(Literal["query", "action"], spec["type"]),
                endpoint=spec["url"],
                online=online,
                latency_ms=latency,
                tool_count=len(tools),
                tools=tools,
                error=err_msg,
            )

        async with httpx.AsyncClient(timeout=6.0) as client:
            tasks = [_probe_single(client, spec) for spec in MCP_SERVICES_SPEC]
            results = await asyncio.gather(*tasks)

        total_tools = sum(s.tool_count for s in results)
        return McpMeshResponse(services=list(results), total_tools=total_tools)

    # -----------------------------------------------------------------------
    # Endpoints: Skills Management
    # -----------------------------------------------------------------------

    def _skill_store() -> SkillStore:
        return SkillStore(
            _get_skills_dir(),
            Path(os.environ.get("CASEWORK_SKILL_EDITS_DIR", "/app/skill-edits")),
        )

    def _skill_item(view: SkillView) -> SkillItem:
        return SkillItem(**asdict(view))

    def _skill_error(error: Exception) -> HTTPException:
        if isinstance(error, SkillNotFound):
            return HTTPException(status_code=404, detail="技能不存在")
        if isinstance(error, SkillValidationError):
            return HTTPException(status_code=400, detail=str(error))
        if isinstance(error, SkillConflict):
            return HTTPException(status_code=409, detail="技能已被其他人修改，请刷新后重试")
        return HTTPException(status_code=503, detail="技能修改目录不可写，请检查部署")

    _SKILL_ERRORS = (SkillNotFound, SkillValidationError, SkillConflict, SkillEditsUnavailable)

    @router.get("/skills")
    def list_skills() -> list[SkillItem]:
        return [_skill_item(view) for view in _skill_store().list()]

    @router.put("/skills/{skill_id}")
    def update_skill(skill_id: str, payload: SkillSaveRequest) -> SkillItem:
        try:
            return _skill_item(
                _skill_store().save(skill_id, payload.content, payload.expected_revision)
            )
        except _SKILL_ERRORS as error:
            raise _skill_error(error) from error

    @router.delete("/skills/{skill_id}/edit")
    def restore_skill(skill_id: str) -> SkillItem:
        try:
            return _skill_item(_skill_store().restore(skill_id))
        except _SKILL_ERRORS as error:
            raise _skill_error(error) from error

    # -----------------------------------------------------------------------
    # Endpoints: Emergency Control & Run Mode
    # -----------------------------------------------------------------------

    @router.get("/control/mode", response_model=ModeResponse)
    async def get_control_mode() -> ModeResponse:
        mode = os.environ.get("CASEWORK_DELIVERY_MODE", "live")
        try:
            async with transaction_scope() as session:
                res = await session.execute(
                    text("SELECT value FROM system_settings WHERE key = 'control_mode'")
                )
                row = res.first()
                if row and isinstance(row[0], dict) and "mode" in row[0]:
                    mode = row[0]["mode"]
        except Exception:
            pass
        return ModeResponse(mode=mode)

    @router.post("/control/mode")
    async def set_control_mode(payload: ModeUpdateRequest) -> dict[str, Any]:
        async with transaction_scope() as session:
            await session.execute(
                text("""
                    INSERT INTO system_settings (key, value, updated_at)
                    VALUES ('control_mode', :value, NOW())
                    ON CONFLICT (key) DO UPDATE SET
                        value = EXCLUDED.value,
                        updated_at = NOW()
                """),
                {"value": json.dumps({"mode": payload.mode})},
            )
        return {"ok": True, "mode": payload.mode}

    # -----------------------------------------------------------------------
    # Endpoints: Safety & Feishu Notifications
    # -----------------------------------------------------------------------

    @router.get("/settings/safety", response_model=SafetyConfigPayload)
    async def get_safety_settings() -> SafetyConfigPayload:
        cfg = SafetyConfigPayload(
            escalation_keywords=["退款", "投诉", "律师", "人工", "差评", "找经理", "赔偿", "暂停服务", "transfer to human", "live agent"],
            auto_escalate_on_fail=True,
            max_retries=2,
            ticket_blacklist=[4308],
            requester_blacklist=[],
            feishu_webhook_url=os.environ.get("FEISHU_WEBHOOK_URL", ""),
        )
        try:
            async with transaction_scope() as session:
                res = await session.execute(
                    text("SELECT value FROM system_settings WHERE key = 'safety_config'")
                )
                row = res.first()
                if row and isinstance(row[0], dict):
                    return SafetyConfigPayload(**row[0])
        except Exception:
            pass
        return cfg

    @router.post("/settings/safety")
    async def save_safety_settings(payload: SafetyConfigPayload) -> dict[str, Any]:
        async with transaction_scope() as session:
            await session.execute(
                text("""
                    INSERT INTO system_settings (key, value, updated_at)
                    VALUES ('safety_config', :value, NOW())
                    ON CONFLICT (key) DO UPDATE SET
                        value = EXCLUDED.value,
                        updated_at = NOW()
                """),
                {"value": json.dumps(payload.model_dump())},
            )
        return {"ok": True, "message": "Safety settings saved successfully"}

    @router.post("/settings/feishu/test", response_model=FeishuTestResponse)
    async def test_feishu_webhook(payload: FeishuTestRequest) -> FeishuTestResponse:
        url = (payload.webhook_url or "").strip() or os.environ.get("FEISHU_WEBHOOK_URL", "")
        if not url:
            raise HTTPException(status_code=400, detail="Feishu Webhook URL is not configured")
        card = {
            "msg_type": "interactive",
            "card": {
                "header": {
                    "title": {"tag": "plain_text", "content": "🔔 Zendesk AI Agent - 飞书告警通道测试"},
                    "template": "blue",
                },
                "elements": [
                    {
                        "tag": "div",
                        "text": {
                            "tag": "lark_md",
                            "content": f"**状态**: ✅ 连通成功\n**时间**: {datetime.now(UTC).strftime('%Y-%m-%d %H:%M:%S UTC')}\n**来源**: Admin 控制台安全告警模块",
                        },
                    }
                ],
            },
        }
        start = time.perf_counter()
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                res = await client.post(url, json=card)
                latency = int((time.perf_counter() - start) * 1000)
                if res.status_code == 200:
                    return FeishuTestResponse(ok=True, status_code=200, latency_ms=latency, message="测试卡片推送成功")
                return FeishuTestResponse(ok=False, status_code=res.status_code, latency_ms=latency, message=f"飞书返回错误码 {res.status_code}")
        except Exception as exc:
            return FeishuTestResponse(ok=False, status_code=500, latency_ms=int((time.perf_counter() - start) * 1000), message=str(exc))

    @router.get("/logs/live")
    async def get_live_logs(tail: int = 150) -> dict[str, Any]:
        lines: list[str] = []
        if _DOCKER_SOCKET.exists():  # noqa: ASYNC240
            try:
                transport = httpx.AsyncHTTPTransport(uds=str(_DOCKER_SOCKET))
                async with httpx.AsyncClient(transport=transport) as client:
                    res = await client.get(
                        f"http://localhost/containers/casework-greenfield-pi-agent-1/logs?stdout=1&stderr=1&tail={tail}&timestamps=1",
                        timeout=5.0,
                    )
                    if res.status_code == 200:
                        raw_bytes = res.content
                        idx = 0
                        while idx < len(raw_bytes):
                            if idx + 8 <= len(raw_bytes):
                                size = int.from_bytes(raw_bytes[idx + 4 : idx + 8], byteorder="big")
                                line_content = raw_bytes[idx + 8 : idx + 8 + size].decode("utf-8", errors="replace")
                                lines.extend(line_content.splitlines())
                                idx += 8 + size
                            else:
                                break
            except Exception:
                pass

        return {"lines": lines, "total": len(lines), "available": bool(lines)}

    # Mount modern routes
    app.include_router(router)
