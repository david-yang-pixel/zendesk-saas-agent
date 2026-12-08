import { describe, expect, it } from 'vitest';
import type { CustomerCoverage } from '../job-queue.js';
import { judgeBeforeRun, judgeFinalCheck } from './decisions.js';
import type { TicketRead } from './types.js';

const message = { cursors: ['a', 'alias'], text: 'Hello', attachments: [], requestsHuman: false, occurredAt: '2026-01-01' };

function ticket(overrides: Partial<TicketRead> = {}): TicketRead {
  return {
    message: message.text, conversationContext: '', attachments: [], customerEventsCount: 1,
    hasRequestedHuman: false, latestRequestedHuman: false, isAlreadyAnswered: false, hasSupportReply: false,
    unrepliedCount: 1, contactFormOnly: false, readCustomerMessages: [message], unrepliedMessages: [message],
    ticketState: null, visibleCustomerCursors: new Set(message.cursors), staffAnsweredCursors: [],
    observedResume: null, eligibility: 'eligible', ...overrides,
  };
}

function coverage(overrides: Partial<CustomerCoverage> = {}): CustomerCoverage {
  return { latestSeq: 1n, pending: [], pendingCursors: new Set(), coveredCursors: new Set(), ...overrides };
}

const before = { details: ticket(), coverage: coverage(), afterRead: coverage(), expected: null };
const final = { humanCancelled: false, details: ticket(), latest: coverage(), draftedCursors: [['a'], []], consumed: new Set(['alias']) };

describe('judgeFinalCheck', () => {
  it('stops the final check for a human takeover before reading anything else', () => {
    expect(judgeFinalCheck({ ...final, humanCancelled: true, get details(): TicketRead { throw new Error('unexpected read'); } }))
      .toEqual({ action: 'stop', reason: 'human_takeover' });
  });

  it('stops the final check for a human request, then an assignment, then an ineligible status', () => {
    for (const [hasRequestedHuman, eligibility, reason] of [
      [true, 'assigned_to_human', 'human_request'], [false, 'assigned_to_human', 'ticket_assigned_to_human'],
      [false, 'status_ineligible', 'ticket_status_ineligible'],
    ] as const) {
      expect(judgeFinalCheck({ ...final, details: ticket({ hasRequestedHuman, eligibility }) })).toEqual({ action: 'stop', reason });
    }
  });

  it('stops with waiting_for_ticket_state when eligibility is unknown', () => {
    expect(judgeFinalCheck({ ...final, details: ticket({ eligibility: 'unknown' }) })).toEqual({ action: 'stop', reason: 'waiting_for_ticket_state' });
  });

  it('stops with customer_message_identity_unconfirmed when an unreplied message has no cursor', () => {
    expect(judgeFinalCheck({ ...final, details: ticket({ unrepliedMessages: [{ ...message, cursors: [] }] }) }))
      .toEqual({ action: 'stop', reason: 'customer_message_identity_unconfirmed' });
  });

  it('stops with customer_message_already_answered when a drafted message is no longer unreplied', () => {
    expect(judgeFinalCheck({ ...final, draftedCursors: [['a'], ['b']] })).toEqual({ action: 'stop', reason: 'customer_message_already_answered' });
  });

  it('asks for a revision when an unreplied message was not consumed', () => {
    expect(judgeFinalCheck({ ...final, consumed: new Set(), latest: coverage({ pending: [{ seq: 2n, cursor: 'b' }] }) })).toEqual({ action: 'revise' });
  });

  it('stops with waiting_for_conversation_snapshot when a pending cursor was not consumed', () => {
    expect(judgeFinalCheck({ ...final, latest: coverage({ pending: [{ seq: 2n, cursor: 'b' }] }) }))
      .toEqual({ action: 'stop', reason: 'waiting_for_conversation_snapshot' });
  });

  it('delivers with a plan of the unreplied messages and the latest sequence', () => {
    expect(judgeFinalCheck({ ...final, latest: coverage({ latestSeq: 8n }) })).toEqual({ action: 'deliver', plan: {
      messages: [{ cursors: message.cursors, occurredAt: message.occurredAt }], startingSeq: 8n,
    } });
  });
});

describe('judgeBeforeRun', () => {
  it('hands off before anything else when the conversation requests a human', () => {
    expect(judgeBeforeRun({ ...before, details: ticket({ hasRequestedHuman: true, isAlreadyAnswered: true }) })).toEqual({ action: 'handoff' });
  });

  it.each(['missingFromHistory', 'admittedDuringRead', 'unidentifiedPendingLooksAnswered'] as const)('defers while history has not caught up (%s)', condition => {
    const inputs = {
      missingFromHistory: { coverage: coverage({ pendingCursors: new Set(['b']) }) },
      admittedDuringRead: { afterRead: coverage({ pending: [{ seq: 2n, cursor: 'b' }] }) },
      unidentifiedPendingLooksAnswered: { details: ticket({ isAlreadyAnswered: true }), coverage: coverage({ pending: [{ seq: 1n, cursor: null }] }) },
    };
    expect(judgeBeforeRun({ ...before, ...inputs[condition] })).toEqual({ action: 'defer', reason: 'waiting_for_conversation_snapshot' });
  });

  it('ends as already answered, then as awaiting customer when nothing is unreplied', () => {
    const details = ticket({ unrepliedCount: 0, eligibility: 'unknown' });
    expect(judgeBeforeRun({ ...before, details: { ...details, isAlreadyAnswered: true } })).toEqual({ action: 'end', status: 'cancelled', reason: 'customer_message_already_answered' });
    expect(judgeBeforeRun({ ...before, details })).toEqual({ action: 'end', status: 'awaiting_customer' });
  });

  it('defers for unknown eligibility and ends for an assignment or an ineligible status', () => {
    expect(judgeBeforeRun({ ...before, details: ticket({ eligibility: 'unknown' }) })).toEqual({ action: 'defer', reason: 'waiting_for_ticket_state' });
    for (const [eligibility, reason] of [['assigned_to_human', 'ticket_assigned_to_human'], ['status_ineligible', 'ticket_status_ineligible']] as const) {
      expect(judgeBeforeRun({ ...before, details: ticket({ eligibility }) })).toEqual({ action: 'end', status: 'cancelled', reason });
    }
  });

  it('proceeds when the pending message is in the read context and the ticket is eligible', () => {
    expect(judgeBeforeRun({ ...before, details: ticket({ visibleCustomerCursors: new Set() }), coverage: coverage({ pendingCursors: new Set(['a']) }),
      afterRead: coverage({ pending: [{ seq: 2n, cursor: 'alias' }] }),
    })).toEqual({ action: 'proceed' });
  });
});
