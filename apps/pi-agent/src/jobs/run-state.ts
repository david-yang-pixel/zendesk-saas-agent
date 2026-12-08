import { CustomerUpdateChannel, type FinalCheckDecision } from '../customer-updates.js';
import { isHumanCancelled, loadCustomerCoverage, recordStaffCoverage, type CustomerCoverage } from '../job-queue.js';
import { detectCustomerLanguage } from '../reply-policy.js';
import { judgeFinalCheck, type StopReason } from './decisions.js';
import type { ClaimedJob, JobDeps, TicketRead } from './types.js';

export class CustomerRunState {
  readonly updates = new CustomerUpdateChannel();
  readonly contextCursors: ReadonlySet<string>;
  latestDetails: TicketRead;
  lastReadSeq: bigint;
  private readonly steeredCursors = new Set<string>();
  private stopped?: { reason: StopReason; details?: TicketRead };
  private readQueue: Promise<unknown> = Promise.resolve();

  constructor(readonly job: ClaimedJob, private readonly deps: JobDeps, private readonly initial: {
    details: TicketRead;
    coverage: CustomerCoverage | null;
    abortController: AbortController;
    onStop?: (reason: StopReason) => void;
  }) {
    this.latestDetails = initial.details;
    this.lastReadSeq = initial.coverage?.latestSeq ?? 0n;
    this.contextCursors = new Set(initial.details.readCustomerMessages?.flatMap(message => message.cursors));
  }

  get stop() {
    return this.stopped;
  }

  stopRun(reason: StopReason, details?: TicketRead, abort = false): void {
    this.stopped ??= { reason, details };
    if (abort) this.initial.abortController.abort();
    this.initial.onStop?.(reason);
  }

  serially<T>(task: () => Promise<T>): Promise<T> {
    const run = this.readQueue.then(task, task);
    this.readQueue = run.catch(() => undefined);
    return run;
  }

  knowsCursor(cursor: string): boolean {
    return this.contextCursors.has(cursor) || this.steeredCursors.has(cursor);
  }

  async readLatest(): Promise<{ latest: CustomerCoverage; details: TicketRead }> {
    const { pool } = this.deps;
    const ticketId = this.job.ticket_id;
    const latest = await loadCustomerCoverage(pool, ticketId);
    // Messages already handed to the model stay recoverable before an automated reply.
    for (const cursor of [...this.contextCursors, ...this.steeredCursors]) {
      if (!latest.coveredCursors.has(cursor)) latest.pendingCursors.add(cursor);
    }
    const details = await this.deps.readTicket(ticketId, { signal: this.initial.abortController.signal, coverage: latest, eligibility: true });
    if (details.staffAnsweredCursors?.length) await recordStaffCoverage(pool, ticketId, details.staffAnsweredCursors);
    this.latestDetails = details;
    return { latest, details };
  }

  steerNewMessages(details: TicketRead): void {
    const fresh = (details.unrepliedMessages ?? []).filter(message => message.cursors.length > 0 &&
      !message.cursors.some(cursor => this.knowsCursor(cursor)));
    if (!fresh.length) return;
    fresh.forEach(message => message.cursors.forEach(cursor => this.steeredCursors.add(cursor)));
    this.updates.push(fresh.map(message => ({
      cursors: message.cursors, occurredAt: message.occurredAt, text: message.text, attachments: message.attachments,
      language: detectCustomerLanguage(message.text, details.conversationContext),
    })));
    console.log(`[Worker] Queued ${fresh.length} customer update(s) for the running session on ticket #${this.job.ticket_id}`);
  }

  /** Fresh history, handoff and assignment check before a draft may leave the session. */
  finalCheck(consumedCursors: readonly string[]): Promise<FinalCheckDecision<TicketRead>> {
    return this.serially(async () => {
      const consumed = new Set([...this.contextCursors, ...consumedCursors]);
      const humanCancelled = await isHumanCancelled(this.deps.pool, this.job.ticket_id);
      const { latest, details } = humanCancelled ? {
        latest: this.initial.coverage ?? { latestSeq: 0n, pending: [], pendingCursors: new Set<string>(), coveredCursors: new Set<string>() },
        details: this.latestDetails,
      } : await this.readLatest();
      const verdict = judgeFinalCheck({
        humanCancelled, details, latest, consumed,
        draftedCursors: [...(this.initial.details.readCustomerMessages ?? []).map(message => message.cursors), consumedCursors],
      });
      if (verdict.action === 'stop') {
        const stopDetails = humanCancelled ? undefined : details;
        this.stopRun(verdict.reason, stopDetails);
        return stopDetails ? { ...verdict, details: stopDetails } : verdict;
      }
      if (verdict.action === 'revise') this.steerNewMessages(details);
      else this.lastReadSeq = verdict.plan.startingSeq;
      return verdict;
    });
  }
}
