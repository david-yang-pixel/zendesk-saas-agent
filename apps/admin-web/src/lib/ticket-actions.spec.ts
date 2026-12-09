import { describe, expect, it } from 'vitest'
import type { TicketCoverage } from '../api/contracts'
import { actionAvailability } from './ticket-actions'

const coverage = (humanTakeover: boolean | null): TicketCoverage => ({
  status: 'unknown',
  latest_customer_seq: null,
  latest_customer_at: null,
  answered_customer_seq: null,
  answered_by_job_id: null,
  pending_age_seconds: null,
  human_takeover: humanTakeover,
  human_cancelled_at: null,
})

// Spec 5.5 statuses, plus one the API might add later. [retry, skip] per status.
const BY_STATUS: Array<[string, boolean, boolean]> = [
  ['queued', false, true],
  ['claimed', false, false],
  ['sandbox_creating', false, false],
  ['running', false, false],
  ['finalizing', false, false],
  ['completed', false, false],
  ['awaiting_customer', false, false],
  ['human_takeover', false, false],
  ['failed', true, true],
  ['cancelled', true, false],
  ['something_new', false, false],
]

describe('actionAvailability (spec 6.1.6)', () => {
  describe.each([true, false, null])('human_takeover %s', (takeover) => {
    it.each(BY_STATUS)('%s', (status, retry, skip) => {
      const result = actionAvailability({ status, ticket_coverage: coverage(takeover) })
      expect(result.retry.enabled).toBe(retry)
      expect(result.skip.enabled).toBe(skip)
      expect(result.escalate.enabled).toBe(takeover !== true)
    })
  })

  it('gives a reason only for what is disabled', () => {
    const failed = actionAvailability({ status: 'failed', ticket_coverage: coverage(false) })
    expect(failed.retry.reasonKey).toBeNull()
    expect(failed.skip.reasonKey).toBeNull()
    expect(failed.escalate.reasonKey).toBeNull()

    const running = actionAvailability({ status: 'running', ticket_coverage: coverage(true) })
    expect(running.retry.reasonKey).toBe('tickets.actions.retry_disabled')
    expect(running.skip.reasonKey).toBe('tickets.actions.skip_disabled')
    expect(running.escalate.reasonKey).toBe('tickets.actions.escalate_disabled')
  })
})
