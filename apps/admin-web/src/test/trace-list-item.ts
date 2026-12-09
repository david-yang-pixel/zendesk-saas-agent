import type { TraceListItem } from '../api/contracts'

/** A finished, answered list row. Tests override what they need. */
export function listItem(ticketId: number, patch: Partial<TraceListItem> = {}): TraceListItem {
  return {
    ticket_id: ticketId,
    job_id: `job-${ticketId}`,
    status: 'completed',
    created_at: '2026-12-04T10:00:03Z',
    finished_at: '2026-12-04T10:00:28Z',
    duration_ms: 25_000,
    customer_message: `Message of ${ticketId}`,
    requester_email: 'customer@acme.com',
    model: 'gpt-5.2',
    tool_calls_count: 0,
    reply_preview: '',
    delivery_status: null,
    end_reason: null,
    ticket_coverage: {
      status: 'answered',
      latest_customer_seq: 1,
      latest_customer_at: null,
      answered_customer_seq: 1,
      answered_by_job_id: `job-${ticketId}`,
      pending_age_seconds: null,
      human_takeover: false,
      human_cancelled_at: null,
    },
    ...patch,
  }
}
