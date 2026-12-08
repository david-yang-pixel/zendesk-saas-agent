import type pg from 'pg';
import type { ClaimedJob } from './types.js';

export type TerminalStatus = 'completed' | 'cancelled' | 'failed' | 'awaiting_customer';
export interface RunOutcome {
  status: TerminalStatus;
  startedAt: Date;
  reason?: string;
  trace?: any;
  delivery?: unknown;
  internalDraft?: string;
}

// Delivery reconciliation returns the status already stored in run_records. It can
// include human_takeover when a person took over during the relay request.
type PersistedDeliveryOutcome = Omit<RunOutcome, 'status' | 'delivery'> & {
  status: string;
  delivery: { channel: 'browser-relay'; status: 'sent' | 'uncertain'; delivery_id: string };
};

async function recordRun(pool: Pick<pg.Pool, 'query'>, job: ClaimedJob, outcome: RunOutcome | PersistedDeliveryOutcome): Promise<void> {
  const finishedAt = new Date();
  const sessionId = `pi-session-${job.job_id}`;
  const toolCallsCount = outcome.trace?.toolCalls?.length ?? 0;
  const toolCallRecords = outcome.trace?.steps ?? [];
  const activeQuestion = {
    ticket_id: job.ticket_id,
    customer_message: outcome.trace?.customerMessage ?? '',
    requester_email: outcome.trace?.requesterEmail ?? '',
    model: outcome.trace?.model ?? '',
  };
  const storedOutcome = {
    status: outcome.status,
    final_reply: outcome.trace?.finalReply ?? '',
    internal_draft: outcome.internalDraft ?? '',
    delivery: outcome.delivery ?? null,
    error: outcome.reason ?? null,
    total_duration_ms: outcome.trace?.totalDurationMs ?? (finishedAt.getTime() - outcome.startedAt.getTime()),
    rounds: outcome.trace?.rounds ?? null,
    tokens: outcome.trace?.tokens ?? null,
  };

  // Best-effort, as before the refactor: a failed write is logged and never changes how the job ends.
  try {
    await pool.query(
      `
      INSERT INTO run_records (
        session_id, job_id, ticket_id, generation, status,
        tool_calls, tool_call_records, active_question, outcome,
        created_at, started_at, finished_at, updated_at
      )
      VALUES (CASE WHEN length($2::text) <= 244 THEN $1 ELSE (SELECT session_id FROM case_jobs WHERE job_id = $2) END,
        $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
      ON CONFLICT (job_id) DO UPDATE SET
        status = EXCLUDED.status,
        tool_calls = EXCLUDED.tool_calls,
        tool_call_records = EXCLUDED.tool_call_records,
        active_question = EXCLUDED.active_question,
        outcome = EXCLUDED.outcome,
        finished_at = EXCLUDED.finished_at,
        updated_at = NOW()
      WHERE run_records.outcome->'delivery'->>'status' IS DISTINCT FROM 'sent'
        OR EXCLUDED.outcome->'delivery'->>'status' = 'sent'
    `,
      [
        sessionId,
        job.job_id,
        job.ticket_id,
        job.generation || 1,
        outcome.status,
        toolCallsCount,
        JSON.stringify(toolCallRecords),
        JSON.stringify(activeQuestion),
        JSON.stringify(storedOutcome),
        outcome.startedAt,
        outcome.startedAt,
        finishedAt,
      ]
    );
    console.log(`[Worker] Persisted trace and outcome to run_records for job ${job.job_id} (status=${outcome.status})`);
  } catch (err: any) {
    console.error(`[Worker] Error recording outcome in run_records:`, err.message);
  }
}

// The delivery transaction already ended the job and persisted its receipt.
export async function recordPublicDeliveryTrace(pool: Pick<pg.Pool, 'query'>, job: ClaimedJob, outcome: PersistedDeliveryOutcome): Promise<void> {
  await recordRun(pool, job, outcome);
}

export async function finish(pool: Pick<pg.Pool, 'query'>, job: ClaimedJob, outcome: RunOutcome): Promise<void> {
  await recordRun(pool, job, outcome);
  await endJob(pool, job, outcome.status, outcome.reason);
}

export async function endJob(pool: Pick<pg.Pool, 'query'>, job: ClaimedJob, status: TerminalStatus, reason?: string): Promise<void> {
  await pool.query(`
    UPDATE case_jobs
    SET status = $4, dead_letter_reason = $5, finished_at = NOW(), updated_at = NOW(),
        lease_owner = NULL, lease_expires_at = NULL
    WHERE job_id = $1 AND lease_owner = $2 AND attempts = $3 AND status = 'running'
  `, [job.job_id, job.lease_owner, job.attempts, status, reason?.slice(0, 1024) ?? null]);
}
