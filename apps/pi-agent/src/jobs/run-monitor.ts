import { isHumanCancelled, loadCustomerCoverage } from '../job-queue.js';
import { readTicketMetadata } from '../ticket-context.js';
import { stopReasonFor } from './decisions.js';
import type { CustomerRunState } from './run-state.js';
import type { JobDeps } from './types.js';

export function startRunMonitor(state: CustomerRunState, deps: JobDeps, signal: AbortSignal): () => void {
  const { ticket_id: ticketId, job_id: jobId } = state.job;
  let monitorBusy = false;
  const runCheck = async () => {
    if (signal.aborted || monitorBusy) return;
    monitorBusy = true;
    try {
      const humanCancelled = await isHumanCancelled(deps.pool, ticketId).catch((e: Error) => {
        if (!signal.aborted) console.warn(`[Worker] Error checking human takeover for job ${jobId}:`, e.message);
        return false;
      });
      if (signal.aborted) return;
      if (humanCancelled) {
        console.warn(`[Worker] In-flight abort: human takeover for ticket #${ticketId}`);
        state.stopRun('human_takeover', undefined, true);
        return;
      }
      const latestCoverage = await loadCustomerCoverage(deps.pool, ticketId);
      if (signal.aborted) return;
      const unseen = latestCoverage.pending.some(({ seq, cursor }) => cursor
        ? !state.knowsCursor(cursor) : seq > state.lastReadSeq);
      if (!unseen) {
        // A human assignment can change independently of customer messages.
        // Read only the ticket metadata while the conversation is quiet, without
        // waiting behind a final check, so an assignment can still abort the run.
        const { ticketState, updatedAt } = await readTicketMetadata(ticketId, deps.openConnector, signal);
        const eligibility = await deps.readEligibility(ticketId, ticketState, signal);
        if (eligibility === 'assigned_to_human' || eligibility === 'status_ineligible') {
          state.stopRun(eligibility === 'assigned_to_human' ? 'ticket_assigned_to_human' : 'ticket_status_ineligible', undefined, true);
          return;
        }
        if (!updatedAt || updatedAt === state.latestDetails.ticketUpdatedAt) return;
      }
      await state.serially(async () => {
        if (signal.aborted) return;
        const { latest, details } = await state.readLatest();
        const reason = stopReasonFor(details);
        if (reason) {
          console.warn(`[Worker] In-flight abort for ticket #${ticketId}: ${reason}`);
          state.stopRun(reason, details, true);
          return;
        }
        if (details.staffAnsweredCursors.some(cursor => state.knowsCursor(cursor))) {
          state.stopRun('customer_message_already_answered', details, true);
          return;
        }
        state.steerNewMessages(details);
        state.lastReadSeq = latest.latestSeq;
      });
    } catch (e: any) {
      if (!signal.aborted) console.warn(`[Worker] Error in in-flight monitor loop for job ${jobId}:`, e.message);
    } finally {
      monitorBusy = false;
    }
  };
  const timer = setInterval(runCheck, 5_000);
  return () => clearInterval(timer);
}
