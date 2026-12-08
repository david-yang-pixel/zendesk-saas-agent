import { randomUUID } from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { activeModelClaimDelay } from './endpoint-cooldown.js';
import { startQueueAlerts } from './queue-alerts.js';
import { loadWorkerEnvironment, MissingSettingsError, readWorkerConfig } from './config.js';
import type { CustomTool } from './mcp.js';
import { createOpenConnectorServiceConfig, discoverOpenConnectorTools, startReadToolDirectoryRefresh } from './openconnector.js';
import { runPiSupportAgent } from './agent.js';
import { findPublicDeliveryEvidence, prepareBrowserRelay, releaseBrowserRelayPrepare, sendBrowserRelay } from './relay.js';
import { loadConversation } from './conversation.js';
import { sendFeishuAlert, HumanAlertTracker } from './alerts.js';
import { getTicketDetails, readZendeskTicketState, ticketEligibility } from './ticket-context.js';
import { ticketContextSettings } from './ticket-context-settings.js';
import { claimNextJob, claimPublicDeliveryCheck, confirmPublicDelivery, finishPublicDeliveryCheck, markPublicDeliveryUncertain } from './job-queue.js';
import { runCustomerJob } from './jobs/customer-job.js';
import { runMentionJob } from './jobs/mention-job.js';
import type { JobDeps } from './jobs/types.js';
import {
  addZendeskTicketTags, HANDOFF_ALERT_TIMEOUT_MS, HANDOFF_CONVERSATION_TIMEOUT_MS,
  HANDOFF_REPLY_TIMEOUT_MS, processHandoff, runHandoffLoop,
} from './human-handoff.js';

loadWorkerEnvironment();
function startupConfig() {
  try {
    return readWorkerConfig();
  } catch (error) {
    if (!(error instanceof MissingSettingsError)) throw error;
    console.error(`[Worker] Fatal: ${error.message}`);
    process.exit(1);
  }
}
const config = startupConfig();

const WORKER_ID = `pi-agent-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const humanAlertTracker = new HumanAlertTracker(30 * 60 * 1000);

const pool = new pg.Pool({ connectionString: config.databaseUrl });

async function main() {
  console.log(`[Worker] Starting Pi Agent Worker (${WORKER_ID}) on port ${config.servicePort}...`);

  // Start HTTP healthcheck server
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz' || req.url === '/readyz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ready', worker: WORKER_ID, service: 'pi-agent' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(config.servicePort, '0.0.0.0', () => {
    console.log(`[Worker] Healthcheck listening on http://0.0.0.0:${config.servicePort}/readyz`);
  });

  if (!config.feishuWebhookUrl) {
    console.warn('[Worker] FEISHU_WEBHOOK_URL is not configured; human takeover and failure alerts are disabled.');
  }
  const openConnectorService = createOpenConnectorServiceConfig(
    config.openConnector.mcpUrl,
    config.openConnector.runtimeToken,
  );
  const allTools: CustomTool[] = await discoverOpenConnectorTools(openConnectorService);
  if (allTools.length === 0) {
    throw new Error('OpenConnector exposed no permitted investigation tools');
  }
  console.log(`[Worker] Loaded ${allTools.length} read-only investigation controls from OpenConnector`);
  // Keep the connected read-only directory warm so each run gets it in its prompt.
  const stopDirectoryRefresh = startReadToolDirectoryRefresh(openConnectorService);

  console.log(`[Worker] Concurrency limit initialized to ${config.workerConcurrency} parallel jobs`);

  interface ActiveJobContext {
    jobId: string;
    ticketId: number;
    abortController: AbortController;
    startedAt: number;
    completion?: Promise<void>;
  }
  const activeJobs = new Map<string, ActiveJobContext>();

  const readEligibility: JobDeps['readEligibility'] = async (ticketId, state, signal) => {
    // Fall back to the Zendesk API used by ingress when connector metadata lacks assignment or status.
    const ticketState = state ?? await readZendeskTicketState({ ...config.zendesk, ticketId, signal });
    return ticketEligibility(ticketState, config.automationAuthorIds);
  };
  const deps: JobDeps = {
    pool, config, openConnector: openConnectorService, tools: allTools, activeJobs, humanAlertTracker,
    now: () => new Date(),
    async readTicket(ticketId, { signal, coverage, eligibility }) {
      const settings = await ticketContextSettings(pool, ticketId, config.automationAuthorIds);
      const details = await getTicketDetails(ticketId, openConnectorService, signal, coverage, settings);
      return {
        ...details,
        observedResume: settings.handoffResume ?? null,
        eligibility: eligibility ? await readEligibility(ticketId, details.ticketState, signal) : null,
      };
    },
    readEligibility,
    runAgent: runPiSupportAgent,
    sendAlert: params => sendFeishuAlert(config.feishuWebhookUrl, params),
    relay: { send: sendBrowserRelay, prepare: prepareBrowserRelay, release: releaseBrowserRelayPrepare },
  };

  // Main polling loop
  let running = true;
  const shutdown = () => {
    console.log('[Worker] Graceful shutdown initiated. Aborting active jobs...');
    running = false;
    for (const ctx of activeJobs.values()) {
      console.log(`[Worker] Aborting active job ${ctx.jobId} for ticket #${ctx.ticketId}...`);
      ctx.abortController.abort();
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Customer "human" commands recorded by ingress: tag, alert, acknowledge.
  const stopQueueAlerts = startQueueAlerts(pool, config.feishuWebhookUrl);
  const handoffLoop = runHandoffLoop({
    pool,
    isRunning: () => running,
    process: row => processHandoff(row, {
      pool,
      tag: config.humanHandoffTag,
      now: () => new Date(),
      alertTracker: humanAlertTracker,
      // With no webhook configured, alerts are disabled, not undelivered.
      sendAlert: async params => !config.feishuWebhookUrl || sendFeishuAlert(config.feishuWebhookUrl, params,
        (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(HANDOFF_ALERT_TIMEOUT_MS) })),
      addTags: (ticketId, tags) => addZendeskTicketTags({
        ...config.zendesk, ticketId, tags,
      }),
      loadConversation: ticketId => deps.readTicket(ticketId, {
        signal: AbortSignal.timeout(HANDOFF_CONVERSATION_TIMEOUT_MS), eligibility: true,
      }),
      sendReply: async (ticketId, body) => {
        // The relay's "reply human" footer would ask a customer who just did so to do it again.
        await sendBrowserRelay(config.browserRelay.url, config.browserRelay.apiKey, ticketId, body, {
          signal: AbortSignal.timeout(HANDOFF_REPLY_TIMEOUT_MS),
          appendFooter: false,
        });
      },
    }),
  });

  async function reconcilePublicDelivery() {
    const delivery = await claimPublicDeliveryCheck(pool);
    if (!delivery) return;
    let evidence;
    let reason = delivery.last_error ?? 'public_delivery_confirmation_missing_after_dispatch';
    try {
      const conversation = await loadConversation(delivery.ticket_id, openConnectorService, AbortSignal.timeout(20_000));
      evidence = findPublicDeliveryEvidence(conversation, delivery.delivery_id, delivery.started_at);
    } catch (error) {
      if (!delivery.last_error) reason = 'public_delivery_history_unavailable';
      console.warn(`[Worker] Public delivery history check failed for ${delivery.delivery_id}`,
        error instanceof Error ? error.name : 'unknown error');
    }
    if (evidence) {
      await confirmPublicDelivery(pool, delivery, evidence);
      console.log(`[Worker] Reconciled public delivery ${delivery.delivery_id} for ticket #${delivery.ticket_id}`);
      return;
    }

    const unresolved = await markPublicDeliveryUncertain(pool, delivery, reason);
    if (unresolved?.status !== 'uncertain') return;
    let alerted = false;
    if (!delivery.alert_sent_at && config.feishuWebhookUrl) {
      alerted = await sendFeishuAlert(config.feishuWebhookUrl, {
        title: '🚨 Zendesk 公开回复投递待核实', color: 'orange',
        ticketId: delivery.ticket_id, status: '可能已发送，自动公开回复已暂停',
        note: `投递编号 ${delivery.delivery_id}。请先在 Zendesk 核实对话和发送记录，再决定是否回复。`,
      }, (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(HANDOFF_ALERT_TIMEOUT_MS) }));
    }
    await finishPublicDeliveryCheck(pool, delivery.delivery_id, alerted);
  }

  let deliveryCheck: Promise<void> | undefined;
  let nextDeliveryCheckAt = 0;
  while (running) {
    try {
      if (!deliveryCheck && Date.now() >= nextDeliveryCheckAt) {
        nextDeliveryCheckAt = Date.now() + 1_500;
        deliveryCheck = reconcilePublicDelivery()
          .catch(error => console.error('[Worker] Public delivery recovery failed:', error))
          .finally(() => { deliveryCheck = undefined; });
      }
      if (activeJobs.size >= config.workerConcurrency) {
        await new Promise(r => setTimeout(r, 500));
        continue;
      }

      const job = await claimNextJob(pool, `${WORKER_ID}:${randomUUID()}`, activeModelClaimDelay);
      if (!running) break;
      if (!job) {
        await new Promise(r => setTimeout(r, 1500));
        continue;
      }

      console.log(`[Worker] Claimed job ${job.job_id} for ticket #${job.ticket_id}`);
      const abortController = new AbortController();
      const jobContext: ActiveJobContext = {
        jobId: job.job_id,
        ticketId: job.ticket_id,
        abortController,
        startedAt: Date.now(),
      };
      activeJobs.set(job.lease_owner, jobContext);

      // Launch job asynchronously in concurrency pool
      const runJob = job.is_operator_mention ? runMentionJob : runCustomerJob;
      jobContext.completion = runJob(job, abortController, deps)
        .catch(err => {
          console.error(`[Worker] Unhandled error processing job ${job.job_id}:`, err);
        })
        .finally(() => {
          activeJobs.delete(job.lease_owner);
        });

    } catch (loopErr: any) {
      console.error('[Worker] Polling loop error:', loopErr.message);
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  stopDirectoryRefresh();
  await Promise.all([stopQueueAlerts(), handoffLoop, deliveryCheck, ...[...activeJobs.values()].map(ctx => ctx.completion)]);
  console.log('[Worker] Shutting down cleanly...');
  server.close();
  await pool.end();
}

export const workerCompletion = main().catch(err => {
  console.error('[Worker] Fatal error:', err);
  process.exit(1);
});
