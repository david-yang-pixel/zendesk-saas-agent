import type { TicketCoverage } from '../api/contracts'

export type TicketAction = 'retry' | 'skip' | 'escalate'
export interface ActionState { enabled: boolean; reasonKey: string | null }

const RETRYABLE = new Set(['failed', 'cancelled'])
const SKIPPABLE = new Set(['queued', 'failed'])

function state(enabled: boolean, reasonKey: string): ActionState {
  return { enabled, reasonKey: enabled ? null : reasonKey }
}

/**
 * Which of the header buttons can be used for a run (spec 6.1.6). `reasonKey` names the
 * message that explains a disabled button.
 */
export function actionAvailability(item: { status: string; ticket_coverage: TicketCoverage }): Record<TicketAction, ActionState> {
  return {
    retry: state(RETRYABLE.has(item.status), 'tickets.actions.retry_disabled'),
    skip: state(SKIPPABLE.has(item.status), 'tickets.actions.skip_disabled'),
    escalate: state(item.ticket_coverage?.human_takeover !== true, 'tickets.actions.escalate_disabled'),
  }
}
