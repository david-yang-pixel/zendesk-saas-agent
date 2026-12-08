import fs from 'node:fs';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { formatInternalDraft } from './internal-draft-delivery.js';
import { detectCustomerLanguage } from './reply-policy.js';
import { ModelTurnTimeout } from './model-turn-watchdog.js';
import { isModelQuotaError } from './endpoint-cooldown.js';
import { loadCustomerCoverage, requeueLatestConversation } from './job-queue.js';
import { CustomerUpdateChannel } from './customer-updates.js';
import { sumRoundTokens } from './round-telemetry.js';

// Exercise the actual worker closure without importing its process startup,
// production DB connection, mention polling, or delivery services.
function workerJob(overrides: Record<string, unknown>) {
  // The production wrapper adds the ticket's assignee/status eligibility; these doubles describe an eligible ticket.
  const readDetails = overrides.getTicketDetails as ((...args: unknown[]) => Promise<any>) | undefined;
  if (readDetails) overrides = { ...overrides, getTicketDetails: async (...args: unknown[]) => {
    const details = await readDetails(...args);
    return details && typeof details === 'object' ? { eligibility: 'eligible', ...details } : details;
  } };
  const dependencies = {
    formatInternalDraft, detectCustomerLanguage, requeueLatestConversation, loadCustomerCoverage,
    ModelTurnTimeout, CustomerUpdateChannel, sumRoundTokens, requeuePendingCustomerMessages: vi.fn(async () => null),
    loadInvestigationCheckpoint: async () => null, saveInvestigationCheckpoint: async () => true,
    modelEndpointKey: () => 'test-endpoint', isModelQuotaError, oldestWaitingTicket: async () => undefined,
    prepareModelEndpoint: async () => ({ outcome: 'ready', observedWindowId: null }),
    deferUnconfirmedConversation: vi.fn(async () => false), WORKER_ID: 'worker-test',
    completePreviouslySentPublicJob: async () => false,
    describeReadToolDirectory: async () => undefined,
    config: {
      workerConcurrency: overrides.MAX_CONCURRENT_JOBS,
      browserRelay: {
        url: overrides.BROWSER_RELAY_URL ?? '',
        apiKey: overrides.BROWSER_RELAY_KEY ?? '',
        prewarmEnabled: overrides.BROWSER_RELAY_PREWARM_ENABLED ?? true,
      },
      zendesk: {
        baseUrl: overrides.ZENDESK_BASE_URL,
        email: overrides.ZENDESK_EMAIL,
        apiToken: overrides.ZENDESK_API_TOKEN,
      },
      feishuWebhookUrl: overrides.FEISHU_WEBHOOK_URL,
    },
    prepareBrowserRelay: vi.fn(async (_url: string, _key: string, ticketId: number) => ({
      ok: true, ticket_id: ticketId, status: 'prepared',
    })),
    releaseBrowserRelayPrepare: vi.fn(async (_url: string, _key: string, ticketId: number) => ({
      ok: true, ticket_id: ticketId, released: true,
    })),
    ...overrides,
  };
  const source = fs.readFileSync(new URL('./worker.ts', import.meta.url), 'utf8');
  const start = source.indexOf('  async function processJob(');
  const end = source.indexOf('\n  while (running)', start);
  if (start < 0 || end < 0) throw new Error('Worker lifecycle test boundary changed');
  const js = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(dependencies), `${js}; return processJob;`)(...Object.values(dependencies));
}
afterEach(() => vi.useRealTimers());
it('webhook UUID jobs load instructions by event ID and bypass customer-only guards without logging the note', async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const query = vi.fn(async () => ({ rows: [{ payload: { body: '@agent private-test-note' } }] }));
  const runPiSupportAgent = vi.fn(async () => { throw new Error('test-stop'); });
  const markJobCancelled = vi.fn();
  const process = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query },
    isTicketHumanCancelled: async () => true,
    getTicketDetails: async () => ({ isAlreadyAnswered: true, hasRequestedHuman: true, message: 'customer' }),
    getActiveModelConfig: async () => ({ model: 'test' }),
    openConnectorService: {}, allTools: [], runPiSupportAgent,
    recordJobOutcome: vi.fn(), markJobFailed: vi.fn(), markJobCancelled,
    sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
  });
  try {
    await process({ job_id: 'test', ticket_id: 99999, event_id: 'uuid-webhook', expected_event_id: 'mention:1234' }, new AbortController());
    expect(query).toHaveBeenCalledWith('SELECT payload FROM events WHERE event_id = $1 LIMIT 1', ['uuid-webhook']);
    expect(runPiSupportAgent).toHaveBeenCalledWith(expect.objectContaining({ customerMessage: expect.stringContaining('@agent private-test-note') }));
    expect(markJobCancelled).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-test-note');
    expect(vi.getTimerCount()).toBe(0);
  } finally { log.mockRestore(); }
});
it('records a context-read failure, marks the job failed, and clears its lease heartbeat', async () => {
  vi.useFakeTimers();
  const recordJobOutcome = vi.fn();
  const markJobFailed = vi.fn();
  const sendFeishuAlert = vi.fn();
  const job = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn() },
    isTicketHumanCancelled: vi.fn(async () => false),
    getTicketDetails: vi.fn(async () => { throw new Error('context unavailable'); }),
    openConnectorService: {}, recordJobOutcome, markJobFailed, sendFeishuAlert, FEISHU_WEBHOOK_URL: 'test',
  });
  await job({ job_id: 'test-job', ticket_id: 3726, event_id: 'mention:test' }, new AbortController());
  expect(recordJobOutcome).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', errorReason: 'context unavailable' }));
  expect(markJobFailed).toHaveBeenCalledWith(expect.objectContaining({ job_id: 'test-job' }), 'context unavailable');
  expect(sendFeishuAlert).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it('clears the heartbeat when a duplicate-reply guard cancels before analysis', async () => {
  vi.useFakeTimers();
  const markJobCancelled = vi.fn();
  const markJobFailed = vi.fn();
  const job = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
    isTicketHumanCancelled: vi.fn(async () => false),
    getTicketDetails: vi.fn(async () => ({ isAlreadyAnswered: true })),
    openConnectorService: {}, markJobCancelled, markJobFailed,
  });
  await job({ job_id: 'test-job', ticket_id: 3726 }, new AbortController());
  expect(markJobCancelled).toHaveBeenCalledOnce();
  expect(markJobFailed).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('uses two context reads before delivering a customer-origin public reply', async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const getTicketDetails = vi.fn(async () => ({
    isAlreadyAnswered: false, hasRequestedHuman: false,
    message: 'hello', lastEventId: 'customer:1234', customerEventsCount: 1,
  }));
  const query = vi.fn(async (sql: string) => sql.startsWith('SELECT payload')
    ? { rows: [{ payload: { body: '@agent reply to the customer' } }] }
    : { rows: [], rowCount: 0 });
  const sendBrowserRelay = vi.fn(async () => ({ ok: true, status: 'sent', ticket_id: 3726, total_duration_ms: 5 }));
  const deliverWithCustomerCoverage = vi.fn(async (_pool, _opts, deliver) => ({
    outcome: 'delivered', deliveryId: 'id', delivery: await deliver('id', _opts.reply), jobStatus: 'completed',
  }));
  const markJobFailed = vi.fn();
  const process = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query },
    isTicketHumanCancelled: async () => false, getTicketDetails,
    getActiveModelConfig: async () => ({ model: 'test' }),
    openConnectorService: {}, allTools: [],
    runPiSupportAgent: async () => ({
      reply: 'safe reply', trace: { toolCalls: [], rounds: [], totalDurationMs: 1 },
    }),
    sendBrowserRelay, BROWSER_RELAY_URL: 'test', BROWSER_RELAY_KEY: 'test',
    recordJobOutcome: vi.fn(), deliverWithCustomerCoverage, markJobFailed,
    sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
  });
  try {
    await process({
      job_id: 'test-job', ticket_id: 3726, generation: 1,
      event_id: 'webhook-uuid', expected_event_id: 'customer:1234',
    }, new AbortController());
    expect(getTicketDetails).toHaveBeenCalledTimes(2);
    expect(sendBrowserRelay).toHaveBeenCalledExactlyOnceWith('test', 'test', 3726, 'safe reply', expect.objectContaining({ deliveryId: 'id' }));
    expect(deliverWithCustomerCoverage).toHaveBeenCalledOnce();
    expect(markJobFailed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    log.mockRestore();
  }
});

it('writes the English customer draft as an internal note for a mention, never as a public reply', async () => {
  vi.useFakeTimers();
  const query = vi.fn(async (sql: string) => sql.startsWith('SELECT payload')
    ? { rows: [{ payload: { body: '@David Yang 看下这个工单用户的教育积分情况' } }] }
    : { rows: [], rowCount: 0 });
  const sendBrowserRelay = vi.fn();
  const deliverInternalDraft = vi.fn(async () => ({ channel: 'zendesk-internal-note', status: 'sent' }));
  const recordJobOutcome = vi.fn();
  const markJobSucceeded = vi.fn();
  const runPiSupportAgent = vi.fn(async () => ({
    reply: '', customerReply: 'We are reviewing the current credits policy.', internalNote: 'private analysis',
    operatorAnswer: '该工作区在教育优惠期内，积分是一次性 200，不按月刷新。',
    trace: { toolCalls: [], rounds: [], totalDurationMs: 1, finalReply: '' },
  }));
  const process = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query },
    isTicketHumanCancelled: async () => false,
    getTicketDetails: async () => ({ isAlreadyAnswered: true, hasRequestedHuman: false, message: 'customer' }),
    getActiveModelConfig: async () => ({ model: 'test' }),
    openConnectorService: {}, allTools: [], runPiSupportAgent,
    sendBrowserRelay, deliverInternalDraft, recordJobOutcome, markJobSucceeded, markJobFailed: vi.fn(),
    ZENDESK_BASE_URL: 'https://example.zendesk.com', ZENDESK_EMAIL: 'agent@example.com', ZENDESK_API_TOKEN: 'test-token',
    sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
  });
  await process({ job_id: 'test-job', ticket_id: 3726, generation: 1, event_id: 'mention:test' }, new AbortController());
  expect(runPiSupportAgent).toHaveBeenCalledWith(expect.objectContaining({ publicReplyAllowed: false }));
  expect(sendBrowserRelay).not.toHaveBeenCalled();
  expect(deliverInternalDraft).toHaveBeenCalledWith(expect.objectContaining({
    jobId: 'test-job', ticketId: 3726,
    customerReply: 'We are reviewing the current credits policy.',
    operatorAnswer: '该工作区在教育优惠期内，积分是一次性 200，不按月刷新。',
  }));
  expect(deliverInternalDraft.mock.calls[0]?.[0]).not.toHaveProperty('internalNote');
  expect(recordJobOutcome).toHaveBeenCalledWith(expect.objectContaining({
    status: 'completed', delivery: { channel: 'zendesk-internal-note', status: 'sent' },
    internalDraft: expect.stringMatching(/^AI 调查结论（仅内部可见）\n\n该工作区在教育优惠期内.*\n---\n客户回复草稿（英文，未发送给客户）：\n\nWe are reviewing the current credits policy\.$/s),
  }));
  expect(markJobSucceeded).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('does not treat an explicit public-reply request inside an operator mention as public authorization', async () => {
  vi.useFakeTimers();
  const sendBrowserRelay = vi.fn();
  const deliverInternalDraft = vi.fn(async () => ({ channel: 'zendesk-internal-note', status: 'sent' }));
  const runPiSupportAgent = vi.fn(async () => ({
    reply: '', customerReply: 'Hello, here is the draft.',
    trace: { toolCalls: [], rounds: [], totalDurationMs: 1, finalReply: '' },
  }));
  const job = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2,
    pool: { query: vi.fn(async () => ({ rows: [{ payload: { body: '@agent 请公开回复客户' } }] })) },
    isTicketHumanCancelled: async () => false,
    getTicketDetails: async () => ({ message: 'hello', isAlreadyAnswered: false, hasRequestedHuman: false }),
    getActiveModelConfig: async () => ({ model: 'test' }), openConnectorService: {}, allTools: [],
    runPiSupportAgent, sendBrowserRelay, deliverInternalDraft,
    ZENDESK_BASE_URL: 'https://example.zendesk.com', ZENDESK_EMAIL: 'agent@example.com', ZENDESK_API_TOKEN: 'test-token',
    recordJobOutcome: vi.fn(), markJobSucceeded: vi.fn(), markJobFailed: vi.fn(),
    sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
  });
  await job({ job_id: 'test-job', ticket_id: 3726, event_id: 'mention:1234' }, new AbortController());
  expect(runPiSupportAgent).toHaveBeenCalledWith(expect.objectContaining({ publicReplyAllowed: false }));
  expect(deliverInternalDraft).toHaveBeenCalledOnce();
  expect(sendBrowserRelay).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

// Enforces case_jobs.event_id -> events.event_id like production, which is
// exactly the constraint ticket #5352 violated on requeue.
function fkEnforcingPool(knownEvents: string[], runningJob: Record<string, unknown>) {
  const events = new Set(knownEvents);
  const jobs: Record<string, any>[] = [{ ...runningJob, status: 'running' }];
  const query = vi.fn(async (sql: string, params: any[] = []) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim())) return { rows: [], rowCount: 0 };
    if (sql.includes('SELECT generation, human_cancelled_at')) {
      return { rows: [{ generation: runningJob.generation, human_cancelled_at: null }] };
    }
    if (sql.includes('SELECT generation, is_operator_mention')) {
      return { rows: [{ ...runningJob, status: 'running', lease_owner: 'worker-test' }] };
    }
    if (sql.includes('INSERT INTO events')) {
      events.add(params[0]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO case_jobs')) {
      const eventId = params[2];
      if (!events.has(eventId)) {
        throw new Error('insert or update on table "case_jobs" violates foreign key constraint "case_jobs_event_id_fkey"');
      }
      jobs.push({ job_id: params[0], event_id: eventId, expected_event_id: params[3], ticket_id: runningJob.ticket_id, status: 'queued' });
      return { rows: [{ job_id: params[0] }], rowCount: 1 };
    }
    if (sql.includes('UPDATE case_jobs') && sql.includes("status = 'queued'")) {
      const queued = jobs.filter(job => job.status === 'queued');
      return { rows: queued.map(job => ({ job_id: job.job_id })), rowCount: queued.length };
    }
    return { rows: [], rowCount: 0 };
  });
  return { events, jobs, pool: { query, connect: async () => ({ query, release: () => {} }) } };
}

const ticket5352Job = { job_id: '880b1790-test', ticket_id: 5352, generation: 1, attempts: 1, lease_owner: 'worker-test', event_id: 'webhook-uuid-1', expected_event_id: 'webhook-uuid-1' };
const firstQuestion = { cursors: ['zendesk:41230000001'], text: 'first question', attachments: [], requestsHuman: false };
const followUp = { cursors: ['zendesk:41230000002'], text: 'Conversation with n77 follow-up', attachments: [], requestsHuman: false };
const beforeReasoning = { isAlreadyAnswered: false, hasRequestedHuman: false, message: 'first question', lastEventId: '41230000001', customerEventsCount: 1,
  readCustomerMessages: [{ cursors: firstQuestion.cursors }], unrepliedMessages: [firstQuestion] };
// The new comment is visible in Zendesk before ingress has recorded its webhook.
const afterReasoning = { isAlreadyAnswered: false, hasRequestedHuman: false, message: 'Conversation with n77 follow-up', lastEventId: '41230000002', customerEventsCount: 2,
  readCustomerMessages: [{ cursors: firstQuestion.cursors }, { cursors: followUp.cursors }], unrepliedMessages: [firstQuestion, followUp] };

function interceptionHarness(overrides: Record<string, unknown> = {}) {
  const db = fkEnforcingPool(['webhook-uuid-1'], ticket5352Job);
  const spies = {
    recordJobOutcome: vi.fn(), markJobCancelled: vi.fn(), markJobFailed: vi.fn(), markJobSucceeded: vi.fn(),
    sendFeishuAlert: vi.fn(), sendBrowserRelay: vi.fn(),
  };
  const getTicketDetails = vi.fn()
    .mockResolvedValueOnce(beforeReasoning)
    .mockResolvedValue(afterReasoning);
  const job = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: db.pool,
    isTicketHumanCancelled: async () => false, getTicketDetails,
    getActiveModelConfig: async () => ({ model: 'test' }), openConnectorService: {}, allTools: [],
    runPiSupportAgent: async () => ({ reply: 'stale reply', trace: { toolCalls: [], rounds: [], totalDurationMs: 1, finalReply: 'stale reply' } }),
    BROWSER_RELAY_URL: 'test', BROWSER_RELAY_KEY: 'test', FEISHU_WEBHOOK_URL: 'test',
    ...spies, ...overrides,
  });
  return { db, job, ...spies };
}

function expectCancelledNotFailed(h: ReturnType<typeof interceptionHarness>) {
  expect(h.sendBrowserRelay).not.toHaveBeenCalled();
  expect(h.markJobCancelled).toHaveBeenCalledOnce();
  expect(h.markJobFailed).not.toHaveBeenCalled();
  expect(h.recordJobOutcome).toHaveBeenCalledTimes(1);
  expect(h.recordJobOutcome).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
  expect(h.sendFeishuAlert).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ title: expect.stringContaining('失败警告') }));
  expect(vi.getTimerCount()).toBe(0);
}

it('ticket #5352: pre-delivery interception requeues against a recorded event and stays cancelled', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const h = interceptionHarness();
    await h.job(ticket5352Job, new AbortController());
    expectCancelledNotFailed(h);
    expect(h.sendFeishuAlert).not.toHaveBeenCalled();
    const successor = h.db.jobs.find(job => job.status === 'queued');
    expect(successor).toBeDefined();
    expect(h.db.events.has(successor!.event_id)).toBe(true);
    expect(successor!.event_id).not.toBe('zendesk:41230000002');
    expect(successor!.expected_event_id).toBe('zendesk:41230000002');
  } finally { warn.mockRestore(); log.mockRestore(); }
});

function failingRequeueHarness(overrides: Record<string, unknown> = {}) {
  const h = interceptionHarness({
    requeueLatestConversation: vi.fn(async () => { throw new Error('connection terminated'); }),
    ...overrides,
  });
  // Also fail any direct INSERT so a requeue that bypasses the helper fails too.
  const query = h.db.pool.query;
  h.db.pool.query = vi.fn(async (sql: string, params?: any[]) => {
    if (sql.includes('INSERT INTO case_jobs')) throw new Error('connection terminated');
    return query(sql, params);
  });
  return h;
}

it('keeps an intercepted job cancelled and sends only a low-priority requeue alert when the requeue fails', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const h = failingRequeueHarness();
    await h.job(ticket5352Job, new AbortController());
    expectCancelledNotFailed(h);
    expect(h.markJobCancelled.mock.calls[0]?.[1]).toContain('connection terminated');
    expect(h.sendFeishuAlert).toHaveBeenCalledOnce();
    const [, alert] = h.sendFeishuAlert.mock.calls[0]!;
    expect(alert).toMatchObject({
      title: 'ℹ️ Dify 工单重新排队失败提醒（低优先级）',
      ticketId: 5352,
      reason: 'connection terminated',
      customerMessage: 'Conversation with n77 follow-up',
    });
    expect(alert.status).toContain('已取消');
    expect(alert).not.toHaveProperty('draftReply');
  } finally { warn.mockRestore(); error.mockRestore(); log.mockRestore(); }
});

it('still cancels the intercepted job when the requeue alert itself throws', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const h = failingRequeueHarness();
    h.sendFeishuAlert.mockRejectedValue(new Error('feishu down'));
    await h.job(ticket5352Job, new AbortController());
    expectCancelledNotFailed(h);
    expect(h.sendFeishuAlert).toHaveBeenCalledOnce();
  } finally { warn.mockRestore(); error.mockRestore(); log.mockRestore(); }
});

it('in-flight abort for a new customer message requeues against a recorded event and stays cancelled', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const abortController = new AbortController();
    const h = interceptionHarness({
      runPiSupportAgent: async () => {
        abortController.abort();
        const err = new Error('aborted'); err.name = 'AbortError'; throw err;
      },
    });
    await h.job(ticket5352Job, abortController);
    expectCancelledNotFailed(h);
    expect(h.sendFeishuAlert).not.toHaveBeenCalled();
    const successor = h.db.jobs.find(job => job.status === 'queued');
    expect(successor).toBeDefined();
    expect(h.db.events.has(successor!.event_id)).toBe(true);
  } finally { warn.mockRestore(); log.mockRestore(); }
});

it('hands a human request found by the worker to the handoff queue and cancels the job', async () => {
  vi.useFakeTimers();
  const handOffToHuman = vi.fn(async () => {});
  const markJobCancelled = vi.fn();
  const details = { isAlreadyAnswered: false, hasRequestedHuman: true, latestRequestedHuman: true, message: 'I want to talk to a human' };
  const job = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
    isTicketHumanCancelled: vi.fn(async () => false),
    getTicketDetails: vi.fn(async () => details),
    openConnectorService: {}, handOffToHuman, markJobCancelled,
    runPiSupportAgent: vi.fn(), recordJobOutcome: vi.fn(), markJobFailed: vi.fn(),
    sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
  });
  await job({ job_id: 'job-h', ticket_id: 5500, event_id: 'evt-1', expected_event_id: 'evt-1' }, new AbortController());
  expect(handOffToHuman).toHaveBeenCalledWith(expect.objectContaining({ job_id: 'job-h' }), expect.objectContaining(details), expect.stringContaining('人工'));
  expect(markJobCancelled).toHaveBeenCalledWith(expect.objectContaining({ job_id: 'job-h' }), expect.stringContaining('人工'));
  expect(vi.getTimerCount()).toBe(0);
});

it('waits when there is no identifiable unanswered customer input', async () => {
  const finishJob = vi.fn();
  const runPiSupportAgent = vi.fn();
  const recordJobOutcome = vi.fn();
  const job = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
    isTicketHumanCancelled: async () => false, getTicketDetails: async () => ({
      message: 'Ticket title', isAlreadyAnswered: false, unrepliedCount: 0,
      readCustomerMessages: [], visibleCustomerCursors: new Set(),
    }),
    openConnectorService: {}, finishJob, runPiSupportAgent, recordJobOutcome,
  });
  await job({ job_id: 'form-job', ticket_id: 5691, attempts: 1 }, new AbortController());
  expect(finishJob).toHaveBeenCalledWith(expect.objectContaining({ job_id: 'form-job' }), 'awaiting_customer');
  expect(recordJobOutcome).toHaveBeenCalledWith(expect.objectContaining({ status: 'awaiting_customer', delivery: null }));
  expect(runPiSupportAgent).not.toHaveBeenCalled();
});

it('defers an unseen typed webhook even when stale history shows a previous answer', async () => {
  const deferUnconfirmedConversation = vi.fn(async () => true);
  const runPiSupportAgent = vi.fn();
  const markJobCancelled = vi.fn();
  const job = workerJob({
    activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
    isTicketHumanCancelled: async () => false, getTicketDetails: async () => ({
      isAlreadyAnswered: true, visibleCustomerCursors: new Set(['messaging:previous-message']),
    }),
    openConnectorService: {}, deferUnconfirmedConversation, runPiSupportAgent, markJobCancelled,
  });
  const claimed = { job_id: 'stale-job', ticket_id: 5691, attempts: 1, lease_owner: 'worker-test', expected_event_id: 'messaging:new-message' };
  await job(claimed, new AbortController());
  expect(deferUnconfirmedConversation).toHaveBeenCalledWith(expect.anything(), claimed, 'worker-test', 1);
  expect(markJobCancelled).not.toHaveBeenCalled();
  expect(runPiSupportAgent).not.toHaveBeenCalled();
});

it('postpones a model 402 once and checks staff coverage before retrying the same ticket', async () => {
  const job = { job_id: 'quota-job', ticket_id: 5608, attempts: 1, lease_owner: 'lease-a', expected_event_id: 'messaging:m1' };
  const pool = { query: vi.fn(async () => ({ rows: [] })) };
  const postpone = vi.fn(async () => ({ outcome: 'requeued', shouldAlert: true, retryAt: new Date() }));
  const sendFeishuAlert = vi.fn();
  const runPiSupportAgent = vi.fn(async () => { throw new Error('OpenAI API error (402): credits'); });
  const markJobFailed = vi.fn();
  const markJobCancelled = vi.fn();
  const recordStaffCoverage = vi.fn();
  const context = { message: 'Billing issue', readCustomerMessages: [{ cursors: ['messaging:m1'] }], visibleCustomerCursors: new Set(['messaging:m1']) };
  const getTicketDetails = vi.fn().mockResolvedValueOnce(context).mockResolvedValueOnce({
    ...context, readCustomerMessages: [], isAlreadyAnswered: true, staffAnsweredCursors: ['messaging:m1'],
  });
  const run = workerJob({ pool, activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, isTicketHumanCancelled: async () => false,
    getTicketDetails, openConnectorService: {}, allTools: [], getActiveModelConfig: async () => ({ model: 'test' }),
    runPiSupportAgent, postponeJobForModelQuota: postpone, markJobFailed, markJobCancelled, recordStaffCoverage,
    sendFeishuAlert, FEISHU_WEBHOOK_URL: 'test', recordJobOutcome: vi.fn(),
  });
  await run(job, new AbortController());
  expect(postpone).toHaveBeenCalledWith(pool, 'test-endpoint', { jobId: 'quota-job', ticketId: 5608, leaseOwner: 'lease-a' }, null);
  await run({ ...job, lease_owner: 'lease-b' }, new AbortController());
  expect(runPiSupportAgent).toHaveBeenCalledOnce();
  expect(sendFeishuAlert).toHaveBeenCalledOnce();
  expect(recordStaffCoverage).toHaveBeenCalledWith(pool, 5608, ['messaging:m1']);
  expect(markJobCancelled).toHaveBeenCalledOnce();
  expect(markJobFailed).not.toHaveBeenCalled();
});

it('preserves full trace, toolCalls, steps and active_question across onRoundTelemetry and mid-run abort', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const recordJobOutcome = vi.fn();
    const markJobCancelled = vi.fn();
    let humanCancelled = false;
    const round1 = {
      round: 1, model: 'gpt-6.2-sol', inputTokens: 150, outputTokens: 40,
      cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      durationMs: 300, stopReason: 'toolUse', toolCallCount: 1,
      toolCalls: [{ toolCallId: 'c1', toolName: 'dify-db.query', status: 'succeeded', durationMs: 80 }],
    };
    const abortedRound2 = {
      round: 2, model: 'gpt-6.2-sol', inputTokens: 50, outputTokens: 0,
      cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      durationMs: 20, stopReason: 'aborted', toolCallCount: 0, toolCalls: [],
    };
    const runPiSupportAgent = vi.fn(async (opts: any) => {
      opts.onRoundTelemetry([round1]);
      humanCancelled = true;
      await new Promise<void>(resolve => opts.abortSignal.addEventListener('abort', () => resolve(), { once: true }));
      opts.onTrace({
        ticketId: 5868,
        requesterEmail: 'alice@example.test',
        customerMessage: 'My workflow stopped working',
        model: 'gpt-6.2-sol',
        startedAt: '2026-12-02T07:25:00.000Z',
        finishedAt: '2026-12-02T07:25:02.000Z',
        totalDurationMs: 2000,
        rounds: [round1],
        tokens: { input: 150, output: 40 },
        thinking: [],
        toolCalls: [{ toolCallId: 'c1', toolName: 'execute_action', service: 'dify-db', arguments: { sql: 'select 1' }, result: { rows: [1] }, status: 'succeeded' }],
        steps: [{ type: 'tool_call', toolCallId: 'c1', toolName: 'execute_action', service: 'dify-db', arguments: { sql: 'select 1' }, result: { rows: [1] } }],
        finalReply: '',
      });
      // A late aborted turn_end telemetry event must not clobber extracted steps/toolCalls or metadata.
      opts.onRoundTelemetry([round1, abortedRound2]);
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    const process = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: vi.fn(async () => humanCancelled),
      getTicketDetails: vi.fn(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'My workflow stopped working',
        email: 'alice@example.test', lastEventId: 'evt-1',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }], visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      getActiveModelConfig: async () => ({ model: 'gpt-6.2-sol', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [], runPiSupportAgent,
      recordJobOutcome, markJobCancelled, markJobFailed: vi.fn(), sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });

    const running = process({ job_id: 'job-5868', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());
    await vi.advanceTimersByTimeAsync(1000);
    await running;

    expect(markJobCancelled).toHaveBeenCalledWith(expect.objectContaining({ job_id: 'job-5868' }), 'human_takeover');
    expect(recordJobOutcome).toHaveBeenCalledOnce();
    const recorded = recordJobOutcome.mock.calls[0]![0];
    expect(recorded.status).toBe('cancelled');
    expect(recorded.trace).toMatchObject({
      ticketId: 5868,
      customerMessage: 'My workflow stopped working',
      requesterEmail: 'alice@example.test',
      model: 'gpt-6.2-sol',
      tokens: { input: 200, output: 40 },
    });
    expect(recorded.trace.toolCalls).toHaveLength(1);
    expect(recorded.trace.steps).toHaveLength(1);
    expect(recorded.trace.rounds).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
});

it('retains active_question metadata when a run fails after onRoundTelemetry without onTrace', async () => {
  vi.useFakeTimers();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const recordJobOutcome = vi.fn();
    const markJobFailed = vi.fn();
    const round1 = {
      round: 1, model: 'gpt-6.2-sol', inputTokens: 80, outputTokens: 15,
      cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      durationMs: 100, stopReason: 'toolUse', toolCallCount: 0, toolCalls: [],
    };
    const process = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => false,
      getTicketDetails: async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'Billing mismatch',
        email: 'bob@example.test', readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      }),
      getActiveModelConfig: async () => ({ model: 'gpt-6.2-sol', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [],
      runPiSupportAgent: async (opts: any) => {
        opts.onRoundTelemetry([round1]);
        throw new Error('upstream 500');
      },
      recordJobOutcome, markJobFailed, markJobCancelled: vi.fn(), sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });

    await process({ job_id: 'job-fail', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());
    expect(markJobFailed).toHaveBeenCalledOnce();
    expect(recordJobOutcome).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      trace: expect.objectContaining({
        ticketId: 5868,
        customerMessage: 'Billing mismatch',
        requesterEmail: 'bob@example.test',
        model: 'gpt-6.2-sol',
        rounds: [round1],
        tokens: { input: 80, output: 15 },
      }),
    }));
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    error.mockRestore();
    log.mockRestore();
  }
});

it('ignores empty investigation checkpoints on restore and skips persisting empty checkpoints', async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const saveInvestigationCheckpoint = vi.fn(async () => true);
    const runPiSupportAgent = vi.fn(async (opts: any) => {
      opts.onCheckpoint?.({
        version: 1, capturedAt: '2026-12-02T07:20:00.000Z', messages: ['messaging:m1'], checks: [], observations: [],
      });
      return { reply: 'ok', finalCheck: 'passed', trace: { toolCalls: [], rounds: [], totalDurationMs: 1 } };
    });
    const process = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => false,
      loadInvestigationCheckpoint: async () => ({
        version: 1, capturedAt: '2026-12-02T07:10:00.000Z', messages: ['messaging:old'], checks: [], observations: [],
      }),
      saveInvestigationCheckpoint,
      getTicketDetails: vi.fn(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'Hello again',
        email: 'alice@example.test', readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        unrepliedMessages: [{ cursors: ['messaging:m1'], text: 'Hello again', attachments: [] }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [], runPiSupportAgent,
      deliverWithCustomerCoverage: vi.fn(async () => ({ outcome: 'delivered', deliveryId: 'd1', delivery: {}, jobStatus: 'completed' })),
      sendBrowserRelay: vi.fn(), BROWSER_RELAY_URL: 'test', BROWSER_RELAY_KEY: 'test',
      recordJobOutcome: vi.fn(), markJobCancelled: vi.fn(), markJobFailed: vi.fn(),
      sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });

    await process({ job_id: 'job-empty-cp', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());
    expect(runPiSupportAgent).toHaveBeenCalledOnce();
    expect(runPiSupportAgent.mock.calls[0]![0]).not.toHaveProperty('restoredInvestigation');
    expect(JSON.stringify(log.mock.calls)).not.toContain('Restored investigation');
    expect(saveInvestigationCheckpoint).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    log.mockRestore();
  }
});

it('detects local human takeover every 1s without adding Zendesk metadata load or blocking on slow remote reads', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    let humanCancelled = false;
    const isTicketHumanCancelled = vi.fn(async () => humanCancelled);
    let resolveSlowMetadata: ((value: { ticketState: null; updatedAt: string }) => void) | undefined;
    const readTicketMetadata = vi.fn(
      (_ticketId: number, _service: unknown, signal?: AbortSignal) => new Promise<{ ticketState: null; updatedAt: string }>(resolve => {
        resolveSlowMetadata = resolve;
        signal?.addEventListener('abort', () => resolve({ ticketState: null, updatedAt: 't1' }), { once: true });
      }),
    );
    const resolveEligibility = vi.fn(async () => 'eligible');
    const recordJobOutcome = vi.fn();
    const markJobCancelled = vi.fn();
    const abortController = new AbortController();
    const runPiSupportAgent = vi.fn(async (opts: any) => {
      await new Promise<void>(resolve => opts.abortSignal.addEventListener('abort', () => resolve(), { once: true }));
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    const process = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled, readTicketMetadata, resolveEligibility,
      getTicketDetails: vi.fn(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'Please check my logs',
        email: 'alice@example.test', ticketUpdatedAt: 't1',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }], visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [], runPiSupportAgent,
      recordJobOutcome, markJobCancelled, markJobFailed: vi.fn(), sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });

    const running = process({ job_id: 'job-fast-takeover', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, abortController);

    // 4 ticks (4s): fast DB check runs 4 times (plus 1 pre-run check), Zendesk metadata not called yet.
    await vi.advanceTimersByTimeAsync(4000);
    expect(isTicketHumanCancelled).toHaveBeenCalledTimes(5);
    expect(readTicketMetadata).not.toHaveBeenCalled();
    expect(abortController.signal.aborted).toBe(false);

    // 5th tick (5s): remote Zendesk metadata check starts once and hangs in-flight.
    await vi.advanceTimersByTimeAsync(1000);
    expect(isTicketHumanCancelled).toHaveBeenCalledTimes(6);
    expect(readTicketMetadata).toHaveBeenCalledTimes(1);
    expect(abortController.signal.aborted).toBe(false);

    // Customer sends `human` while remote Zendesk call is still pending; next 1s tick aborts immediately.
    humanCancelled = true;
    await vi.advanceTimersByTimeAsync(1000);
    await running;

    expect(abortController.signal.aborted).toBe(true);
    expect(readTicketMetadata).toHaveBeenCalledTimes(1);
    expect(markJobCancelled).toHaveBeenCalledWith(expect.objectContaining({ job_id: 'job-fast-takeover' }), 'human_takeover');
    expect(recordJobOutcome).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled', errorReason: 'human_takeover' }));
    expect(vi.getTimerCount()).toBe(0);
    expect(resolveSlowMetadata).toBeDefined();
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
});

it('prewarms relay in parallel with public investigation without blocking agent start or releasing after confirmed send', async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    let prewarmSignal: AbortSignal | undefined;
    let resolvePrewarm!: (val: { ok: boolean; ticket_id: number; status: string }) => void;
    const prepareBrowserRelay = vi.fn((_url: string, _key: string, _ticketId: number, opts?: { signal?: AbortSignal }) => {
      prewarmSignal = opts?.signal;
      return new Promise<{ ok: boolean; ticket_id: number; status: string }>(resolve => {
        resolvePrewarm = resolve;
      });
    });
    const releaseBrowserRelayPrepare = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: true }));
    const runPiSupportAgent = vi.fn(async () => {
      // Prewarm is already in-flight before agent reasoning runs, without blocking agent start.
      expect(prepareBrowserRelay).toHaveBeenCalledExactlyOnceWith(
        'https://relay.test', 'relay-key', 5868, expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      resolvePrewarm({ ok: true, ticket_id: 5868, status: 'prepared' });
      return { reply: 'done', trace: { toolCalls: [], rounds: [], totalDurationMs: 5 } };
    });
    const process = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => false,
      getTicketDetails: vi.fn(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'help',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        unrepliedMessages: [{ cursors: ['messaging:m1'], text: 'help', attachments: [] }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [], runPiSupportAgent,
      sendBrowserRelay: vi.fn(async () => ({ ok: true, status: 'sent', ticket_id: 5868 })),
      deliverWithCustomerCoverage: vi.fn(async (_p, _o, deliver) => ({
        outcome: 'delivered', deliveryId: 'd1', delivery: await deliver('d1', 'done'), jobStatus: 'completed',
      })),
      BROWSER_RELAY_URL: 'https://relay.test', BROWSER_RELAY_KEY: 'relay-key',
      prepareBrowserRelay, releaseBrowserRelayPrepare,
      recordJobOutcome: vi.fn(), markJobCancelled: vi.fn(), markJobFailed: vi.fn(),
      sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });

    await process({ job_id: 'job-prewarm-ok', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());
    expect(prepareBrowserRelay).toHaveBeenCalledOnce();
    expect(releaseBrowserRelayPrepare).not.toHaveBeenCalled();
    expect(prewarmSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    log.mockRestore();
  }
});

it('skips relay prewarm for operator mentions, disabled prewarm flag, or model cooldown', async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const prepareBrowserRelay = vi.fn(async () => ({ ok: true, ticket_id: 5868, status: 'prepared' }));
    const releaseBrowserRelayPrepare = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: false }));

    const mentionProcess = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2,
      pool: { query: vi.fn(async () => ({ rows: [{ payload: { body: '@agent check' } }] })) },
      isTicketHumanCancelled: async () => false,
      getTicketDetails: async () => ({ isAlreadyAnswered: false, hasRequestedHuman: false, message: 'hi' }),
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [],
      runPiSupportAgent: async () => ({ reply: '', customerReply: 'draft', operatorAnswer: 'note', trace: { toolCalls: [] } }),
      deliverInternalDraft: async () => ({ channel: 'zendesk-internal-note', status: 'sent' }),
      BROWSER_RELAY_URL: 'https://relay.test', BROWSER_RELAY_KEY: 'relay-key',
      prepareBrowserRelay, releaseBrowserRelayPrepare,
      recordJobOutcome: vi.fn(), markJobSucceeded: vi.fn(), markJobFailed: vi.fn(),
      ZENDESK_BASE_URL: 'https://zd.test', ZENDESK_EMAIL: 'a@b.test', ZENDESK_API_TOKEN: 't',
    });
    await mentionProcess({ job_id: 'job-mention', ticket_id: 5868, event_id: 'mention:1', is_operator_mention: true }, new AbortController());

    const disabledProcess = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => false,
      getTicketDetails: async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'hi',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        unrepliedMessages: [{ cursors: ['messaging:m1'], text: 'hi', attachments: [] }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      }),
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [],
      runPiSupportAgent: async () => ({ reply: 'ok', trace: { toolCalls: [] } }),
      deliverWithCustomerCoverage: async () => ({ outcome: 'delivered', deliveryId: 'd1', delivery: {}, jobStatus: 'completed' }),
      BROWSER_RELAY_URL: 'https://relay.test', BROWSER_RELAY_KEY: 'relay-key',
      BROWSER_RELAY_PREWARM_ENABLED: false,
      prepareBrowserRelay, releaseBrowserRelayPrepare,
      recordJobOutcome: vi.fn(), markJobFailed: vi.fn(),
    });
    await disabledProcess({ job_id: 'job-disabled', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());

    const cooldownProcess = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => false,
      getTicketDetails: async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'hi',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      }),
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      prepareModelEndpoint: async () => ({ outcome: 'postponed', observedWindowId: 'w' }),
      openConnectorService: {}, allTools: [],
      BROWSER_RELAY_URL: 'https://relay.test', BROWSER_RELAY_KEY: 'relay-key',
      prepareBrowserRelay, releaseBrowserRelayPrepare,
      recordJobOutcome: vi.fn(), markJobFailed: vi.fn(),
    });
    await cooldownProcess({ job_id: 'job-cooldown', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());

    expect(prepareBrowserRelay).not.toHaveBeenCalled();
    expect(releaseBrowserRelayPrepare).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    log.mockRestore();
  }
});

it('releases prewarmed tab exactly once on human takeover and aborts in-flight prepare', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    let humanCancelled = false;
    let prewarmSignal: AbortSignal | undefined;
    const prepareBrowserRelay = vi.fn((_url: string, _key: string, _ticketId: number, opts?: { signal?: AbortSignal }) => {
      prewarmSignal = opts?.signal;
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    const releaseBrowserRelayPrepare = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: true }));
    const abortController = new AbortController();
    const runPiSupportAgent = vi.fn(async (opts: any) => {
      await new Promise<void>(resolve => opts.abortSignal.addEventListener('abort', () => resolve(), { once: true }));
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    const process = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => humanCancelled,
      getTicketDetails: vi.fn(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'check logs',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }], visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [], runPiSupportAgent,
      BROWSER_RELAY_URL: 'https://relay.test', BROWSER_RELAY_KEY: 'relay-key',
      prepareBrowserRelay, releaseBrowserRelayPrepare,
      recordJobOutcome: vi.fn(), markJobCancelled: vi.fn(), markJobFailed: vi.fn(),
      sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });

    const running = process({ job_id: 'job-takeover-release', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, abortController);
    await vi.advanceTimersByTimeAsync(1000);
    expect(prepareBrowserRelay).toHaveBeenCalledOnce();
    expect(releaseBrowserRelayPrepare).not.toHaveBeenCalled();

    humanCancelled = true;
    await vi.advanceTimersByTimeAsync(1000);
    await running;

    expect(prewarmSignal?.aborted).toBe(true);
    expect(releaseBrowserRelayPrepare).toHaveBeenCalledExactlyOnceWith('https://relay.test', 'relay-key', 5868);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
});

it('releases prewarm on agent error, skips release when relay reported unsupported, and protects a successor job', async () => {
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const baseDetails = async () => ({
      isAlreadyAnswered: false, hasRequestedHuman: false, message: 'help',
      readCustomerMessages: [{ cursors: ['messaging:m1'] }],
      unrepliedMessages: [{ cursors: ['messaging:m1'], text: 'help', attachments: [] }],
      visibleCustomerCursors: new Set(['messaging:m1']),
    });

    // 1) Prewarm fails with network error: job still delivers cleanly (best-effort).
    const releaseOnOk = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: false }));
    const deliverOnOk = vi.fn(async () => ({ outcome: 'delivered', deliveryId: 'd1', delivery: {}, jobStatus: 'completed' }));
    const markJobFailedOnOk = vi.fn();
    const okProcess = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => false, getTicketDetails: baseDetails,
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [],
      runPiSupportAgent: async () => ({ reply: 'ok', trace: { toolCalls: [] } }),
      deliverWithCustomerCoverage: deliverOnOk,
      BROWSER_RELAY_URL: 'https://relay.test', BROWSER_RELAY_KEY: 'relay-key',
      prepareBrowserRelay: vi.fn(async () => { throw new Error('relay unreachable'); }),
      releaseBrowserRelayPrepare: releaseOnOk,
      recordJobOutcome: vi.fn(), markJobCancelled: vi.fn(), markJobFailed: markJobFailedOnOk,
      sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });
    await okProcess({ job_id: 'job-prewarm-neterr', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());
    expect(deliverOnOk).toHaveBeenCalledOnce();
    expect(markJobFailedOnOk).not.toHaveBeenCalled();
    expect(releaseOnOk).not.toHaveBeenCalled();

    // 2) Agent fails after successful prewarm -> releases tab in finally.
    const releaseOnFail = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: true }));
    const failProcess = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => false, getTicketDetails: baseDetails,
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [],
      runPiSupportAgent: async () => { throw new Error('model crashed'); },
      BROWSER_RELAY_URL: 'https://relay.test', BROWSER_RELAY_KEY: 'relay-key',
      prepareBrowserRelay: vi.fn(async () => ({ ok: true, ticket_id: 5868, status: 'prepared' })),
      releaseBrowserRelayPrepare: releaseOnFail,
      recordJobOutcome: vi.fn(), markJobFailed: vi.fn(), sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });
    await failProcess({ job_id: 'job-agent-fail', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());
    expect(releaseOnFail).toHaveBeenCalledExactlyOnceWith('https://relay.test', 'relay-key', 5868);

    // 3) Older relay returned unsupported -> no unnecessary DELETE on failure.
    const releaseOnUnsupported = vi.fn(async () => ({ ok: false, ticket_id: 5868, released: false }));
    const unsupportedProcess = workerJob({
      activeJobs: new Map(), MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => false, getTicketDetails: baseDetails,
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [],
      runPiSupportAgent: async () => {
        await Promise.resolve();
        throw new Error('model crashed');
      },
      BROWSER_RELAY_URL: 'https://relay.test', BROWSER_RELAY_KEY: 'relay-key',
      prepareBrowserRelay: vi.fn(async () => ({ ok: false, ticket_id: 5868, status: 'unsupported' })),
      releaseBrowserRelayPrepare: releaseOnUnsupported,
      recordJobOutcome: vi.fn(), markJobFailed: vi.fn(), sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });
    await unsupportedProcess({ job_id: 'job-unsupported', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());
    expect(releaseOnUnsupported).not.toHaveBeenCalled();

    // 4) Successor job for the same ticket already active -> finishing job does NOT release successor's tab.
    const activeJobs = new Map([['w2', { jobId: 'job-successor', ticketId: 5868 }]]);
    const releaseWithSuccessor = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: true }));
    const supersededProcess = workerJob({
      activeJobs, MAX_CONCURRENT_JOBS: 2, pool: { query: vi.fn(async () => ({ rows: [] })) },
      isTicketHumanCancelled: async () => false, getTicketDetails: baseDetails,
      getActiveModelConfig: async () => ({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' }),
      openConnectorService: {}, allTools: [],
      runPiSupportAgent: async () => { throw new Error('old run failed'); },
      BROWSER_RELAY_URL: 'https://relay.test', BROWSER_RELAY_KEY: 'relay-key',
      prepareBrowserRelay: vi.fn(async () => ({ ok: true, ticket_id: 5868, status: 'prepared' })),
      releaseBrowserRelayPrepare: releaseWithSuccessor,
      recordJobOutcome: vi.fn(), markJobFailed: vi.fn(), sendFeishuAlert: vi.fn(), FEISHU_WEBHOOK_URL: 'test',
    });
    await supersededProcess({ job_id: 'job-old', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }, new AbortController());
    expect(releaseWithSuccessor).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    logSpy.mockRestore();
  }
});
