import type { AgentRunOptions, AgentTracePayload } from '../agent.js';
import { isModelQuotaError, modelEndpointKey, postponeJobForModelQuota, prepareModelEndpoint, recordModelRecovery } from '../endpoint-cooldown.js';
import { pendingSuccessor } from '../job-queue.js';
import { oldestWaitingTicket } from '../queue-alerts.js';
import { ModelTurnTimeout } from '../model-turn-watchdog.js';
import { parseModelConfig } from '../model-config.js';
import { sumRoundTokens } from '../round-telemetry.js';
import { finish } from './finish.js';
import type { ClaimedJob, JobDeps } from './types.js';

export async function prepareJobModel(job: ClaimedJob, { pool }: JobDeps) {
  const modelSettings = await pool.query("SELECT value FROM system_settings WHERE key = 'model_config'");
  const modelConfig = parseModelConfig(modelSettings.rows[0]?.value);
  const endpointKey = modelEndpointKey(modelConfig.baseUrl);
  const lease = { jobId: job.job_id, ticketId: job.ticket_id, leaseOwner: job.lease_owner };
  const preparation = await prepareModelEndpoint(pool, endpointKey, lease);
  if (preparation.outcome !== 'ready') return null;
  return { modelConfig, endpointKey, lease, observedWindowId: preparation.observedWindowId };
}

export class JobExecution {
  readonly startedAt: Date;
  readonly leaseTimer: ReturnType<typeof setInterval>;
  trace: Partial<AgentTracePayload> | null = null;

  constructor(private readonly job: ClaimedJob, private readonly deps: JobDeps) {
    this.startedAt = deps.now();
    const { pool, activeJobs, config } = deps;
    console.log(`[Worker] 🚀 Processing job ${job.job_id} for ticket #${job.ticket_id} (active concurrency: ${activeJobs.size}/${config.workerConcurrency})`);
    this.leaseTimer = setInterval(() => {
      pool.query(`UPDATE case_jobs SET lease_expires_at = NOW() + interval '180 seconds',
          heartbeat_at = NOW(), updated_at = NOW() WHERE job_id = $1 AND status = 'running'
          AND lease_owner = $2 AND attempts = $3`, [job.job_id, job.lease_owner, job.attempts])
        .catch((error: Error) => console.warn('[Worker] Lease heartbeat failed:', error.message));
    }, 60_000);
  }

  async runModel(
    prepared: NonNullable<Awaited<ReturnType<typeof prepareJobModel>>>,
    options: Omit<AgentRunOptions, 'ticketId' | 'tools' | 'modelProvider' | 'modelName' | 'modelBaseUrl' | 'apiKey' | 'refusalFallback'>,
    flushCheckpoints?: () => Promise<unknown>,
  ) {
    const { job, deps, startedAt } = this;
    const { pool } = deps;
    const { modelConfig, endpointKey, lease, observedWindowId } = prepared;
    const traceContext = {
      ticketId: job.ticket_id, customerMessage: options.customerMessage,
      requesterEmail: options.requesterEmail, model: modelConfig.model,
    };
    this.trace = traceContext;
    try {
      const agentResult = await deps.runAgent({
        ...options,
        ticketId: job.ticket_id,
        tools: deps.tools,
        modelProvider: modelConfig.provider,
        modelBaseUrl: modelConfig.baseUrl,
        modelName: modelConfig.model,
        reasoning: modelConfig.reasoning,
        refusalFallback: modelConfig.refusalFallback,
        apiKey: modelConfig.apiKey,
        onRoundTelemetry: (rounds) => {
          // Keep metrics if the run aborts or fails before a final trace exists,
          // without wiping extracted steps/toolCalls or question metadata.
          const roundList = [...rounds];
          this.trace = {
            ...traceContext,
            ...(this.trace ?? {}),
            model: this.trace?.model || modelConfig.model,
            rounds: roundList,
            tokens: sumRoundTokens(roundList),
          };
        },
        onTrace: (trace) => {
          this.trace = {
            ...traceContext,
            ...trace,
            ticketId: trace.ticketId ?? traceContext.ticketId,
            customerMessage: trace.customerMessage ?? traceContext.customerMessage,
            requesterEmail: trace.requesterEmail ?? traceContext.requesterEmail,
            model: trace.model ?? traceContext.model,
          };
        },
      });
      this.trace = agentResult.trace;
      if (observedWindowId && agentResult.trace?.rounds?.length) {
        await recordModelRecovery(pool, endpointKey, observedWindowId)
          .catch(error => console.warn('[Worker] Could not reset model cooldown count:', error.message));
      }
      console.log(`[Worker] Pi Agent completed reasoning for ticket #${job.ticket_id} in ${deps.now().getTime() - startedAt.getTime()}ms (${agentResult.trace.toolCalls.length} tool calls).`);
      return agentResult;
    } catch (agentErr: any) {
      if (options.abortSignal?.aborted || agentErr.name === 'AbortError') throw agentErr;
      if (agentErr instanceof ModelTurnTimeout && job.attempts === 1) {
        // Reclaim the same job. Its successor may already occupy the queued slot.
        clearInterval(this.leaseTimer);
        await flushCheckpoints?.();
        await pool.query(`UPDATE case_jobs SET lease_expires_at = NOW(), updated_at = NOW(), dead_letter_reason = $4
            WHERE job_id = $1 AND lease_owner = $2 AND attempts = $3 AND status = 'running'`,
          [job.job_id, job.lease_owner, job.attempts, agentErr.message]);
        console.warn(`[Worker] Retrying ticket #${job.ticket_id}: ${agentErr.message}`);
        return;
      }
      if (isModelQuotaError(agentErr)) {
        try {
          const pause = await postponeJobForModelQuota(pool, endpointKey, lease, observedWindowId);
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

  async fail(reason: string) {
    const { deps, job, startedAt } = this;
    const { pool } = deps;
    console.error(`[Worker] Job ${job.job_id} failed:`, reason);
    await finish(pool, job, {
      status: 'failed',
      startedAt,
      trace: this.trace,
      delivery: null,
      reason,
    });

    // A queued customer job answers the same messages; it alerts if it fails too.
    if (!job.is_operator_mention) {
      const successor = await pendingSuccessor(pool, job).catch((error: Error) => {
        console.warn('[Worker] Could not check for a successor job before alerting:', error.message);
        return null;
      });
      if (successor) {
        console.warn(`[Worker] No failure alert for ticket #${job.ticket_id}: job ${successor} will answer its customer messages.`);
        return;
      }
    }

    // 🚨 Dispatch Feishu failure alert with draft reply (if generated)
    await deps.sendAlert({
      title: '🚨 Dify 工单投递/处理失败警告',
      ticketId: job.ticket_id,
      status: '处理/投递失败',
      reason,
      draftReply: this.trace?.finalReply || undefined,
    });
  }
}
