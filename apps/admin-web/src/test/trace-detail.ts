import type { TextStep, ThinkingStep, ToolStep, TraceDetail } from '../api/contracts'

/** A finished, answered run with no steps and no round data. Tests override what they need. */
export function traceDetail(overrides: Partial<TraceDetail> = {}): TraceDetail {
  return {
    ticket_id: 42,
    job_id: 'job-42',
    status: 'completed',
    created_at: '2026-12-04T10:00:03Z',
    finished_at: '2026-12-04T10:00:28Z',
    duration_ms: 25_000,
    customer_message: 'Why is my workflow returning 500?',
    requester_email: 'customer@acme.com',
    model: 'gpt-5.2',
    steps: [],
    rounds: null,
    final_reply: 'Please raise the node timeout.',
    reply_kind: 'public',
    delivery: { channel: 'browser-relay', status: 'sent', delivery_id: 'd1' },
    error: null,
    ticket_coverage: {
      status: 'answered',
      latest_customer_seq: 1,
      latest_customer_at: null,
      answered_customer_seq: 1,
      answered_by_job_id: 'job-42',
      pending_age_seconds: null,
      human_takeover: false,
      human_cancelled_at: null,
    },
    ...overrides,
  }
}

export function toolStep(overrides: Partial<ToolStep> = {}): ToolStep {
  return {
    type: 'tool_call',
    toolName: 'zendesk_get_ticket',
    display_name: null,
    service: 'zendesk',
    arguments: { ticket_id: 42 },
    result: { ok: true },
    status: 'succeeded',
    duration_ms: 1_800,
    evidence_ids: [],
    call_id: 'call-1',
    round: 1,
    ...overrides,
  }
}

export function thinkingStep(overrides: Partial<ThinkingStep> = {}): ThinkingStep {
  return { type: 'thinking', thinking: 'Look at the ticket first.', round: 1, ...overrides }
}

export function textStep(overrides: Partial<TextStep> = {}): TextStep {
  return { type: 'text', text: 'Checking the logs.', round: 1, ...overrides }
}
