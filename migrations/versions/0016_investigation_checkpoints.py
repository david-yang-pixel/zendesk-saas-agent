"""Persist the latest complete investigation checkpoint per ticket generation."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0016_investigation_checkpoints"
down_revision = "0015_handoff_resume"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # A bounded digest of evidence checks and observed reads. It holds no model
    # thinking, drafts, attachment bytes or credentials. Writers hold the job lease.
    op.create_table(
        "investigation_checkpoints",
        sa.Column("ticket_id", sa.BigInteger(), nullable=False),
        sa.Column("generation", sa.BigInteger(), nullable=False),
        sa.Column("job_id", sa.String(255), nullable=False),
        sa.Column("lease_owner", sa.String(255), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("digest", postgresql.JSONB(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.PrimaryKeyConstraint("ticket_id", "generation", name="pk_investigation_checkpoints"),
        sa.CheckConstraint("generation > 0 AND version > 0", name="ck_investigation_checkpoints_positive"),
    )


def downgrade() -> None:
    op.drop_table("investigation_checkpoints")
