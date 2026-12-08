import { describeReadToolDirectory } from '../openconnector.js';
import { deliverInternalDraft, formatInternalDraft } from '../internal-draft-delivery.js';
import { finish } from './finish.js';
import { JobExecution, prepareJobModel } from './job-execution.js';
import type { ClaimedJob, JobDeps } from './types.js';

async function loadOperatorInstruction(pool: JobDeps['pool'], eventId: string): Promise<string> {
  try {
    const result = await pool.query('SELECT payload FROM events WHERE event_id = $1 LIMIT 1', [eventId]);
    const body = result.rows[0]?.payload?.body;
    if (typeof body === 'string' && body.trim()) return body;
  } catch {
    // Both an unreadable event and an empty note must fail the job.
  }
  throw new Error('Could not load operator mention instruction');
}

export async function runMentionJob(job: ClaimedJob, abortController: AbortController, deps: JobDeps): Promise<void> {
  const { pool, config } = deps;
  const execution = new JobExecution(job, deps);
  const { startedAt } = execution;
  try {
    const operatorInstruction = await loadOperatorInstruction(pool, job.event_id);
    const initialDetails = await deps.readTicket(job.ticket_id, { signal: abortController.signal, eligibility: false });
    const customerMessage = `Instruction from a support colleague's internal note:\n"${operatorInstruction}"\n\nLatest customer message:\n"${initialDetails.message}"`;
    const model = await prepareJobModel(job, deps);
    if (!model) return;
    console.log(`[Worker] Running Pi Agent for ticket #${job.ticket_id} (Model: ${model.modelConfig.model}, Trigger: operator mention)`);
    const toolDirectory = await describeReadToolDirectory(deps.openConnector);
    let agentResult;
    try {
      agentResult = await execution.runModel(model, {
        customerMessage, conversationContext: initialDetails.conversationContext, contextPrepared: true,
        publicReplyAllowed: false, replyLanguage: 'en', requesterEmail: initialDetails.email,
        attachments: initialDetails.attachments, toolDirectory, abortSignal: abortController.signal,
        initialCustomerCursors: [...new Set(initialDetails.readCustomerMessages?.flatMap(message => message.cursors))],
      });
    } catch (error: any) {
      if (!abortController.signal.aborted && error.name !== 'AbortError') throw error;
      const reason = 'processing_interrupted';
      await finish(pool, job, { status: 'cancelled', startedAt, trace: execution.trace, delivery: null, reason });
      return;
    }
    if (!agentResult) return;
    const delivery = await deliverInternalDraft({
      pool,
      jobId: job.job_id,
      ticketId: job.ticket_id,
      customerReply: agentResult.customerReply,
      operatorAnswer: agentResult.operatorAnswer,
      ...config.zendesk,
    });
    console.log(`[Worker] Operator mention draft delivered as an internal Zendesk note for ticket #${job.ticket_id}; status=${delivery.status}.`);
    await finish(pool, job, {
      status: 'completed',
      startedAt,
      trace: agentResult.trace,
      delivery,
      internalDraft: formatInternalDraft(agentResult.customerReply, agentResult.operatorAnswer),
    });
  } catch (error: any) {
    await execution.fail(error.message);
  } finally {
    clearInterval(execution.leaseTimer);
  }
}
