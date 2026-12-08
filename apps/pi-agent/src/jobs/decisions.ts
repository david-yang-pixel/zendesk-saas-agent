import type { FinalCheckDecision } from '../customer-updates.js';
import type { CustomerCoverage } from '../job-queue.js';
import type { ReadCustomerMessage } from '../ticket-context.js';
import type { TicketRead } from './types.js';

export type StopReason =
  | 'human_takeover' | 'human_request' | 'ticket_assigned_to_human' | 'ticket_status_ineligible'
  | 'customer_message_already_answered' | 'customer_message_identity_unconfirmed'
  | 'waiting_for_ticket_state' | 'waiting_for_conversation_snapshot';

export function stopReasonFor(details: Pick<TicketRead, 'hasRequestedHuman' | 'eligibility'>):
  'human_request' | 'ticket_assigned_to_human' | 'ticket_status_ineligible' | undefined {
  if (details.hasRequestedHuman) return 'human_request';
  if (details.eligibility === 'assigned_to_human') return 'ticket_assigned_to_human';
  if (details.eligibility === 'status_ineligible') return 'ticket_status_ineligible';
  return undefined;
}

export type BeforeRunVerdict =
  | { action: 'proceed' }
  | { action: 'handoff' }
  | { action: 'defer'; reason: 'waiting_for_conversation_snapshot' | 'waiting_for_ticket_state' }
  | { action: 'end'; status: 'cancelled' | 'awaiting_customer'; reason?: string };

function missingFromHistory(details: TicketRead, coverage: CustomerCoverage, readCursors: ReadonlySet<string>) {
  // Every known unanswered message must be readable before it is answered.
  const visible = details.visibleCustomerCursors;
  return visible && [...coverage.pendingCursors].some(cursor => !visible.has(cursor) && !readCursors.has(cursor));
}

function admittedDuringRead(coverage: CustomerCoverage, afterRead: CustomerCoverage, readCursors: ReadonlySet<string>) {
  return afterRead.pending.some(({ seq, cursor }) => seq > coverage.latestSeq && (!cursor || !readCursors.has(cursor)));
}

function unidentifiedPendingLooksAnswered(details: TicketRead, coverage: CustomerCoverage, expected: string | null) {
  return details.isAlreadyAnswered && (expected === null || !coverage.coveredCursors.has(expected)) &&
    coverage.pending.some(({ cursor }) => !cursor);
}

export function judgeBeforeRun(input: {
  details: TicketRead; coverage: CustomerCoverage; afterRead: CustomerCoverage; expected: string | null;
}): BeforeRunVerdict {
  const { details, coverage, afterRead, expected } = input;
  if (details.hasRequestedHuman) return { action: 'handoff' };
  const readCursors = new Set(details.readCustomerMessages?.flatMap(message => message.cursors));
  if (missingFromHistory(details, coverage, readCursors) || admittedDuringRead(coverage, afterRead, readCursors) ||
      unidentifiedPendingLooksAnswered(details, coverage, expected)) {
    return { action: 'defer', reason: 'waiting_for_conversation_snapshot' };
  }
  if (details.isAlreadyAnswered) return { action: 'end', status: 'cancelled', reason: 'customer_message_already_answered' };
  if (details.unrepliedCount === 0) return { action: 'end', status: 'awaiting_customer' };
  if (details.eligibility === 'unknown') return { action: 'defer', reason: 'waiting_for_ticket_state' };
  const reason = stopReasonFor(details);
  if (reason) return { action: 'end', status: 'cancelled', reason };
  return { action: 'proceed' };
}

export interface DeliveryPlan { messages: ReadCustomerMessage[]; startingSeq: bigint }
export type FinalCheckVerdict = FinalCheckDecision<never> & { reason?: StopReason };

export function judgeFinalCheck(input: {
  humanCancelled: boolean; details: TicketRead; latest: CustomerCoverage;
  draftedCursors: readonly (readonly string[])[]; consumed: ReadonlySet<string>;
}): FinalCheckVerdict {
  if (input.humanCancelled) return { action: 'stop', reason: 'human_takeover' };
  const { details, latest, draftedCursors, consumed } = input;
  const reason = stopReasonFor(details);
  if (reason) return { action: 'stop', reason };
  if (details.eligibility === 'unknown') return { action: 'stop', reason: 'waiting_for_ticket_state' };
  const unreplied = details.unrepliedMessages ?? [];
  if (unreplied.some(message => !message.cursors.length)) return { action: 'stop', reason: 'customer_message_identity_unconfirmed' };
  // A drafted message that is no longer unreplied was answered by someone else meanwhile.
  const drafted = draftedCursors.filter(cursors => cursors.length);
  if (drafted.some(cursors => !unreplied.some(message => message.cursors.some(cursor => cursors.includes(cursor))))) {
    return { action: 'stop', reason: 'customer_message_already_answered' };
  }
  if (unreplied.some(message => !message.cursors.some(cursor => consumed.has(cursor)))) return { action: 'revise' };
  if (latest.pending.some(({ cursor }) => cursor && !consumed.has(cursor))) {
    return { action: 'stop', reason: 'waiting_for_conversation_snapshot' };
  }
  return { action: 'deliver', plan: {
    messages: unreplied.map(({ cursors, occurredAt }) => ({ cursors, occurredAt })), startingSeq: latest.latestSeq,
  } };
}
