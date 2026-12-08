import { describeReadToolDirectory } from '../openconnector.js';
import { detectCustomerLanguage } from '../reply-policy.js';
import type { InvestigationDigest } from '../investigation-digest.js';
import {
  completePreviouslySentPublicJob, deferUnconfirmedConversation, deliverWithCustomerCoverage, isHumanCancelled,
  loadCustomerCoverage, loadInvestigationCheckpoint, recordStaffCoverage,
  requeueLatestConversation, requeuePendingCustomerMessages, saveInvestigationCheckpoint,
} from '../job-queue.js';
import { recordWorkerHandoff } from '../human-handoff.js';
import { RelayPrewarm } from '../relay-prewarm.js';
import { judgeBeforeRun } from './decisions.js';
import { startRunMonitor } from './run-monitor.js';
import { CustomerRunState } from './run-state.js';
import { endJob, recordRun } from './finish.js';
import type { ClaimedJob, JobDeps, TicketRead } from './types.js';
import { JobExecution, prepareJobModel } from './job-execution.js';

async function notifyHumanTakeover(deps: JobDeps, ticketId: number, customerMessage: string, reason: string): Promise<void> {
  if (!deps.humanAlertTracker.shouldAlert(ticketId)) {
    console.log(`[Worker] Human takeover alert for ticket #${ticketId} suppressed (cooldown active).`);
    return;
  }
  deps.humanAlertTracker.recordAlert(ticketId);
  await deps.sendAlert({
    title: `🙋 工单 #${ticketId} 需要人工处理`,
    color: 'red',
    ticketId,
    status: '客户请求人工支持，AI 已停止回复，请尽快跟进。',
    customerMessage: customerMessage ? customerMessage.slice(0, 500) : '客户请求人工支持',
    note: reason || '检测到客户诉求转人工或已有真人介入，AI 已自动暂停并移交，请真人客服及时跟进。',
  });
}

/**
 * Lock the ticket and record a handoff for a human request the worker detected,
 * so the handoff loop tags it, alerts Feishu and (for a new request) answers the
 * customer. Falls back to a plain Feishu alert if the handoff cannot be recorded.
 */
async function handOffToHuman(
  deps: JobDeps, job: ClaimedJob,
  details: TicketRead,
  reason: string,
): Promise<'superseded' | void> {
  const { pool } = deps;
  try {
    const outcome = await recordWorkerHandoff(pool, {
      jobId: job.job_id,
      ticketId: job.ticket_id,
      customerMessage: details.humanRequestMessage ?? details.message,
      leaseOwner: job.lease_owner, attempt: job.attempts, generation: job.generation,
      acknowledge: Boolean(details.latestRequestedHuman),
      observedResume: details.observedResume, requestOccurredAt: details.humanRequestOccurredAt,
      reason,
    });
    if (outcome === 'lease_lost') return 'superseded';
    if (outcome === 'resume_changed') {
      // A staff resume won after the history read. A fresh claim re-evaluates the current messages.
      if (!await deferUnconfirmedConversation(pool, job, job.lease_owner, job.attempts, 'handoff_resume_changed')) {
        await endJob(pool, job, 'cancelled', 'handoff_resume_changed');
      }
      return 'superseded';
    }
    console.warn(`[Worker] 🛡️ HUMAN TAKEOVER for ticket #${job.ticket_id} (${outcome}): ${reason}`);
  } catch (error: any) {
    console.warn(`[Worker] Failed to record human handoff for ticket #${job.ticket_id}:`, error.message);
    await notifyHumanTakeover(deps, job.ticket_id, details.message, reason);
  }
}

export async function runCustomerJob(job: ClaimedJob, abortController: AbortController, deps: JobDeps): Promise<void> {
  const { pool, config, activeJobs, humanAlertTracker } = deps;
  const execution = new JobExecution(job, deps);
  const { startedAt } = execution;
  let stopMonitor: (() => void) | undefined;
  const prewarm = new RelayPrewarm({
    ticketId: job.ticket_id, settings: config.browserRelay, relay: deps.relay,
    hasOtherActiveJob: () => {
      for (const ctx of activeJobs.values()) {
        if (ctx.ticketId === job.ticket_id && ctx.jobId !== job.job_id) return true;
      }
      return false;
    },
  });

  // The job is cancelled once a newer customer message is seen; queueing the
  // successor is follow-up work. If it fails, the run is still cancelled (not
  // failed), the reason says why the successor is missing, and a low-priority
  // alert (not the failure alert) is sent; ingress still queues a job when it
  // records that customer message.
  async function requeueAfterInterception(
    latest: { lastEventId?: string; message?: string; readCustomerMessages?: TicketRead['readCustomerMessages'] },
    interceptReason: string,
  ): Promise<string> {
    try {
      const requeued = await requeueLatestConversation(pool, {
        job,
        latestZendeskEventId: latest.lastEventId,
        observedCustomers: latest.readCustomerMessages,
        lease: { workerId: job.lease_owner, attempt: job.attempts },
        reason: interceptReason,
      });
      console.log(`[Worker] Requeued ticket #${job.ticket_id} as job ${requeued.jobId} (${requeued.outcome}) after intercepting job ${job.job_id}.`);
      return interceptReason;
    } catch (requeueErr: any) {
      console.error(`[Worker] Failed to requeue ticket #${job.ticket_id} after intercepting job ${job.job_id}:`, requeueErr.message);
      try {
        await deps.sendAlert({
          title: 'ℹ️ Dify 工单重新排队失败提醒（低优先级）',
          ticketId: job.ticket_id,
          status: '旧答复已取消（未发送），自动重新排队失败',
          reason: requeueErr.message,
          customerMessage: latest.message ? latest.message.slice(0, 500) : undefined,
          note: '客户在 AI 推理期间发送了新消息，旧答复已作废。ingress 记录该消息后通常会自动排队处理；如稍后仍无 AI 回复，请人工跟进。',
        });
      } catch (alertErr: any) {
        console.warn(`[Worker] Failed to send requeue alert for ticket #${job.ticket_id}:`, alertErr.message);
      }
      return `${interceptReason}（重新排队失败：${requeueErr.message}）`;
    }
  }
  try {
    if (await completePreviouslySentPublicJob(pool, job, job.lease_owner, job.attempts)) return;

    // Guard 1: Has this ticket already been transferred to human in database?
    const isHumanInDb = await isHumanCancelled(pool, job.ticket_id);
    if (isHumanInDb) {
      const humanReason = `模式 B 人工优先保护：该工单此前已转人工客服，AI 坚决不介入。`;
      console.warn(`[Worker] 🛡️ HUMAN TAKEOVER: ${humanReason}`);
      if (humanAlertTracker.shouldAlert(job.ticket_id)) {
        const details = await deps.readTicket(job.ticket_id, { eligibility: true });
        await notifyHumanTakeover(deps, job.ticket_id, details.message, humanReason);
      }
      await endJob(pool, job, 'cancelled', humanReason);
      return;
    }

    const coverage = await loadCustomerCoverage(pool, job.ticket_id);
    // An opaque delivery ID is distinct from a typed Zendesk message cursor.
    const expected = job.expected_event_id;
    if (expected && /^(?:messaging|zendesk):[^:]+$/.test(expected) && !coverage.coveredCursors.has(expected)) {
      coverage.pendingCursors.add(expected);
    }
    const initialDetails = await deps.readTicket(job.ticket_id, { signal: abortController.signal, coverage, eligibility: true });
    if (initialDetails.staffAnsweredCursors?.length) await recordStaffCoverage(pool, job.ticket_id, initialDetails.staffAnsweredCursors);
    const afterRead = initialDetails.hasRequestedHuman ? coverage : await loadCustomerCoverage(pool, job.ticket_id);
    const beforeRun = judgeBeforeRun({ details: initialDetails, coverage, afterRead, expected });
    if (beforeRun.action === 'handoff') {
      const humanReason = '客户请求人工支持，已停止自动回复。';
      if (await handOffToHuman(deps, job, initialDetails, humanReason) === 'superseded') return;
      await endJob(pool, job, 'cancelled', humanReason);
      return;
    }
    if (beforeRun.action === 'defer') {
      if (beforeRun.reason === 'waiting_for_ticket_state') {
        await postponeUntilVerified(beforeRun.reason);
      } else if (!await deferUnconfirmedConversation(pool, job, job.lease_owner, job.attempts)) {
        await endJob(pool, job, 'cancelled', 'customer_conversation_snapshot_unconfirmed');
      }
      return;
    }
    if (beforeRun.action === 'end') {
      const { status, reason } = beforeRun;
      if (status === 'awaiting_customer') {
        await recordRun(pool, job, { status, startedAt, trace: null, delivery: null });
        await endJob(pool, job, status);
      } else {
        if (reason !== 'customer_message_already_answered') {
          await recordRun(pool, job, { status, startedAt, trace: null, delivery: null, reason });
        }
        await endJob(pool, job, status, reason);
      }
      return;
    }

    const state = new CustomerRunState(job, deps, {
      details: initialDetails, coverage, abortController, onStop: reason => { void prewarm.release(reason); },
    });
    stopMonitor = startRunMonitor(state, deps, abortController.signal);

    async function keepSuccessor(reason: string) {
      await requeuePendingCustomerMessages(pool, job, reason)
        .catch(error => console.warn(`[Worker] Could not keep a successor for ticket #${job.ticket_id}:`, error.message));
    }

    async function postponeUntilVerified(reason: string): Promise<void> {
      if (!await deferUnconfirmedConversation(pool, job, job.lease_owner, job.attempts, reason)) {
        await endJob(pool, job, 'cancelled', reason);
      }
    }

    async function finishStopped(reason: string, trace: any, details?: TicketRead, draft?: string): Promise<void> {
      if (reason === 'waiting_for_ticket_state' || reason === 'waiting_for_conversation_snapshot') {
        await postponeUntilVerified(reason);
        return;
      }
      if (reason === 'human_request') {
        const humanReason = '模式 B 人工优先保护：处理中检测到客户转人工诉求，旧答复已拦截并移交人工。';
        if (await handOffToHuman(deps, job, details ?? state.latestDetails, humanReason) === 'superseded') return;
        reason = humanReason;
      }
      await recordRun(pool, job, {
        status: 'cancelled',
        startedAt, trace, delivery: null, reason,
        // The unsent draft stays in the run record for the person now handling the ticket.
        ...(draft && (reason === 'ticket_assigned_to_human' || reason === 'ticket_status_ineligible') ? { internalDraft: draft } : {}),
      });
      await endJob(pool, job, 'cancelled', reason);
      if (reason === 'customer_message_already_answered') await keepSuccessor(reason);
    }

    let agentResult: Awaited<ReturnType<typeof deps.runAgent>>;
    let checkpointWrites: Promise<unknown> = Promise.resolve();
    {
      const model = await prepareJobModel(job, deps);
      if (!model) return;
      // Prewarm the Zendesk ticket tab in parallel with investigation so /send
      // can reuse the hydrated composer. Strictly read-only and best-effort.
      prewarm.start();
      console.log(`[Worker] Running Pi Agent for ticket #${job.ticket_id} (Model: ${model.modelConfig.model})`);
      const toolDirectory = await describeReadToolDirectory(deps.openConnector);
      // Public jobs continue the latest complete investigation of this ticket
      // generation (a crashed attempt or an earlier job).
      const loadedCheckpoint = await loadInvestigationCheckpoint(pool, job.ticket_id).catch(error => {
        console.warn(`[Worker] Could not load the investigation checkpoint for ticket #${job.ticket_id}:`, error.message);
        return null;
      });
      const restoredInvestigation = loadedCheckpoint && (loadedCheckpoint.checks.length > 0 || loadedCheckpoint.observations.length > 0)
        ? loadedCheckpoint
        : null;
      const restoredSamePlan = Boolean(restoredInvestigation) && state.contextCursors.size > 0 &&
        [...state.contextCursors].every(cursor => restoredInvestigation!.messages.includes(cursor));
      if (restoredInvestigation) {
        console.log(`[Worker] Restored investigation for ticket #${job.ticket_id} from ${restoredInvestigation.capturedAt} (${restoredSamePlan ? 'same messages' : 'new messages'}).`);
      }
      let checkpointSequence = 0;
      const onCheckpoint = (digest: InvestigationDigest) => {
        if (digest.checks.length === 0 && digest.observations.length === 0) return;
        const sequence = ++checkpointSequence;
        checkpointWrites = checkpointWrites.then(() => saveInvestigationCheckpoint(pool, {
          job, workerId: job.lease_owner, attempt: job.attempts, sequence, digest,
        })).catch(error => console.warn(`[Worker] Could not store the investigation checkpoint for ticket #${job.ticket_id}:`, error.message));
      };
      try {
        const result = await execution.runModel(model, {
          customerMessage: initialDetails.message,
          conversationContext: initialDetails.conversationContext,
          contextPrepared: true,
          publicReplyAllowed: true,
          replyLanguage: detectCustomerLanguage(initialDetails.message, initialDetails.conversationContext),
          requesterEmail: initialDetails.email,
          toolDirectory,
          abortSignal: abortController.signal,
          attachments: initialDetails.attachments,
          customerUpdates: state.updates,
          initialCustomerCursors: [...state.contextCursors],
          finalCheck: consumed => state.finalCheck(consumed),
          ...(restoredInvestigation ? { restoredInvestigation, restoredSamePlan } : {}),
          onCheckpoint,
        }, () => checkpointWrites);
        if (!result) return;
        agentResult = result;
      } catch (agentErr: any) {
        if (abortController.signal.aborted || agentErr.name === 'AbortError') {
          console.warn(`[Worker] 🚨 Job ${job.job_id} for ticket #${job.ticket_id} was aborted in-flight.`);
          // An explicit handoff, takeover or assignment needs no re-read.
          if (state.stop) {
            await finishStopped(state.stop.reason, execution.trace, state.stop.details);
            return;
          }
          const freshCoverage = await loadCustomerCoverage(pool, job.ticket_id);
          const freshDetails = await deps.readTicket(job.ticket_id, { coverage: freshCoverage, eligibility: true });
          if (freshDetails.staffAnsweredCursors?.length) await recordStaffCoverage(pool, job.ticket_id, freshDetails.staffAnsweredCursors);
          if (freshDetails.hasRequestedHuman) {
            const humanReason = `模式 B 人工优先保护：推理中途检测到客户转人工诉求，旧答复已即时打断并移交人工。`;
            if (await handOffToHuman(deps, job, freshDetails, humanReason) === 'superseded') return;
            await recordRun(pool, job, {
              status: 'cancelled',
              startedAt,
              trace: execution.trace,
              delivery: null,
              reason: humanReason,
            });
            await endJob(pool, job, 'cancelled', humanReason);
            return;
          } else {
            const changed = freshDetails.lastEventId !== initialDetails.lastEventId ||
              freshDetails.message !== initialDetails.message || freshCoverage.pending.some(({ seq, cursor }) =>
                seq > coverage.latestSeq && (!cursor || !state.contextCursors.has(cursor)));
            const reason = changed
              ? await requeueAfterInterception(freshDetails, 'customer_conversation_changed_during_processing')
              : 'processing_interrupted';
            await recordRun(pool, job, {
              status: 'cancelled',
              startedAt,
              trace: execution.trace,
              delivery: null,
              reason,
            });
            await endJob(pool, job, 'cancelled', reason);
            // A shutdown must not strand admitted messages without a queued job.
            if (reason === 'processing_interrupted') await keepSuccessor(reason);
            return;
          }
        }
        throw agentErr;
      }
    }

    await checkpointWrites;

    const decision = agentResult.finalCheck;
    if (decision?.action === 'stop') {
      // The agent returns the decision from this run's CustomerRunState verbatim.
      await finishStopped(decision.reason, agentResult.trace, decision.details as TicketRead | undefined, agentResult.customerReply);
      return;
    }
    if (decision?.action !== 'deliver' || abortController.signal.aborted) {
      const interceptReason = decision?.action === 'revise'
        ? await requeueAfterInterception(state.latestDetails, 'customer_conversation_changed_during_processing')
        : 'processing_interrupted';
      await recordRun(pool, job, {
        status: 'cancelled',
        startedAt, trace: agentResult.trace, delivery: null,
        reason: interceptReason,
      });
      await endJob(pool, job, 'cancelled', interceptReason);
      if (interceptReason === 'processing_interrupted') await keepSuccessor(interceptReason);
      return;
    }

    // Internal analysis is retained in run telemetry only. Browser Relay is the sole external write path.
    if (agentResult.internalNote) {
      console.log(`[Worker] Retained internal investigation analysis in telemetry for ticket #${job.ticket_id}; no Zendesk note was written.`);
    }

    const { plan } = decision;
    const delivered = await deliverWithCustomerCoverage(pool, {
      job, workerId: job.lease_owner, attempt: job.attempts, startingSeq: plan.startingSeq,
      messages: plan.messages, reply: agentResult.reply, signal: abortController.signal,
    }, (deliveryId, reply) => deps.relay.send(config.browserRelay.url, config.browserRelay.apiKey, job.ticket_id, reply, {
      deliveryId, signal: AbortSignal.timeout(90_000),
    }));
    if (delivered.outcome === 'uncertain') {
      if (delivered.jobStatus) await recordRun(pool, job, {
        status: delivered.jobStatus, startedAt,
        trace: agentResult.trace, reason: delivered.reason,
        delivery: { channel: 'browser-relay', status: 'uncertain', delivery_id: delivered.deliveryId },
      });
      return;
    }
    if (delivered.outcome === 'already_sent') {
      await completePreviouslySentPublicJob(pool, job, job.lease_owner, job.attempts);
      return;
    }
    if (delivered.outcome === 'blocked' && await deferUnconfirmedConversation(
      pool, job, job.lease_owner, job.attempts, 'waiting_for_public_delivery_confirmation',
    )) return;
    if (delivered.outcome !== 'delivered') {
      let reason = 'customer_delivery_superseded';
      if (delivered.outcome === 'new_customer_message' || delivered.outcome === 'already_covered') {
        reason = await requeueAfterInterception(state.latestDetails, delivered.outcome === 'new_customer_message'
          ? 'customer_conversation_changed_before_delivery' : 'customer_coverage_changed_before_delivery');
      }
      if (delivered.outcome === 'unidentified_messages') reason = 'customer_message_identity_unconfirmed';
      await recordRun(pool, job, {
        status: 'cancelled', startedAt,
        trace: agentResult.trace, delivery: null, reason,
      });
      await endJob(pool, job, 'cancelled', reason);
      return;
    }

    // Browser Relay closes the ticket tab on a confirmed /send.
    prewarm.markSent();
    console.log(`[Worker] Confirmed public delivery ${delivered.deliveryId} for ticket #${job.ticket_id}`);
    await recordRun(pool, job, {
      status: delivered.jobStatus, startedAt,
      trace: agentResult.trace,
      delivery: { channel: 'browser-relay', status: 'sent', delivery_id: delivered.deliveryId, ...delivered.delivery },
    });

  } catch (runErr: any) {
    await execution.fail(runErr.message);
  } finally {
    stopMonitor?.();
    clearInterval(execution.leaseTimer);
    await prewarm.release('job_exit');
  }
}
