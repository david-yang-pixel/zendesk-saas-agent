"""Current ticket coverage for admin traces."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class TicketCoverage(BaseModel):
    """Current ticket-level coverage, independent of any selected run."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    status: Literal["unknown", "pending", "answered"] = "unknown"
    latest_customer_seq: int | None = None
    latest_customer_at: datetime | None = None
    answered_customer_seq: int | None = None
    answered_by_job_id: str | None = None
    pending_age_seconds: int | None = Field(default=None, ge=0)
    human_takeover: bool | None = None
    human_cancelled_at: datetime | None = None
