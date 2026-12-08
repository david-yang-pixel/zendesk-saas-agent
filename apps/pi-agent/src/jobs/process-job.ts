import { isModelQuotaError, modelEndpointKey, postponeJobForModelQuota, prepareModelEndpoint, recordModelRecovery } from '../endpoint-cooldown.js';
import { oldestWaitingTicket } from '../queue-alerts.js';
import { describeReadToolDirectory } from '../openconnector.js';
import { ModelTurnTimeout } from '../model-turn-watchdog.js';
import { parseModelConfig } from '../model-config.js';
import { sumRoundTokens } from '../round-telemetry.js';
import { deliverInternalDraft, formatInternalDraft } from '../internal-draft-delivery.js';
import { detectCustomerLanguage } from '../reply-policy.js';
import { readTicketMetadata, type ReadCustomerMessage } from '../ticket-context.js';
import { CustomerUpdateChannel, type FinalCheckDecision } from '../customer-updates.js';
import type { InvestigationDigest } from '../investigation-digest.js';
import {
  completePreviouslySentPublicJob, deferUnconfirmedConversation, deliverWithCustomerCoverage, isHumanCancelled,
  loadCustomerCoverage, loadInvestigationCheckpoint, recordStaffCoverage,
  requeueLatestConversation, requeuePendingCustomerMessages, saveInvestigationCheckpoint,
} from '../job-queue.js';
import { recordWorkerHandoff } from '../human-handoff.js';
import { RelayPrewarm } from '../relay-prewarm.js';
import { endJob, recordRun } from './finish.js';
import type { ClaimedJob, JobDeps, TicketRead } from './types.js';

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

export async function processJob(job: ClaimedJob, abortController: AbortController, deps: JobDeps): Promise<void> {
  const { pool, config, activeJobs, humanAlertTracker } = deps;
  const startedAt = deps.now();
  console.log(`[Worker] 🚀 Processing job ${job.job_id} for ticket #${job.ticket_id} (active concurrency: ${activeJobs.size}/${config.workerConcurrency})`);

  const isMentionJob = Boolean(
    job.is_operator_mention ||
    job.event_id?.startsWith('mention:') ||
    job.expected_event_id?.startsWith('mention:')
  );
  const publicReplyAllowed = !isMentionJob;

  let activeTrace: any = null;
  let monitorTimer: ReturnType<typeof setInterval> | undefined;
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
  // Context loading is also leased work, and its failures must reach the same
  // terminal-state handler as model and delivery failures.
  const leaseTimer = setInterval(() => {
    pool.query(`UPDATE case_jobs SET lease_expires_at = NOW() + interval '180 seconds',
        heartbeat_at = NOW(), updated_at = NOW() WHERE job_id = $1 AND status = 'running'
        AND lease_owner = $2 AND attempts = $3`, [job.job_id, job.lease_owner, job.attempts])
      .catch((error: Error) => console.warn('[Worker] Lease heartbeat failed:', error.message));
  }, 60_000);
  try {
    if (!isMentionJob && await completePreviouslySentPublicJob(pool, job, job.lease_owner, job.attempts)) return;

    // Guard 1: Has this ticket already been transferred to human in database?
    // NOTE: Mention jobs BYPASS this guard because an operator explicitly tagged @David Yang!
    const isHumanInDb = await isHumanCancelled(pool, job.ticket_id);
    if (isHumanInDb && !isMentionJob) {
      const humanReason = `模式 B 人工优先保护：该工单此前已转人工客服，AI 坚决不介入。`;
      console.warn(`[Worker] 🛡️ HUMAN TAKEOVER: ${humanReason}`);
      if (humanAlertTracker.shouldAlert(job.ticket_id)) {
        const details = await deps.readTicket(job.ticket_id, { eligibility: true });
        await notifyHumanTakeover(deps, job.ticket_id, details.message, humanReason);
      }
      await endJob(pool, job, 'cancelled', humanReason);
      return;
    }

    const coverage = isMentionJob ? null : await loadCustomerCoverage(pool, job.ticket_id);
    // An opaque delivery ID is distinct from a typed Zendesk message cursor.
    const expected = job.expected_event_id;
    if (coverage && expected && /^(?:messaging|zendesk):[^:]+$/.test(expected) && !coverage.coveredCursors.has(expected)) {
      coverage.pendingCursors.add(expected);
    }
    const initialDetails = await deps.readTicket(job.ticket_id, { signal: abortController.signal, coverage: coverage ?? undefined, eligibility: true });
    if (initialDetails.staffAnsweredCursors?.length) await recordStaffCoverage(pool, job.ticket_id, initialDetails.staffAnsweredCursors);
    if (initialDetails.hasRequestedHuman && !isMentionJob) {
      const humanReason = '客户请求人工支持，已停止自动回复。';
      if (await handOffToHuman(deps, job, initialDetails, humanReason) === 'superseded') return;
      await endJob(pool, job, 'cancelled', humanReason);
      return;
    }
    const readCursors = new Set<string>(initialDetails.readCustomerMessages?.flatMap(message => message.cursors));
    if (coverage) {
      const afterRead = await loadCustomerCoverage(pool, job.ticket_id);
      // A later message being visible proves nothing about an earlier one:
      // every known unanswered message must be readable before it is answered.
      const visible = initialDetails.visibleCustomerCursors;
      const missing = visible ? [...coverage.pendingCursors].filter(cursor => !visible.has(cursor) && !readCursors.has(cursor)) : [];
      const admissionAfterRead = afterRead.pending.some(({ seq, cursor }) =>
        seq > coverage.latestSeq && (!cursor || !readCursors.has(cursor)));
      const unknownPending = initialDetails.isAlreadyAnswered && (expected === null || !coverage.coveredCursors.has(expected)) &&
        coverage.pending.some(({ cursor }) => !cursor);
      if (missing.length || admissionAfterRead || unknownPending) {
        if (!await deferUnconfirmedConversation(pool, job, job.lease_owner, job.attempts)) {
          await endJob(pool, job, 'cancelled', 'customer_conversation_snapshot_unconfirmed');
        }
        return;
      }
    }

    if (initialDetails.isAlreadyAnswered && !isMentionJob) {
      await endJob(pool, job, 'cancelled', 'customer_message_already_answered');
      return;
    }

    if (!isMentionJob && initialDetails.unrepliedCount === 0) {
      await recordRun(pool, job, {
        status: 'awaiting_customer', startedAt,
        trace: null, delivery: null,
      });
      await endJob(pool, job, 'awaiting_customer');
      return;
    }

    if (!isMentionJob) {
      // A person may own the ticket (or it may be closed) since admission.
      const eligibility = initialDetails.eligibility;
      if (eligibility === 'unknown') {
        await postponeUntilVerified('waiting_for_ticket_state');
        return;
      }
      if (eligibility === 'assigned_to_human' || eligibility === 'status_ineligible') {
        const reason = eligibility === 'assigned_to_human' ? 'ticket_assigned_to_human' : 'ticket_status_ineligible';
        await recordRun(pool, job, {
          status: 'cancelled',
          startedAt, trace: null, delivery: null, reason,
        });
        await endJob(pool, job, 'cancelled', reason);
        return;
      }
    }

    // If this is a mention job, extract the operator's note instructions
    let effectiveCustomerMessage = initialDetails.message;
    if (isMentionJob) {
      try {
        const evRes = await pool.query(
          'SELECT payload FROM events WHERE event_id = $1 LIMIT 1',
          [job.event_id]
        );
        const operatorInstruction = evRes.rows[0]?.payload?.body;
        if (typeof operatorInstruction !== 'string' || !operatorInstruction.trim()) {
          throw new Error('Missing operator instruction');
        }
        if (operatorInstruction) {
          effectiveCustomerMessage = `[来自人工座席内部备注 @David Yang 的直接指令]:\n"${operatorInstruction}"\n\n[工单客户最新消息]:\n"${initialDetails.message}"`;
          console.log(`[Worker] Injected operator instruction for ticket #${job.ticket_id}`);
        }
      } catch (e: any) {
        // Fail closed: do not answer a customer without the operator instruction.
        throw new Error('Could not load operator mention instruction');
      }
    }

    // Customer messages that become readable during the run are steered into
    // the same Pi session instead of discarding the investigation. Ingress
    // persisted them first; the in-memory channel is only the notification.
    const updates = isMentionJob ? undefined : new CustomerUpdateChannel();
    const contextCursors = new Set(readCursors);
    const steeredCursors = new Set<string>();
    let lastReadSeq = coverage?.latestSeq ?? 0n;
    let stopReason: string | undefined;
    let stopDetails: TicketRead | undefined;
    let latestDetails: TicketRead = initialDetails;
    let deliveryPlan: {
      consumedKey: string; messages: ReadCustomerMessage[]; startingSeq: bigint;
    } | undefined;
    const consumedKey = (cursors: readonly string[]) => [...new Set(cursors)].sort().join('\n');
    const stopRun = (reason: string, details?: TicketRead, abort = false) => {
      stopReason ??= reason;
      stopDetails ??= details;
      if (abort) abortController.abort();
      void prewarm.release(reason);
    };
    // Monitor reads and the final check never overlap.
    let readQueue: Promise<unknown> = Promise.resolve();
    const serially = <T>(task: () => Promise<T>): Promise<T> => {
      const run = readQueue.then(task, task);
      readQueue = run.catch(() => undefined);
      return run;
    };
    async function readLatest() {
      const latest = await loadCustomerCoverage(pool, job.ticket_id);
      // Messages already handed to the model stay recoverable before an automated reply.
      for (const cursor of [...contextCursors, ...steeredCursors]) {
        if (!latest.coveredCursors.has(cursor)) latest.pendingCursors.add(cursor);
      }
      const details = await deps.readTicket(job.ticket_id, { signal: abortController.signal, coverage: latest, eligibility: true });
      if (details.staffAnsweredCursors?.length) await recordStaffCoverage(pool, job.ticket_id, details.staffAnsweredCursors);
      latestDetails = details;
      return { latest, details };
    }
    const stopFor = (details: TicketRead): string | undefined => {
      if (details.hasRequestedHuman) return 'human_request';
      if (details.eligibility === 'assigned_to_human') return 'ticket_assigned_to_human';
      if (details.eligibility === 'status_ineligible') return 'ticket_status_ineligible';
      return undefined;
    };
    const steerNewMessages = (details: TicketRead) => {
      const fresh = (details.unrepliedMessages ?? []).filter(message => message.cursors.length > 0 &&
        !message.cursors.some(cursor => contextCursors.has(cursor) || steeredCursors.has(cursor)));
      if (!fresh.length || !updates) return;
      fresh.forEach(message => message.cursors.forEach(cursor => steeredCursors.add(cursor)));
      updates.push(fresh.map(message => ({
        cursors: message.cursors, occurredAt: message.occurredAt, text: message.text, attachments: message.attachments,
        language: detectCustomerLanguage(message.text, details.conversationContext),
      })));
      console.log(`[Worker] Queued ${fresh.length} customer update(s) for the running session on ticket #${job.ticket_id}`);
    };

    /** Fresh history, handoff and assignment check before a draft may leave the session. */
    const finalCheck = (consumedCursors: readonly string[]): Promise<FinalCheckDecision> => serially(async () => {
      const consumed = new Set([...contextCursors, ...consumedCursors]);
      if (await isHumanCancelled(pool, job.ticket_id)) {
        stopRun('human_takeover');
        return { action: 'stop', reason: 'human_takeover' };
      }
      const { latest, details } = await readLatest();
      const reason = stopFor(details);
      if (reason) {
        stopRun(reason, details);
        return { action: 'stop', reason };
      }
      if (details.eligibility === 'unknown') {
        stopRun('waiting_for_ticket_state', details);
        return { action: 'stop', reason: 'waiting_for_ticket_state' };
      }
      const unreplied = details.unrepliedMessages ?? [];
      if (unreplied.some(message => !message.cursors.length)) {
        stopRun('customer_message_identity_unconfirmed', details);
        return { action: 'stop', reason: 'customer_message_identity_unconfirmed' };
      }
      // A drafted message that is no longer unreplied was answered by someone else meanwhile.
      const drafted = [...(initialDetails.readCustomerMessages ?? []).map(message => message.cursors), [...consumedCursors]]
        .filter(cursors => cursors.length);
      if (drafted.some(cursors => !unreplied.some(message => message.cursors.some(cursor => cursors.includes(cursor))))) {
        stopRun('customer_message_already_answered', details);
        return { action: 'stop', reason: 'customer_message_already_answered' };
      }
      if (unreplied.some(message => !message.cursors.some(cursor => consumed.has(cursor)))) {
        steerNewMessages(details);
        return { action: 'revise' };
      }
      // Only a draft covering all known messages can be dispatched. Free the lease
      // while waiting for history so a later retry can resume the investigation.
      if (latest.pending.some(({ cursor }) => cursor && !consumed.has(cursor))) {
        stopRun('waiting_for_conversation_snapshot', details);
        return { action: 'stop', reason: 'waiting_for_conversation_snapshot' };
      }
      lastReadSeq = latest.latestSeq;
      deliveryPlan = {
        consumedKey: consumedKey(consumedCursors),
        messages: unreplied.map(({ cursors, occurredAt }) => ({ cursors, occurredAt })),
        startingSeq: latest.latestSeq,
      };
      return { action: 'deliver' };
    });

    // In-flight monitor: check local human takeover every 1s without blocking on
    // remote Zendesk reads, and check customer coverage / ticket metadata every 5s.
    let takeoverCheckBusy = false;
    let monitorBusy = false;
    let monitorTicks = 0;
    const runTakeoverCheck = async (): Promise<boolean> => {
      if (isMentionJob || abortController.signal.aborted || takeoverCheckBusy) return false;
      takeoverCheckBusy = true;
      try {
        if (await isHumanCancelled(pool, job.ticket_id)) {
          console.warn(`[Worker] In-flight abort: human takeover for ticket #${job.ticket_id}`);
          stopRun('human_takeover', undefined, true);
          return true;
        }
        return false;
      } catch (e: any) {
        if (!abortController.signal.aborted) console.warn(`[Worker] Error checking human takeover for job ${job.job_id}:`, e.message);
        return false;
      } finally {
        takeoverCheckBusy = false;
      }
    };
    const runRemoteMonitor = async () => {
      if (isMentionJob || abortController.signal.aborted || monitorBusy) return;
      monitorBusy = true;
      try {
        const latestCoverage = await loadCustomerCoverage(pool, job.ticket_id);
        if (abortController.signal.aborted) return;
        const unseen = latestCoverage.pending.some(({ seq, cursor }) => cursor
          ? !contextCursors.has(cursor) && !steeredCursors.has(cursor)
          : seq > lastReadSeq);
        if (!unseen) {
          // A human assignment can change independently of customer messages.
          // Read only the ticket metadata while the conversation is quiet.
          const { ticketState, updatedAt } = await readTicketMetadata(job.ticket_id, deps.openConnector, abortController.signal);
          const eligibility = await deps.readEligibility(job.ticket_id, ticketState, abortController.signal);
          if (eligibility === 'assigned_to_human' || eligibility === 'status_ineligible') {
            stopRun(eligibility === 'assigned_to_human' ? 'ticket_assigned_to_human' : 'ticket_status_ineligible', undefined, true);
            return;
          }
          if (!updatedAt || updatedAt === latestDetails.ticketUpdatedAt) return;
        }
        await serially(async () => {
          if (abortController.signal.aborted) return;
          const { latest, details } = await readLatest();
          const reason = stopFor(details);
          if (reason) {
            console.warn(`[Worker] In-flight abort for ticket #${job.ticket_id}: ${reason}`);
            stopRun(reason, details, true);
            return;
          }
          if (details.staffAnsweredCursors.some(cursor => contextCursors.has(cursor) || steeredCursors.has(cursor))) {
            stopRun('customer_message_already_answered', details, true);
            return;
          }
          steerNewMessages(details);
          lastReadSeq = latest.latestSeq;
        });
      } catch (e: any) {
        if (!abortController.signal.aborted) console.warn(`[Worker] Error in in-flight monitor loop for job ${job.job_id}:`, e.message);
      } finally {
        monitorBusy = false;
      }
    };
    if (!isMentionJob) {
      monitorTimer = setInterval(() => {
        if (abortController.signal.aborted) return;
        monitorTicks++;
        const shouldRunRemote = monitorTicks % 5 === 0;
        const takeoverPromise = runTakeoverCheck();
        if (shouldRunRemote) {
          void takeoverPromise.then(aborted => {
            if (!aborted) return runRemoteMonitor();
          });
        }
      }, 1000);
    }

    async function keepSuccessor(reason: string) {
      await requeuePendingCustomerMessages(pool, job, reason)
        .catch(error => console.warn(`[Worker] Could not keep a successor for ticket #${job.ticket_id}:`, error.message));
    }

    async function postponeUntilVerified(reason: string): Promise<void> {
      if (!await deferUnconfirmedConversation(pool, job, job.lease_owner, job.attempts, reason)) {
        await endJob(pool, job, 'cancelled', reason);
      }
    }

    async function finishStopped(reason: string, trace: any, draft?: string): Promise<void> {
      if (reason === 'waiting_for_ticket_state' || reason === 'waiting_for_conversation_snapshot') {
        await postponeUntilVerified(reason);
        return;
      }
      if (reason === 'human_request') {
        const humanReason = '模式 B 人工优先保护：处理中检测到客户转人工诉求，旧答复已拦截并移交人工。';
        const details = stopDetails ?? latestDetails;
        if (await handOffToHuman(deps, job, details, humanReason) === 'superseded') return;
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
      const modelSettings = await pool.query("SELECT value FROM system_settings WHERE key = 'model_config'");
      const modelConfig = parseModelConfig(modelSettings.rows[0]?.value);
      const endpointKey = modelEndpointKey(modelConfig.baseUrl);
      const lease = { jobId: job.job_id, ticketId: job.ticket_id, leaseOwner: job.lease_owner };
      const preparation = await prepareModelEndpoint(pool, endpointKey, lease);
      if (preparation.outcome !== 'ready') return;
      // Prewarm the Zendesk ticket tab in parallel with investigation so /send
      // can reuse the hydrated composer. Strictly read-only and best-effort.
      if (publicReplyAllowed) prewarm.start();
      console.log(`[Worker] Running Pi Agent for ticket #${job.ticket_id} (Model: ${modelConfig.model}${isMentionJob ? ', Trigger: operator mention' : ''})`);
      const toolDirectory = await describeReadToolDirectory(deps.openConnector);
      // Public jobs continue the latest complete investigation of this ticket
      // generation (a crashed attempt or an earlier job). Mentions never share it.
      const loadedCheckpoint = publicReplyAllowed
        ? await loadInvestigationCheckpoint(pool, job.ticket_id).catch(error => {
          console.warn(`[Worker] Could not load the investigation checkpoint for ticket #${job.ticket_id}:`, error.message);
          return null;
        })
        : null;
      const restoredInvestigation = loadedCheckpoint && (loadedCheckpoint.checks.length > 0 || loadedCheckpoint.observations.length > 0)
        ? loadedCheckpoint
        : null;
      const restoredSamePlan = Boolean(restoredInvestigation) && readCursors.size > 0 &&
        [...readCursors].every(cursor => restoredInvestigation!.messages.includes(cursor));
      if (restoredInvestigation) {
        console.log(`[Worker] Restored investigation for ticket #${job.ticket_id} from ${restoredInvestigation.capturedAt} (${restoredSamePlan ? 'same messages' : 'new messages'}).`);
      }
      let checkpointSequence = 0;
      const onCheckpoint = publicReplyAllowed ? (digest: InvestigationDigest) => {
        if (digest.checks.length === 0 && digest.observations.length === 0) return;
        const sequence = ++checkpointSequence;
        checkpointWrites = checkpointWrites.then(() => saveInvestigationCheckpoint(pool, {
          job, workerId: job.lease_owner, attempt: job.attempts, sequence, digest,
        })).catch(error => console.warn(`[Worker] Could not store the investigation checkpoint for ticket #${job.ticket_id}:`, error.message));
      } : undefined;
      const traceContext = {
        ticketId: job.ticket_id,
        customerMessage: effectiveCustomerMessage,
        requesterEmail: initialDetails.email,
        model: modelConfig.model,
      };
      activeTrace = { ...traceContext };

      try {
        agentResult = await deps.runAgent({
          ticketId: job.ticket_id,
          customerMessage: effectiveCustomerMessage,
          conversationContext: initialDetails.conversationContext,
          contextPrepared: true,
          publicReplyAllowed,
          replyLanguage: publicReplyAllowed
            ? detectCustomerLanguage(initialDetails.message, initialDetails.conversationContext)
            : 'en',
          requesterEmail: initialDetails.email,
          tools: deps.tools,
          toolDirectory,
          apiKey: modelConfig.apiKey,
          modelBaseUrl: modelConfig.baseUrl,
          modelName: modelConfig.model,
          reasoning: modelConfig.reasoning,
          abortSignal: abortController.signal,
          attachments: initialDetails.attachments,
          customerUpdates: updates,
          initialCustomerCursors: [...contextCursors],
          finalCheck: publicReplyAllowed ? finalCheck : undefined,
          ...(restoredInvestigation ? { restoredInvestigation, restoredSamePlan } : {}),
          onCheckpoint,
          onRoundTelemetry: (rounds) => {
            // Keep metrics if the run aborts or fails before a final trace exists,
            // without wiping extracted steps/toolCalls or question metadata.
            const roundList = [...rounds];
            activeTrace = {
              ...traceContext,
              ...(activeTrace ?? {}),
              model: activeTrace?.model || modelConfig.model,
              rounds: roundList,
              tokens: sumRoundTokens(roundList),
            };
          },
          onTrace: (trace) => {
            activeTrace = {
              ...traceContext,
              ...trace,
              ticketId: trace.ticketId ?? traceContext.ticketId,
              customerMessage: trace.customerMessage ?? traceContext.customerMessage,
              requesterEmail: trace.requesterEmail ?? traceContext.requesterEmail,
              model: trace.model ?? traceContext.model,
            };
          },
        });
        activeTrace = agentResult.trace;
        if (preparation.observedWindowId && agentResult.trace?.rounds?.length) {
          await recordModelRecovery(pool, endpointKey, preparation.observedWindowId)
            .catch(error => console.warn('[Worker] Could not reset model cooldown count:', error.message));
        }
        console.log(`[Worker] Pi Agent completed reasoning for ticket #${job.ticket_id} in ${deps.now().getTime() - startedAt.getTime()}ms (${agentResult.trace.toolCalls.length} tool calls).`);
      } catch (agentErr: any) {
        if (abortController.signal.aborted || agentErr.name === 'AbortError') {
          console.warn(`[Worker] 🚨 Job ${job.job_id} for ticket #${job.ticket_id} was aborted in-flight.`);
          // An explicit handoff, takeover or assignment needs no re-read.
          if (stopReason && !isMentionJob) {
            await finishStopped(stopReason, activeTrace);
            return;
          }
          const freshCoverage = isMentionJob ? null : await loadCustomerCoverage(pool, job.ticket_id);
          const freshDetails = await deps.readTicket(job.ticket_id, { coverage: freshCoverage ?? undefined, eligibility: true });
          if (freshDetails.staffAnsweredCursors?.length) await recordStaffCoverage(pool, job.ticket_id, freshDetails.staffAnsweredCursors);
          if (freshDetails.hasRequestedHuman && !isMentionJob) {
            const humanReason = `模式 B 人工优先保护：推理中途检测到客户转人工诉求，旧答复已即时打断并移交人工。`;
            if (await handOffToHuman(deps, job, freshDetails, humanReason) === 'superseded') return;
            await recordRun(pool, job, {
              status: 'cancelled',
              startedAt,
              trace: activeTrace,
              delivery: null,
              reason: humanReason,
            });
            await endJob(pool, job, 'cancelled', humanReason);
            return;
          } else {
            const changed = freshDetails.lastEventId !== initialDetails.lastEventId ||
              freshDetails.message !== initialDetails.message || freshCoverage?.pending.some(({ seq, cursor }) =>
                seq > coverage!.latestSeq && (!cursor || !readCursors.has(cursor)));
            const reason = changed && !isMentionJob
              ? await requeueAfterInterception(freshDetails, 'customer_conversation_changed_during_processing')
              : 'processing_interrupted';
            await recordRun(pool, job, {
              status: 'cancelled',
              startedAt,
              trace: activeTrace,
              delivery: null,
              reason,
            });
            await endJob(pool, job, 'cancelled', reason);
            // A shutdown must not strand admitted messages without a queued job.
            if (reason === 'processing_interrupted' && !isMentionJob) await keepSuccessor(reason);
            return;
          }
        }
        if (agentErr instanceof ModelTurnTimeout && job.attempts === 1) {
          // Reclaim the same job. Its successor may already occupy the queued slot.
          // A fresh claim rechecks takeover, reloads messages and resumes the checkpoint.
          clearInterval(leaseTimer);
          await checkpointWrites;
          await pool.query(`UPDATE case_jobs SET lease_expires_at = NOW(), updated_at = NOW(), dead_letter_reason = $4
              WHERE job_id = $1 AND lease_owner = $2 AND attempts = $3 AND status = 'running'`,
            [job.job_id, job.lease_owner, job.attempts, agentErr.message]);
          console.warn(`[Worker] Retrying ticket #${job.ticket_id}: ${agentErr.message}`);
          return;
        }
        if (isModelQuotaError(agentErr)) {
          try {
            const pause = await postponeJobForModelQuota(pool, endpointKey, lease, preparation.observedWindowId);
            if (pause.shouldAlert) {
              const oldest = await oldestWaitingTicket(pool).catch(() => undefined);
              await deps.sendAlert({
                ticketId: job.ticket_id, title: '模型端点额度不足', status: '端点暂缓处理',
                note: [`HTTP 402，连续暂停 ${pause.consecutiveWindows ?? 1} 次。下次尝试时间 ${pause.retryAt?.toISOString()}。`,
                  oldest ? `最久待答工单 #${oldest.ticket_id} 已等待 ${oldest.minutes} 分钟。` : ''].filter(Boolean).join('\n'),
              });
            }
          } catch (error) {
            console.error('[Worker] Could not persist model cooldown or send alert:', error);
          }
          return;
        }
        throw agentErr;
      }
    }

    if (!publicReplyAllowed) {
      const delivery = await deliverInternalDraft({
        pool,
        jobId: job.job_id,
        ticketId: job.ticket_id,
        customerReply: agentResult.customerReply,
        operatorAnswer: agentResult.operatorAnswer,
        ...config.zendesk,
      });
      console.log(`[Worker] Operator mention draft delivered as an internal Zendesk note for ticket #${job.ticket_id}; status=${delivery.status}.`);
      await recordRun(pool, job, {
        status: 'completed',
        startedAt,
        trace: agentResult.trace,
        delivery,
        internalDraft: formatInternalDraft(agentResult.customerReply, agentResult.operatorAnswer),
      });
      await endJob(pool, job, 'completed');
      return;
    }

    await checkpointWrites;

    // The final check must describe exactly the draft being sent. A run that
    // did not perform it (or whose session could not absorb the latest input)
    // is checked here; new input then goes to a durable successor.
    const consumedCursors: string[] = agentResult.consumedUpdateCursors ?? [];
    let decision: FinalCheckDecision;
    if (agentResult.finalCheck === 'stopped') {
      decision = { action: 'stop', reason: agentResult.stopReason ?? stopReason ?? 'processing_interrupted' };
    } else if (agentResult.finalCheck === 'unsettled') {
      decision = { action: 'revise' };
    } else if (agentResult.finalCheck === 'passed' && deliveryPlan?.consumedKey === consumedKey(consumedCursors)) {
      decision = { action: 'deliver' };
    } else {
      decision = await finalCheck(consumedCursors);
    }
    if (decision.action === 'stop') {
      await finishStopped(decision.reason, agentResult.trace, agentResult.customerReply);
      return;
    }
    if (decision.action === 'revise' || abortController.signal.aborted || !deliveryPlan) {
      const interceptReason = decision.action === 'revise'
        ? await requeueAfterInterception(latestDetails, 'customer_conversation_changed_during_processing')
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

    const plan = deliveryPlan;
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
        reason = await requeueAfterInterception(latestDetails, delivered.outcome === 'new_customer_message'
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
    console.error(`[Worker] Job ${job.job_id} failed:`, runErr.message);
    await recordRun(pool, job, {
      status: 'failed',
      startedAt,
      trace: activeTrace,
      delivery: null,
      reason: runErr.message,
    });
    await endJob(pool, job, 'failed', runErr.message);

    // 🚨 Dispatch Feishu failure alert with draft reply (if generated)
    await deps.sendAlert({
      title: '🚨 Dify 工单投递/处理失败警告',
      ticketId: job.ticket_id,
      status: '处理/投递失败',
      reason: runErr.message,
      draftReply: activeTrace?.finalReply || undefined,
    });
  } finally {
    clearInterval(monitorTimer);
    clearInterval(leaseTimer);
    await prewarm.release('job_exit');
  }
}
