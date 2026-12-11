import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentRunOptions, AgentTracePayload } from './agent.js';
import { HumanAlertTracker } from './alerts.js';
import { readWorkerConfig } from './config.js';
import * as cooldown from './endpoint-cooldown.js';
import { recordWorkerHandoff } from './human-handoff.js';
import * as internalDraft from './internal-draft-delivery.js';
import * as queue from './job-queue.js';
import { runCustomerJob } from './jobs/customer-job.js';
import { runMentionJob } from './jobs/mention-job.js';
import { finish, recordPublicDeliveryTrace, type TerminalStatus } from './jobs/finish.js';
import type { ClaimedJob, JobDeps, TicketRead } from './jobs/types.js';
import { parseModelConfig } from './model-config.js';
import * as ticketContext from './ticket-context.js';

vi.mock('./job-queue.js', async () => {
  const actual = await vi.importActual<typeof import('./job-queue.js')>('./job-queue.js');
  return {
    ...actual,
    completePreviouslySentPublicJob: vi.fn(),
    deferUnconfirmedConversation: vi.fn(),
    deliverWithCustomerCoverage: vi.fn(),
    isHumanCancelled: vi.fn(),
    loadCustomerCoverage: vi.fn(actual.loadCustomerCoverage),
    loadInvestigationCheckpoint: vi.fn(),
    recordStaffCoverage: vi.fn(),
    ensureSuccessor: vi.fn(),
    pendingSuccessor: vi.fn(),
    saveInvestigationCheckpoint: vi.fn(),
  };
});
vi.mock('./endpoint-cooldown.js', async () => {
  const actual = await vi.importActual<typeof import('./endpoint-cooldown.js')>('./endpoint-cooldown.js');
  return {
    ...actual,
    modelEndpointKey: vi.fn(),
    postponeJobForModelQuota: vi.fn(),
    prepareModelEndpoint: vi.fn(),
  };
});
vi.mock('./human-handoff.js', async () => {
  const actual = await vi.importActual<typeof import('./human-handoff.js')>('./human-handoff.js');
  return {
    ...actual,
    recordWorkerHandoff: vi.fn(),
  };
});
vi.mock('./internal-draft-delivery.js', async () => {
  const actual = await vi.importActual<typeof import('./internal-draft-delivery.js')>('./internal-draft-delivery.js');
  return {
    ...actual,
    deliverInternalDraft: vi.fn(),
  };
});
vi.mock('./openconnector.js', async () => {
  const actual = await vi.importActual<typeof import('./openconnector.js')>('./openconnector.js');
  return {
    ...actual,
    describeReadToolDirectory: vi.fn(),
  };
});
vi.mock('./jobs/finish.js', () => ({ finish: vi.fn(), recordPublicDeliveryTrace: vi.fn() }));
vi.mock('./ticket-context.js', async () => {
  const actual = await vi.importActual<typeof import('./ticket-context.js')>('./ticket-context.js');
  return {
    ...actual,
    readTicketMetadata: vi.fn(),
  };
});
vi.mock('./model-config.js', async () => {
  const actual = await vi.importActual<typeof import('./model-config.js')>('./model-config.js');
  return {
    ...actual,
    parseModelConfig: vi.fn(),
  };
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(queue.isHumanCancelled).mockResolvedValue(false);
  vi.mocked(queue.completePreviouslySentPublicJob).mockResolvedValue(false);
  vi.mocked(queue.deferUnconfirmedConversation).mockResolvedValue(false);
  vi.mocked(queue.ensureSuccessor).mockResolvedValue(null);
  vi.mocked(queue.pendingSuccessor).mockResolvedValue(null);
  vi.mocked(queue.loadInvestigationCheckpoint).mockResolvedValue(null);
  vi.mocked(queue.saveInvestigationCheckpoint).mockResolvedValue(true);
  vi.mocked(cooldown.modelEndpointKey).mockReturnValue('test-endpoint');
  vi.mocked(cooldown.prepareModelEndpoint).mockResolvedValue({ outcome: 'ready', observedWindowId: null });
  vi.mocked(parseModelConfig).mockReturnValue({ model: 'test', baseUrl: 'https://model.test/v1', apiKey: 'k' });
});
afterEach(() => vi.useRealTimers());

function claimedJob(fields: Partial<ClaimedJob> & Pick<ClaimedJob, 'job_id' | 'ticket_id'>): ClaimedJob {
  return {
    generation: 1, attempts: 1, lease_owner: 'worker-test', event_id: 'event',
    expected_event_id: null, is_operator_mention: false, ...fields,
  };
}

function testPool(pool: { query: unknown; connect?: unknown }): JobDeps['pool'] {
  return pool as JobDeps['pool'];
}

function relayConfig(url = '', apiKey = '', prewarmEnabled = true) {
  const config = readWorkerConfig({
    DATABASE_URL: 'postgresql://example.test/casework',
    CASEWORK_OPENCONNECTOR_MCP_URL: 'https://connector.example/mcp',
    CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME: 'test-token',
    CASEWORK_BROWSER_RELAY_URL: 'https://relay.example',
    CASEWORK_BROWSER_RELAY_API_KEY: 'test-key',
    ZENDESK_BASE_URL: 'https://example.zendesk.com',
    ZENDESK_EMAIL: 'agent@example.test',
    ZENDESK_API_TOKEN: 'test-token',
  });
  return { ...config, browserRelay: { url, apiKey, prewarmEnabled } };
}

function testRelay(overrides: Partial<JobDeps['relay']> = {}): JobDeps['relay'] {
  return {
    send: vi.fn(),
    prepare: vi.fn<JobDeps['relay']['prepare']>(async (_url, _key, ticketId) => ({ ok: true, ticket_id: ticketId, status: 'prepared' })),
    release: vi.fn<JobDeps['relay']['release']>(async (_url, _key, ticketId) => ({ ok: true, ticket_id: ticketId, released: true })),
    ...overrides,
  };
}

function ticketReader(read: () => Promise<Partial<TicketRead>>): JobDeps['readTicket'] {
  return async () => ({
    message: '', conversationContext: '', attachments: [], customerEventsCount: 1,
    isAlreadyAnswered: false, hasRequestedHuman: false, latestRequestedHuman: false, hasSupportReply: false,
    unrepliedCount: 1, contactFormOnly: false, readCustomerMessages: [], unrepliedMessages: [],
    ticketState: null, visibleCustomerCursors: new Set<string>(), staffAnsweredCursors: [],
    observedResume: null, eligibility: 'eligible', ...await read(),
  });
}

function testDeps(overrides: Partial<JobDeps>): JobDeps {
  return {
    pool: testPool({ query: vi.fn(async () => ({ rows: [] })) }), config: relayConfig(),
    openConnector: { name: 'test', endpoint: 'https://connector.test', apiKey: 'test' }, tools: [],
    activeJobs: new Map(), humanAlertTracker: new HumanAlertTracker(),
    now: () => new Date('2026-12-02T07:25:00.000Z'),
    readTicket: vi.fn(), readEligibility: async () => 'eligible', runAgent: vi.fn(),
    sendAlert: vi.fn(), relay: testRelay(), ...overrides,
  };
}

function agentTrace(finalReply = '', totalDurationMs = 1): AgentTracePayload {
  const timestamp = '2026-12-02T07:25:00.000Z';
  return { finalReply, totalDurationMs, toolCalls: [], rounds: [], steps: [], thinking: [], startedAt: timestamp, finishedAt: timestamp };
}

function endsWithStatus(status: TerminalStatus) {
  return vi.mocked(finish).mock.calls.filter(call => call[2].status === status);
}

it('webhook UUID jobs load instructions by event ID and bypass customer-only guards without logging the note', async () => {
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const query = vi.fn(async () => ({ rows: [{ payload: { body: '@agent private-test-note' } }] }));
  const runAgent = vi.fn(async () => { throw new Error('test-stop'); });
  vi.mocked(queue.isHumanCancelled).mockImplementation(async () => true);
  const deps = testDeps({
    pool: testPool({ query }),
    readTicket: ticketReader(async () => ({ isAlreadyAnswered: true, hasRequestedHuman: true, message: 'customer' })),
    runAgent,
  });
  try {
    await runMentionJob(claimedJob({ job_id: 'test', ticket_id: 99999, event_id: 'uuid-webhook', expected_event_id: 'mention:1234', is_operator_mention: true }), new AbortController(), deps);
    expect(query).toHaveBeenCalledWith('SELECT payload FROM events WHERE event_id = $1 LIMIT 1', ['uuid-webhook']);
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ customerMessage: expect.stringContaining('@agent private-test-note') }));
    expect(endsWithStatus('cancelled')).toHaveLength(0);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-test-note');
    expect(vi.getTimerCount()).toBe(0);
  } finally { log.mockRestore(); }
});
it('records a context-read failure, marks the job failed, and clears its lease heartbeat', async () => {
  vi.useFakeTimers();
  const sendAlert = vi.fn();
  const deps = testDeps({
    pool: testPool({ query: vi.fn(async () => ({ rows: [{ payload: { body: 'Investigate' } }] })) }),
    readTicket: ticketReader(vi.fn(async () => { throw new Error('context unavailable'); })),
    sendAlert,
  });
  await runMentionJob(claimedJob({ job_id: 'test-job', ticket_id: 3726, event_id: 'mention:test', is_operator_mention: true }), new AbortController(), deps);
  expect(finish).toHaveBeenCalledWith(deps.pool, expect.objectContaining({ job_id: 'test-job' }), expect.objectContaining({ status: 'failed', reason: 'context unavailable' }));
  expect(sendAlert).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it('holds the failure alert while a queued job will answer the same customer messages', async () => {
  // Ticket #6006: the first run failed while a successor was already queued and then replied.
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(queue.pendingSuccessor).mockResolvedValue('successor-job');
  const deps = testDeps({
    readTicket: ticketReader(async () => ({ message: 'Help', readCustomerMessages: [{ cursors: ['messaging:m1'] }] })),
    runAgent: vi.fn(async () => { throw new Error('Customer delivery blocked: verified claims require matching evidence IDs'); }),
  });
  const job = claimedJob({ job_id: 'first-run', ticket_id: 6006 });
  try {
    await runCustomerJob(job, new AbortController(), deps);
  } finally { error.mockRestore(); }
  expect(finish).toHaveBeenCalledWith(deps.pool, job, expect.objectContaining({ status: 'failed' }));
  expect(queue.pendingSuccessor).toHaveBeenCalledWith(deps.pool, job);
  expect(deps.sendAlert).not.toHaveBeenCalled();
});
it('alerts a failed operator mention even when a customer job is queued', async () => {
  vi.mocked(queue.pendingSuccessor).mockResolvedValue('customer-job');
  const sendAlert = vi.fn();
  const deps = testDeps({
    pool: testPool({ query: vi.fn(async () => ({ rows: [{ payload: { body: 'Investigate' } }] })) }),
    readTicket: ticketReader(vi.fn(async () => { throw new Error('context unavailable'); })),
    sendAlert,
  });
  await runMentionJob(claimedJob({ job_id: 'mention-job', ticket_id: 3726, event_id: 'mention:test', is_operator_mention: true }), new AbortController(), deps);
  expect(sendAlert).toHaveBeenCalledOnce();
});
it('runs the customer flow for a mention-looking event id when is_operator_mention is false', async () => {
  const query = vi.fn(async () => ({ rows: [] }));
  const deps = testDeps({ pool: testPool({ query }), readTicket: ticketReader(async () => ({})) });
  vi.mocked(queue.isHumanCancelled).mockResolvedValue(true);
  const job = claimedJob({ job_id: 'customer', ticket_id: 1, event_id: 'mention:1', expected_event_id: 'mention:1', is_operator_mention: false });
  await runCustomerJob(job, new AbortController(), deps);
  expect(query).not.toHaveBeenCalledWith(expect.stringContaining('FROM events'), expect.anything());
  expect(finish).toHaveBeenCalledWith(deps.pool, job, expect.objectContaining({ status: 'cancelled', reason: expect.any(String) }));
  expect(deps.runAgent).not.toHaveBeenCalled();
});

it('does not read ticket eligibility for an operator mention', async () => {
  const deps = testDeps({
    pool: testPool({ query: vi.fn(async () => ({ rows: [{ payload: { body: 'Investigate' } }] })) }),
    readTicket: vi.fn(ticketReader(async () => ({ staffAnsweredCursors: ['zendesk:1'] }))),
    readEligibility: vi.fn(),
  });
  vi.mocked(cooldown.prepareModelEndpoint).mockResolvedValue({ outcome: 'lease_lost', retryAt: null, shouldAlert: false });
  const controller = new AbortController();
  await runMentionJob(claimedJob({ job_id: 'mention', ticket_id: 1, is_operator_mention: true }), controller, deps);
  expect(deps.readTicket).toHaveBeenCalledWith(1, { signal: controller.signal, eligibility: false });
  expect(deps.readEligibility).not.toHaveBeenCalled();
  expect(queue.recordStaffCoverage).not.toHaveBeenCalled();
});

it('clears the heartbeat when a duplicate-reply guard cancels before analysis', async () => {
  vi.useFakeTimers();
  const deps = testDeps({
    readTicket: ticketReader(async () => ({ isAlreadyAnswered: true })),
  });
  await runCustomerJob(claimedJob({ job_id: 'test-job', ticket_id: 3726 }), new AbortController(), deps);
  expect(endsWithStatus('cancelled')).toHaveLength(1);
  expect(endsWithStatus('failed')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ['human_takeover', 'human_takeover'],
  ['human_request', 'human_request'],
  ['customer_conversation_snapshot_unconfirmed', 'customer_conversation_snapshot_unconfirmed'],
  ['customer_message_already_answered', 'customer_message_already_answered'],
])('writes a run record when a customer job ends before analysis (%s)', async (scenario, reason) => {
  vi.mocked(queue.isHumanCancelled).mockResolvedValue(scenario === 'human_takeover');
  vi.mocked(recordWorkerHandoff).mockResolvedValue('recorded');
  const job = claimedJob({ job_id: 'early', ticket_id: 42,
    expected_event_id: scenario === 'customer_conversation_snapshot_unconfirmed' ? 'zendesk:unseen' : null,
  });
  const deps = testDeps({ readTicket: ticketReader(async () => ({
    hasRequestedHuman: scenario === 'human_request', isAlreadyAnswered: scenario === 'customer_message_already_answered',
  })) });
  await runCustomerJob(job, new AbortController(), deps);
  expect(deps.runAgent).not.toHaveBeenCalled();
  // Ending before analysis never queues a follow-up; admission queues jobs for new messages.
  expect(queue.ensureSuccessor).not.toHaveBeenCalled();
  expect(finish).toHaveBeenCalledExactlyOnceWith(deps.pool, job, expect.objectContaining({ status: 'cancelled', reason }));
});

it('records human_takeover for a ticket already handed to a person', async () => {
  vi.mocked(queue.isHumanCancelled).mockResolvedValue(true);
  const deps = testDeps({ readTicket: ticketReader(async () => ({})) });
  const job = claimedJob({ job_id: 'customer', ticket_id: 42 });
  await runCustomerJob(job, new AbortController(), deps);
  expect(queue.completePreviouslySentPublicJob).not.toHaveBeenCalled();
  expect(queue.isHumanCancelled).toHaveBeenCalledExactlyOnceWith(deps.pool, job.ticket_id);
  expect(queue.isHumanCancelled).toHaveBeenCalledBefore(finish);
  expect(finish).toHaveBeenCalledExactlyOnceWith(deps.pool, job, expect.objectContaining({ status: 'cancelled', reason: 'human_takeover' }));
  expect(deps.pool.query).not.toHaveBeenCalled();
  expect(queue.loadCustomerCoverage).not.toHaveBeenCalled();
});

it('still completes the job when the delivery reports it was already sent', async () => {
  vi.mocked(queue.deliverWithCustomerCoverage).mockResolvedValue({ outcome: 'already_sent', deliveryId: 'd' });
  const deps = testDeps({
    readTicket: ticketReader(async () => ({ message: 'Hello' })),
    runAgent: async opts => ({ reply: 'Hello!', customerReply: 'Hello!', trace: agentTrace(), finalCheck: await opts.finalCheck!([]) }),
  });
  const job = claimedJob({ job_id: 'customer', ticket_id: 42 });
  await runCustomerJob(job, new AbortController(), deps);
  expect(queue.deliverWithCustomerCoverage).toHaveBeenCalledOnce();
  expect(queue.completePreviouslySentPublicJob).toHaveBeenCalledExactlyOnceWith(deps.pool, job, job.lease_owner, job.attempts);
  expect(queue.deliverWithCustomerCoverage).toHaveBeenCalledBefore(queue.completePreviouslySentPublicJob);
});

it('delivers with the plan returned by the final check without checking again', async () => {
  const cursors = ['zendesk:42'];
  const occurredAt = '2026-12-02T07:24:00Z';
  const deps = testDeps({
    pool: testPool({ query: vi.fn(async () => ({ rows: [{ latest_customer_seq: '9' }] })) }),
    readTicket: vi.fn(ticketReader(async () => ({
      readCustomerMessages: [{ cursors, occurredAt }],
      unrepliedMessages: [{ cursors, occurredAt, text: 'Hello', requestsHuman: false, attachments: [] }],
    }))),
    runAgent: async opts => ({ reply: 'Hello!', customerReply: 'Hello!', trace: agentTrace(), finalCheck: await opts.finalCheck!([]) }),
  });
  vi.mocked(queue.deliverWithCustomerCoverage).mockResolvedValue({
    outcome: 'delivered', deliveryId: 'id', delivery: {}, jobStatus: 'completed',
  });
  await runCustomerJob(claimedJob({ job_id: 'customer', ticket_id: 42 }), new AbortController(), deps);
  expect(deps.readTicket).toHaveBeenCalledTimes(2);
  expect(queue.deliverWithCustomerCoverage).toHaveBeenCalledExactlyOnceWith(deps.pool,
    expect.objectContaining({ messages: [{ cursors, occurredAt }], startingSeq: 9n }), expect.any(Function));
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
  const deliverWithCustomerCoverage = vi.mocked(queue.deliverWithCustomerCoverage);
  deliverWithCustomerCoverage.mockImplementation(async (_pool, opts, deliver) => {
    await deliver('id', opts.reply);
    return { outcome: 'delivered', deliveryId: 'id', delivery: { source: 'browser-relay' }, jobStatus: 'completed' };
  });
  const deps = testDeps({
    pool: testPool({ query }),
    readTicket: ticketReader(getTicketDetails),
    runAgent: async opts => ({
      finalCheck: await opts.finalCheck!([]),
      reply: 'safe reply', customerReply: 'safe reply', trace: agentTrace(),
    }),
    config: relayConfig('test', 'test'),
    relay: testRelay({ send: sendBrowserRelay }),
  });
  try {
    await runCustomerJob(claimedJob({
      job_id: 'test-job', ticket_id: 3726, generation: 1,
      event_id: 'webhook-uuid', expected_event_id: 'customer:1234',
    }), new AbortController(), deps);
    expect(getTicketDetails).toHaveBeenCalledTimes(2);
    expect(sendBrowserRelay).toHaveBeenCalledExactlyOnceWith('test', 'test', 3726, 'safe reply', expect.objectContaining({ deliveryId: 'id' }));
    expect(deliverWithCustomerCoverage).toHaveBeenCalledOnce();
    expect(endsWithStatus('failed')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    log.mockRestore();
  }
});

it('labels the operator instruction without naming a specific person', async () => {
  const deps = testDeps({
    pool: testPool({ query: vi.fn(async () => ({ rows: [{ payload: { body: 'Check the credits' } }] })) }),
    readTicket: ticketReader(async () => ({ message: 'Where are my credits?' })),
  });
  await runMentionJob(claimedJob({ is_operator_mention: true }), new AbortController(), deps);
  expect(deps.runAgent).toHaveBeenCalledWith(expect.objectContaining({
    customerMessage: `Instruction from a support colleague's internal note:\n"Check the credits"\n\nLatest customer message:\n"Where are my credits?"`,
  }));
});

it('writes the English customer draft as an internal note for a mention, never as a public reply', async () => {
  vi.useFakeTimers();
  const query = vi.fn(async (sql: string) => sql.startsWith('SELECT payload')
    ? { rows: [{ payload: { body: '@agent 看下这个工单用户的教育积分情况' } }] }
    : { rows: [], rowCount: 0 });
  const sendBrowserRelay = vi.fn();
  const deliverInternalDraft = vi.mocked(internalDraft.deliverInternalDraft);
  deliverInternalDraft.mockResolvedValue({ channel: 'zendesk-internal-note', status: 'sent' });
  const runAgent = vi.fn(async () => ({
    reply: '', customerReply: 'We are reviewing the current credits policy.', internalNote: 'private analysis',
    operatorAnswer: '该工作区在教育优惠期内，积分是一次性 200，不按月刷新。',
    trace: agentTrace(),
  }));
  const deps = testDeps({
    pool: testPool({ query }),
    readTicket: ticketReader(async () => ({ isAlreadyAnswered: true, hasRequestedHuman: false, message: 'customer' })),
    runAgent,
    relay: testRelay({ send: sendBrowserRelay }),
  });
  await runMentionJob(claimedJob({ job_id: 'test-job', ticket_id: 3726, generation: 1, event_id: 'mention:test', is_operator_mention: true }), new AbortController(), deps);
  expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ publicReplyAllowed: false }));
  expect(sendBrowserRelay).not.toHaveBeenCalled();
  expect(deliverInternalDraft).toHaveBeenCalledWith(expect.objectContaining({
    jobId: 'test-job', ticketId: 3726,
    customerReply: 'We are reviewing the current credits policy.',
    operatorAnswer: '该工作区在教育优惠期内，积分是一次性 200，不按月刷新。',
  }));
  expect(deliverInternalDraft.mock.calls[0]?.[0]).not.toHaveProperty('internalNote');
  expect(finish).toHaveBeenCalledWith(deps.pool, expect.anything(), expect.objectContaining({
    status: 'completed', delivery: { channel: 'zendesk-internal-note', status: 'sent' },
    internalDraft: expect.stringMatching(/^AI 调查结论（仅内部可见）\n\n该工作区在教育优惠期内.*\n---\n客户回复草稿（英文，未发送给客户）：\n\nWe are reviewing the current credits policy\.$/s),
  }));
  expect(endsWithStatus('completed')).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not treat an explicit public-reply request inside an operator mention as public authorization', async () => {
  vi.useFakeTimers();
  const sendBrowserRelay = vi.fn();
  const deliverInternalDraft = vi.mocked(internalDraft.deliverInternalDraft);
  deliverInternalDraft.mockResolvedValue({ channel: 'zendesk-internal-note', status: 'sent' });
  const runAgent = vi.fn(async () => ({
    reply: '', customerReply: 'Hello, here is the draft.',
    trace: agentTrace(),
  }));
  const deps = testDeps({
    pool: testPool({ query: vi.fn(async () => ({ rows: [{ payload: { body: '@agent 请公开回复客户' } }] })) }),
    readTicket: ticketReader(async () => ({ message: 'hello', isAlreadyAnswered: false, hasRequestedHuman: false })),
    runAgent,
    relay: testRelay({ send: sendBrowserRelay }),
  });
  await runMentionJob(claimedJob({ job_id: 'test-job', ticket_id: 3726, event_id: 'mention:1234', is_operator_mention: true }), new AbortController(), deps);
  expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ publicReplyAllowed: false }));
  expect(deliverInternalDraft).toHaveBeenCalledOnce();
  expect(sendBrowserRelay).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

const ticket5352Job = { job_id: '880b1790-test', ticket_id: 5352, generation: 1, attempts: 1, lease_owner: 'worker-test', event_id: 'webhook-uuid-1', expected_event_id: 'webhook-uuid-1' };
const firstQuestion = { cursors: ['zendesk:41230000001'], text: 'first question', attachments: [], requestsHuman: false };
const followUp = { cursors: ['zendesk:41230000002'], text: 'Conversation with n77 follow-up', attachments: [], requestsHuman: false };
const beforeReasoning = { isAlreadyAnswered: false, hasRequestedHuman: false, message: 'first question', lastEventId: '41230000001', customerEventsCount: 1,
  readCustomerMessages: [{ cursors: firstQuestion.cursors }], unrepliedMessages: [firstQuestion] };
// The new comment is visible in Zendesk before ingress has recorded its webhook.
const afterReasoning = { isAlreadyAnswered: false, hasRequestedHuman: false, message: 'Conversation with n77 follow-up', lastEventId: '41230000002', customerEventsCount: 2,
  readCustomerMessages: [{ cursors: firstQuestion.cursors }, { cursors: followUp.cursors }], unrepliedMessages: [firstQuestion, followUp] };

function interceptionHarness(overrides: Partial<JobDeps> = {}) {
  const spies = {
    sendAlert: vi.fn(), sendBrowserRelay: vi.fn(),
  };
  const getTicketDetails = vi.fn()
    .mockResolvedValueOnce(beforeReasoning)
    .mockResolvedValue(afterReasoning);
  const deps = testDeps({
    readTicket: ticketReader(getTicketDetails),
    runAgent: async opts => ({ finalCheck: await opts.finalCheck!([]), reply: 'stale reply', customerReply: 'stale reply', trace: agentTrace('stale reply') }),
    sendAlert: spies.sendAlert,
    config: relayConfig('test', 'test'),
    relay: testRelay({ send: spies.sendBrowserRelay }),
    ...overrides,
  });
  return { deps, ...spies };
}

function expectCancelledNotFailed(h: ReturnType<typeof interceptionHarness>) {
  expect(h.sendBrowserRelay).not.toHaveBeenCalled();
  expect(endsWithStatus('cancelled')).toHaveLength(1);
  expect(endsWithStatus('failed')).toHaveLength(0);
  expect(finish).toHaveBeenCalledTimes(1);
  expect(recordPublicDeliveryTrace).not.toHaveBeenCalled();
  expect(finish).toHaveBeenCalledWith(h.deps.pool, expect.anything(), expect.objectContaining({ status: 'cancelled' }));
  expect(h.sendAlert).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('失败警告') }));
  expect(vi.getTimerCount()).toBe(0);
}

it('ticket #5352: pre-delivery interception requeues against a recorded event and stays cancelled', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const h = interceptionHarness();
    await runCustomerJob(claimedJob(ticket5352Job), new AbortController(), h.deps);
    expectCancelledNotFailed(h);
    expect(h.sendAlert).not.toHaveBeenCalled();
    expect(queue.ensureSuccessor).toHaveBeenCalledWith(h.deps.pool, claimedJob(ticket5352Job), {
      reason: 'customer_conversation_changed_during_processing', observed: afterReasoning.readCustomerMessages,
      lease: { workerId: 'worker-test', attempt: 1 },
    });
  } finally { warn.mockRestore(); log.mockRestore(); }
});

it('fails the job with the standard failure alert when the successor cannot be queued', async () => {
  vi.useFakeTimers();
  const h = interceptionHarness();
  const job = claimedJob(ticket5352Job);
  vi.mocked(queue.ensureSuccessor).mockRejectedValue(new Error('connection terminated'));
  await runCustomerJob(job, new AbortController(), h.deps);
  expect(finish).toHaveBeenCalledOnce();
  expect(finish).toHaveBeenCalledWith(h.deps.pool, job, expect.objectContaining({ status: 'failed', reason: 'connection terminated' }));
  expect(h.sendAlert).toHaveBeenCalledOnce();
  expect(h.sendAlert).toHaveBeenCalledWith(expect.objectContaining({ title: '🚨 Dify 工单投递/处理失败警告', reason: 'connection terminated' }));
  expect(h.sendBrowserRelay).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ['revision limit', 'customer_conversation_changed_during_processing'],
  ['new_customer_message', 'customer_conversation_changed_before_delivery'],
  ['customer_message_already_answered', 'customer_message_already_answered'],
])('queues the successor before ending the job (%s)', async (scenario, reason) => {
  const h = interceptionHarness();
  if (scenario === 'new_customer_message') {
    h.deps.readTicket = ticketReader(async () => beforeReasoning);
    vi.mocked(queue.deliverWithCustomerCoverage).mockResolvedValue({ outcome: 'new_customer_message' });
  } else if (scenario === 'customer_message_already_answered') {
    h.deps.readTicket = ticketReader(vi.fn().mockResolvedValueOnce(beforeReasoning).mockResolvedValue({ unrepliedMessages: [] }));
  }
  const job = claimedJob(ticket5352Job);
  await runCustomerJob(job, new AbortController(), h.deps);
  expect(queue.ensureSuccessor).toHaveBeenCalledOnce();
  expect(queue.ensureSuccessor).toHaveBeenCalledWith(h.deps.pool, job, expect.objectContaining({ reason, lease: { workerId: 'worker-test', attempt: 1 } }));
  expect(finish).toHaveBeenCalledWith(h.deps.pool, job, expect.objectContaining({ status: 'cancelled', reason }));
  expect(queue.ensureSuccessor).toHaveBeenCalledBefore(finish);
});

it('ends an abort without a stop reason as processing_interrupted after queueing a successor, without rereading the ticket', async () => {
  vi.useFakeTimers();
  const abortController = new AbortController();
  const h = interceptionHarness({
    runAgent: async () => {
      abortController.abort();
      throw new DOMException('aborted', 'AbortError');
    },
  });
  const readTicket = vi.spyOn(h.deps, 'readTicket');
  const job = claimedJob(ticket5352Job);
  const reason = 'processing_interrupted';
  await runCustomerJob(job, abortController, h.deps);
  expect(readTicket).toHaveBeenCalledTimes(1);
  expectCancelledNotFailed(h);
  expect(h.sendAlert).not.toHaveBeenCalled();
  expect(queue.ensureSuccessor).toHaveBeenCalledOnce();
  expect(vi.mocked(queue.ensureSuccessor).mock.calls[0]).toStrictEqual([
    h.deps.pool, job, { reason, lease: { workerId: 'worker-test', attempt: 1 } },
  ]);
  expect(finish).toHaveBeenCalledWith(h.deps.pool, job, expect.objectContaining({ status: 'cancelled', reason }));
  expect(queue.ensureSuccessor).toHaveBeenCalledBefore(finish);
});

it.each([
  ['before the delivery permit', 'human_request'],
  ['during delivery', 'human_request'],
  ['during delivery', 'ticket_assigned_to_human'],
] as const)('honors a monitor stop %s for %s after a passed final check', async (timing, stopReason) => {
  vi.useFakeTimers();
  const job = claimedJob(ticket5352Job);
  const controller = new AbortController();
  const customerReply = 'Draft for the customer';
  const humanMessage = 'Please connect me with a person';
  const read = vi.fn(async (): Promise<Partial<TicketRead>> => beforeReasoning);
  const eligibility = vi.fn<JobDeps['readEligibility']>().mockResolvedValue('eligible');
  vi.mocked(recordWorkerHandoff).mockResolvedValue('recorded');
  async function triggerMonitorStop() {
    vi.mocked(ticketContext.readTicketMetadata).mockResolvedValue({ ticketState: null, updatedAt: 't2' });
    if (stopReason === 'human_request') {
      read.mockResolvedValue({ ...beforeReasoning, message: humanMessage, hasRequestedHuman: true, latestRequestedHuman: true });
    } else {
      eligibility.mockResolvedValue('assigned_to_human');
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.signal.aborted).toBe(true);
  }
  const deps = testDeps({
    readTicket: ticketReader(read), readEligibility: eligibility,
    runAgent: async opts => {
      const finalCheck = await opts.finalCheck!([]);
      expect(finalCheck.action).toBe('deliver');
      if (timing === 'before the delivery permit') await triggerMonitorStop();
      return { finalCheck, reply: 'Public reply', customerReply, trace: agentTrace() };
    },
  });
  vi.mocked(queue.deliverWithCustomerCoverage).mockImplementation(async () => {
    await triggerMonitorStop();
    return { outcome: 'superseded' };
  });

  await runCustomerJob(job, controller, deps);

  expect(queue.deliverWithCustomerCoverage).toHaveBeenCalledTimes(timing === 'during delivery' ? 1 : 0);
  expect(deps.relay.send).not.toHaveBeenCalled();
  expect(finish).toHaveBeenCalledExactlyOnceWith(deps.pool, job, expect.objectContaining({
    status: 'cancelled', reason: stopReason, delivery: null,
    ...(stopReason === 'ticket_assigned_to_human' ? { internalDraft: customerReply } : {}),
  }));
  expect(queue.ensureSuccessor).not.toHaveBeenCalled();
  if (stopReason === 'human_request') {
    expect(recordWorkerHandoff).toHaveBeenCalledExactlyOnceWith(deps.pool, expect.objectContaining({
      jobId: job.job_id, customerMessage: humanMessage, acknowledge: true, reason: 'human_request',
    }));
  }
});

it('handles an abort without a monitor stop even when the agent returns a revision decision', async () => {
  const controller = new AbortController();
  const h = interceptionHarness({
    runAgent: async opts => {
      const finalCheck = await opts.finalCheck!([]);
      expect(finalCheck.action).toBe('revise');
      controller.abort();
      return { finalCheck, reply: 'draft', customerReply: 'draft', trace: agentTrace() };
    },
  });
  const job = claimedJob(ticket5352Job);
  await runCustomerJob(job, controller, h.deps);
  const reason = 'processing_interrupted';
  expect(finish).toHaveBeenCalledExactlyOnceWith(h.deps.pool, job, expect.objectContaining({ status: 'cancelled', reason }));
  expect(queue.ensureSuccessor).toHaveBeenCalledExactlyOnceWith(h.deps.pool, job, {
    reason, lease: { workerId: job.lease_owner, attempt: job.attempts },
  });
  expect(queue.deliverWithCustomerCoverage).not.toHaveBeenCalled();
});

it('records human_request when the conversation asks for a person', async () => {
  vi.useFakeTimers();
  const details = { isAlreadyAnswered: false, hasRequestedHuman: true, latestRequestedHuman: true, message: 'I want to talk to a human' };
  vi.mocked(recordWorkerHandoff).mockResolvedValue('recorded');
  const deps = testDeps({
    readTicket: ticketReader(vi.fn(async () => details)),
    runAgent: vi.fn(),
  });
  await runCustomerJob(claimedJob({ job_id: 'job-h', ticket_id: 5500, event_id: 'evt-1', expected_event_id: 'evt-1' }), new AbortController(), deps);
  expect(recordWorkerHandoff).toHaveBeenCalledWith(deps.pool, expect.objectContaining({
    jobId: 'job-h', customerMessage: details.message, acknowledge: true, reason: 'human_request',
  }));
  expect(finish).toHaveBeenCalledWith(deps.pool, expect.objectContaining({ job_id: 'job-h' }), expect.objectContaining({ status: 'cancelled', reason: 'human_request' }));
  expect(vi.getTimerCount()).toBe(0);
});

it('waits when there is no identifiable unanswered customer input', async () => {
  const runAgent = vi.fn();
  const deps = testDeps({
    readTicket: ticketReader(async () => ({
      message: 'Ticket title', isAlreadyAnswered: false, unrepliedCount: 0,
      readCustomerMessages: [], visibleCustomerCursors: new Set<string>(),
    })),
    runAgent,
  });
  await runCustomerJob(claimedJob({ job_id: 'form-job', ticket_id: 5691, attempts: 1 }), new AbortController(), deps);
  expect(finish).toHaveBeenCalledExactlyOnceWith(deps.pool, expect.objectContaining({ job_id: 'form-job' }), expect.objectContaining({ status: 'awaiting_customer', delivery: null }));
  expect(vi.mocked(finish).mock.calls[0][2].reason).toBeUndefined();
  expect(runAgent).not.toHaveBeenCalled();
});

it('writes no run record when a job is only deferred for an unseen typed webhook despite a previous answer', async () => {
  const deferUnconfirmedConversation = vi.fn(async () => true);
  const runAgent = vi.fn();
  vi.mocked(queue.deferUnconfirmedConversation).mockImplementation(deferUnconfirmedConversation);
  const deps = testDeps({
    readTicket: ticketReader(async () => ({
      isAlreadyAnswered: true, visibleCustomerCursors: new Set(['messaging:previous-message']),
    })),
    runAgent,
  });
  const claimed = { job_id: 'stale-job', ticket_id: 5691, attempts: 1, lease_owner: 'worker-test', expected_event_id: 'messaging:new-message' };
  await runCustomerJob(claimedJob(claimed), new AbortController(), deps);
  expect(deferUnconfirmedConversation).toHaveBeenCalledWith(expect.anything(), claimedJob(claimed), 'worker-test', 1);
  expect(finish).not.toHaveBeenCalled();
  expect(runAgent).not.toHaveBeenCalled();
});

it('postpones a model 402 once and checks staff coverage before retrying the same ticket', async () => {
  const job = { job_id: 'quota-job', ticket_id: 5608, attempts: 1, lease_owner: 'lease-a', expected_event_id: 'messaging:m1' };
  const pool = { query: vi.fn(async () => ({ rows: [] })) };
  const postpone = vi.mocked(cooldown.postponeJobForModelQuota).mockResolvedValue({ outcome: 'requeued', shouldAlert: true, retryAt: new Date() });
  const sendAlert = vi.fn();
  const runAgent = vi.fn(async () => { throw new Error('OpenAI API error (402): credits'); });
  const recordStaffCoverage = vi.fn();
  const context = { message: 'Billing issue', readCustomerMessages: [{ cursors: ['messaging:m1'] }], visibleCustomerCursors: new Set(['messaging:m1']) };
  const getTicketDetails = vi.fn().mockResolvedValueOnce(context).mockResolvedValueOnce({
    ...context, readCustomerMessages: [], isAlreadyAnswered: true, staffAnsweredCursors: ['messaging:m1'],
  });
  vi.mocked(queue.recordStaffCoverage).mockImplementation(recordStaffCoverage);
  const deps = testDeps({
    pool: testPool(pool),
    readTicket: ticketReader(getTicketDetails),
    runAgent,
    sendAlert,
  });
  await runCustomerJob(claimedJob(job), new AbortController(), deps);
  expect(postpone).toHaveBeenCalledWith(deps.pool, 'test-endpoint', { jobId: 'quota-job', ticketId: 5608, leaseOwner: 'lease-a' }, null);
  await runCustomerJob(claimedJob({ ...job, lease_owner: 'lease-b' }), new AbortController(), deps);
  expect(runAgent).toHaveBeenCalledOnce();
  expect(sendAlert).toHaveBeenCalledOnce();
  expect(recordStaffCoverage).toHaveBeenCalledWith(pool, 5608, ['messaging:m1']);
  expect(endsWithStatus('cancelled')).toHaveLength(1);
  expect(endsWithStatus('failed')).toHaveLength(0);
});

it('preserves full trace, toolCalls, steps and active_question across onRoundTelemetry and mid-run abort', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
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
    const runAgent = vi.fn(async (opts: any) => {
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
    vi.mocked(queue.isHumanCancelled).mockImplementation(vi.fn(async () => humanCancelled));
    vi.mocked(parseModelConfig).mockReturnValue({ model: 'gpt-6.2-sol', baseUrl: 'https://model.test/v1', apiKey: 'k' });
    const deps = testDeps({
      readTicket: ticketReader(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'My workflow stopped working',
        email: 'alice@example.test', lastEventId: 'evt-1',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }], visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      runAgent,
    });

    const running = runCustomerJob(claimedJob({ job_id: 'job-5868', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), deps);
    await vi.advanceTimersByTimeAsync(5_000);
    await running;

    expect(finish).toHaveBeenCalledWith(deps.pool, expect.objectContaining({ job_id: 'job-5868' }), expect.objectContaining({ status: 'cancelled', reason: 'human_takeover' }));
    expect(finish).toHaveBeenCalledOnce();
    const recorded = vi.mocked(finish).mock.calls[0]![2];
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
    const round1 = {
      round: 1, model: 'gpt-6.2-sol', inputTokens: 80, outputTokens: 15,
      cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      durationMs: 100, stopReason: 'toolUse', toolCallCount: 0, toolCalls: [],
    };
    vi.mocked(parseModelConfig).mockReturnValue({ model: 'gpt-6.2-sol', baseUrl: 'https://model.test/v1', apiKey: 'k' });
    const deps = testDeps({
      readTicket: ticketReader(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'Billing mismatch',
        email: 'bob@example.test', readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      runAgent: async (opts: any) => {
        opts.onRoundTelemetry([round1]);
        throw new Error('upstream 500');
      },
    });

    await runCustomerJob(claimedJob({ job_id: 'job-fail', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), deps);
    expect(endsWithStatus('failed')).toHaveLength(1);
    expect(finish).toHaveBeenCalledWith(deps.pool, expect.anything(), expect.objectContaining({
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
    const runAgent = vi.fn(async (opts: any) => {
      opts.onCheckpoint?.({
        version: 1, capturedAt: '2026-12-02T07:20:00.000Z', messages: ['messaging:m1'], checks: [], observations: [],
      });
      return { reply: 'ok', customerReply: 'ok', finalCheck: await opts.finalCheck([]), trace: agentTrace() };
    });
    vi.mocked(queue.loadInvestigationCheckpoint).mockResolvedValue({
      version: 1, capturedAt: '2026-12-02T07:10:00.000Z', messages: ['messaging:old'], checks: [], observations: [],
    });
    vi.mocked(queue.saveInvestigationCheckpoint).mockImplementation(saveInvestigationCheckpoint);
    vi.mocked(queue.deliverWithCustomerCoverage).mockResolvedValue({
      outcome: 'delivered', deliveryId: 'd1', delivery: { source: 'browser-relay' }, jobStatus: 'completed',
    });
    const deps = testDeps({
      readTicket: ticketReader(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'Hello again',
        email: 'alice@example.test', readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        unrepliedMessages: [{ cursors: ['messaging:m1'], text: 'Hello again', attachments: [], requestsHuman: false }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      runAgent,
      config: relayConfig('test', 'test'),
      relay: testRelay({ send: vi.fn() }),
    });

    await runCustomerJob(claimedJob({ job_id: 'job-empty-cp', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), deps);
    expect(runAgent).toHaveBeenCalledOnce();
    expect(runAgent.mock.calls[0]![0]).not.toHaveProperty('restoredInvestigation');
    expect(JSON.stringify(log.mock.calls)).not.toContain('Restored investigation');
    expect(saveInvestigationCheckpoint).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    log.mockRestore();
  }
});

async function waitForMonitorAbort(opts: AgentRunOptions): Promise<never> {
  await new Promise<void>(resolve => opts.abortSignal!.addEventListener('abort', () => resolve(), { once: true }));
  throw new DOMException('Aborted', 'AbortError');
}

it('checks takeover, coverage and ticket state once every 5 seconds in that order', async () => {
  vi.useFakeTimers();
  const runAgent = vi.fn(waitForMonitorAbort);
  const deps = testDeps({ readTicket: ticketReader(async () => beforeReasoning), runAgent });
  const job = claimedJob({ job_id: 'takeover', ticket_id: 5868 });
  const running = runCustomerJob(job, new AbortController(), deps);
  await vi.advanceTimersByTimeAsync(0);
  const signal = runAgent.mock.calls[0]![0].abortSignal!;
  const takeover = vi.mocked(queue.isHumanCancelled).mockClear();
  vi.mocked(queue.loadCustomerCoverage).mockClear();
  await vi.advanceTimersByTimeAsync(1_000);
  takeover.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(3_999);
  expect(takeover).not.toHaveBeenCalled();
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(takeover).toHaveBeenCalledOnce();
  expect(signal.aborted).toBe(true);
  await running;
  expect(queue.loadCustomerCoverage).not.toHaveBeenCalled();
  expect(ticketContext.readTicketMetadata).not.toHaveBeenCalled();
  expect(finish).toHaveBeenCalledWith(deps.pool, job, expect.objectContaining({ status: 'cancelled', reason: 'human_takeover' }));
  expect(vi.getTimerCount()).toBe(0);
});

it('skips a check while the previous one is still running', async () => {
  vi.useFakeTimers();
  let releaseMetadata!: (value: { ticketState: null; updatedAt: string }) => void;
  const metadata = vi.mocked(ticketContext.readTicketMetadata).mockImplementation(() => new Promise(resolve => { releaseMetadata = resolve; }));
  const deps = testDeps({
    readTicket: ticketReader(async () => beforeReasoning), runAgent: waitForMonitorAbort,
    readEligibility: vi.fn<JobDeps['readEligibility']>().mockResolvedValue('assigned_to_human'),
  });
  const running = runCustomerJob(claimedJob({ job_id: 'slow-metadata', ticket_id: 5868 }), new AbortController(), deps);
  await vi.advanceTimersByTimeAsync(0);
  const takeover = vi.mocked(queue.isHumanCancelled).mockClear();
  const coverage = vi.mocked(queue.loadCustomerCoverage).mockClear();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(takeover).toHaveBeenCalledOnce();
  expect(coverage).toHaveBeenCalledOnce();
  expect(metadata).toHaveBeenCalledOnce();
  expect(takeover).toHaveBeenCalledBefore(coverage);
  expect(coverage).toHaveBeenCalledBefore(metadata);
  expect(deps.readEligibility).not.toHaveBeenCalled();
  releaseMetadata({ ticketState: null, updatedAt: 't1' });
  await running;
  expect(deps.readEligibility).toHaveBeenCalledOnce();
});

it('aborts for a human assignment while a final-check ticket read is still pending', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let releaseRead!: () => void;
  const read = vi.fn(async () => beforeReasoning).mockResolvedValueOnce(beforeReasoning).mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { releaseRead = resolve; });
    controller.signal.throwIfAborted();
    return beforeReasoning;
  });
  vi.mocked(ticketContext.readTicketMetadata).mockResolvedValue({ ticketState: null, updatedAt: 't1' });
  const deps = testDeps({
    readTicket: ticketReader(read), readEligibility: vi.fn<JobDeps['readEligibility']>().mockResolvedValue('assigned_to_human'),
    runAgent: async opts => ({ finalCheck: await opts.finalCheck!([]), reply: 'draft', customerReply: 'draft', trace: agentTrace() }),
  });
  const job = claimedJob({ job_id: 'pending-final-check', ticket_id: 5868 });
  const running = runCustomerJob(job, controller, deps);
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(controller.signal.aborted).toBe(true);
  releaseRead();
  await running;
  expect(finish).toHaveBeenCalledWith(deps.pool, job, expect.objectContaining({ status: 'cancelled', reason: 'ticket_assigned_to_human' }));
  expect(queue.deliverWithCustomerCoverage).not.toHaveBeenCalled();
  expect(deps.relay.send).not.toHaveBeenCalled();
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
    const runAgent = vi.fn(async (opts: AgentRunOptions) => {
      // Prewarm is already in-flight before agent reasoning runs, without blocking agent start.
      expect(prepareBrowserRelay).toHaveBeenCalledExactlyOnceWith(
        'https://relay.test', 'relay-key', 5868, expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      resolvePrewarm({ ok: true, ticket_id: 5868, status: 'prepared' });
      return { finalCheck: await opts.finalCheck!([]), reply: 'done', customerReply: 'done', trace: agentTrace('', 5) };
    });
    vi.mocked(queue.deliverWithCustomerCoverage).mockImplementation(async (_pool, _opts, deliver) => {
      await deliver('d1', 'done');
      return { outcome: 'delivered', deliveryId: 'd1', delivery: { source: 'browser-relay' }, jobStatus: 'completed' };
    });
    const deps = testDeps({
      readTicket: ticketReader(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'help',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        unrepliedMessages: [{ cursors: ['messaging:m1'], text: 'help', attachments: [], requestsHuman: false }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      runAgent,
      config: relayConfig('https://relay.test', 'relay-key'),
      relay: testRelay({ send: vi.fn(async () => ({ ok: true, status: 'sent', ticket_id: 5868 })), prepare: prepareBrowserRelay, release: releaseBrowserRelayPrepare }),
    });

    await runCustomerJob(claimedJob({ job_id: 'job-prewarm-ok', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), deps);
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

    vi.mocked(internalDraft.deliverInternalDraft).mockImplementation(async () => ({ channel: 'zendesk-internal-note', status: 'sent' }));
    const mentionDeps = testDeps({
      pool: testPool({ query: vi.fn(async () => ({ rows: [{ payload: { body: '@agent check' } }] })) }),
      readTicket: ticketReader(async () => ({ isAlreadyAnswered: false, hasRequestedHuman: false, message: 'hi' })),
      runAgent: async () => ({ reply: '', customerReply: 'draft', operatorAnswer: 'note', trace: agentTrace() }),
      config: relayConfig('https://relay.test', 'relay-key'),
      relay: testRelay({ prepare: prepareBrowserRelay, release: releaseBrowserRelayPrepare }),
    });
    await runMentionJob(claimedJob({ job_id: 'job-mention', ticket_id: 5868, event_id: 'mention:1', is_operator_mention: true }), new AbortController(), mentionDeps);

    vi.mocked(queue.deliverWithCustomerCoverage).mockResolvedValue({
      outcome: 'delivered', deliveryId: 'd1', delivery: { source: 'browser-relay' }, jobStatus: 'completed',
    });
    const disabledDeps = testDeps({
      readTicket: ticketReader(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'hi',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        unrepliedMessages: [{ cursors: ['messaging:m1'], text: 'hi', attachments: [], requestsHuman: false }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      runAgent: async opts => ({ finalCheck: await opts.finalCheck!([]), reply: 'ok', customerReply: 'ok', trace: agentTrace() }),
      config: relayConfig('https://relay.test', 'relay-key', false),
      relay: testRelay({ prepare: prepareBrowserRelay, release: releaseBrowserRelayPrepare }),
    });
    await runCustomerJob(claimedJob({ job_id: 'job-disabled', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), disabledDeps);

    vi.mocked(cooldown.prepareModelEndpoint).mockImplementation(async () => ({ outcome: 'requeued', retryAt: new Date(), shouldAlert: false }));
    const cooldownDeps = testDeps({
      readTicket: ticketReader(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'hi',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }],
        visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      config: relayConfig('https://relay.test', 'relay-key'),
      relay: testRelay({ prepare: prepareBrowserRelay, release: releaseBrowserRelayPrepare }),
    });
    await runCustomerJob(claimedJob({ job_id: 'job-cooldown', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), cooldownDeps);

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
      return new Promise<never>((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    const releaseBrowserRelayPrepare = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: true }));
    const abortController = new AbortController();
    const runAgent = vi.fn(async (opts: any) => {
      await new Promise<void>(resolve => opts.abortSignal.addEventListener('abort', () => resolve(), { once: true }));
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    vi.mocked(queue.isHumanCancelled).mockImplementation(async () => humanCancelled);
    const deps = testDeps({
      readTicket: ticketReader(async () => ({
        isAlreadyAnswered: false, hasRequestedHuman: false, message: 'check logs',
        readCustomerMessages: [{ cursors: ['messaging:m1'] }], visibleCustomerCursors: new Set(['messaging:m1']),
      })),
      runAgent,
      config: relayConfig('https://relay.test', 'relay-key'),
      relay: testRelay({ prepare: prepareBrowserRelay, release: releaseBrowserRelayPrepare }),
    });

    const running = runCustomerJob(claimedJob({ job_id: 'job-takeover-release', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), abortController, deps);
    await vi.advanceTimersByTimeAsync(1000);
    expect(prepareBrowserRelay).toHaveBeenCalledOnce();
    expect(releaseBrowserRelayPrepare).not.toHaveBeenCalled();

    humanCancelled = true;
    await vi.advanceTimersByTimeAsync(4_000);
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
      unrepliedMessages: [{ cursors: ['messaging:m1'], text: 'help', attachments: [], requestsHuman: false }],
      visibleCustomerCursors: new Set(['messaging:m1']),
    });

    // 1) Prewarm fails with network error: job still delivers cleanly (best-effort).
    const releaseOnOk = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: false }));
    const deliverOnOk = vi.mocked(queue.deliverWithCustomerCoverage).mockResolvedValue({
      outcome: 'delivered', deliveryId: 'd1', delivery: { source: 'browser-relay' }, jobStatus: 'completed',
    });
    const okDeps = testDeps({
      readTicket: ticketReader(baseDetails),
      runAgent: async opts => ({ finalCheck: await opts.finalCheck!([]), reply: 'ok', customerReply: 'ok', trace: agentTrace() }),
      config: relayConfig('https://relay.test', 'relay-key'),
      relay: testRelay({ prepare: vi.fn(async () => { throw new Error('relay unreachable'); }), release: releaseOnOk }),
    });
    await runCustomerJob(claimedJob({ job_id: 'job-prewarm-neterr', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), okDeps);
    expect(deliverOnOk).toHaveBeenCalledOnce();
    expect(endsWithStatus('failed')).toHaveLength(0);
    expect(releaseOnOk).not.toHaveBeenCalled();

    // 2) Agent fails after successful prewarm -> releases tab in finally.
    const releaseOnFail = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: true }));
    const failDeps = testDeps({
      readTicket: ticketReader(baseDetails),
      runAgent: async () => { throw new Error('model crashed'); },
      config: relayConfig('https://relay.test', 'relay-key'),
      relay: testRelay({ prepare: vi.fn(async () => ({ ok: true, ticket_id: 5868, status: 'prepared' })), release: releaseOnFail }),
    });
    await runCustomerJob(claimedJob({ job_id: 'job-agent-fail', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), failDeps);
    expect(releaseOnFail).toHaveBeenCalledExactlyOnceWith('https://relay.test', 'relay-key', 5868);

    // 3) Older relay returned unsupported -> no unnecessary DELETE on failure.
    const releaseOnUnsupported = vi.fn(async () => ({ ok: false, ticket_id: 5868, released: false }));
    const unsupportedDeps = testDeps({
      readTicket: ticketReader(baseDetails),
      runAgent: async () => {
        await Promise.resolve();
        throw new Error('model crashed');
      },
      config: relayConfig('https://relay.test', 'relay-key'),
      relay: testRelay({ prepare: vi.fn(async () => ({ ok: false, ticket_id: 5868, status: 'unsupported' })), release: releaseOnUnsupported }),
    });
    await runCustomerJob(claimedJob({ job_id: 'job-unsupported', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), unsupportedDeps);
    expect(releaseOnUnsupported).not.toHaveBeenCalled();

    // 4) Successor job for the same ticket already active -> finishing job does NOT release successor's tab.
    const activeJobs = new Map([['w2', { jobId: 'job-successor', ticketId: 5868 }]]);
    const releaseWithSuccessor = vi.fn(async () => ({ ok: true, ticket_id: 5868, released: true }));
    const supersededDeps = testDeps({
      activeJobs,
      readTicket: ticketReader(baseDetails),
      runAgent: async () => { throw new Error('old run failed'); },
      config: relayConfig('https://relay.test', 'relay-key'),
      relay: testRelay({ prepare: vi.fn(async () => ({ ok: true, ticket_id: 5868, status: 'prepared' })), release: releaseWithSuccessor }),
    });
    await runCustomerJob(claimedJob({ job_id: 'job-old', ticket_id: 5868, generation: 1, attempts: 1, lease_owner: 'w1' }), new AbortController(), supersededDeps);
    expect(releaseWithSuccessor).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    logSpy.mockRestore();
  }
});

// Feishu notes are read by people and keep their original Chinese wording; only persisted reasons became codes.
it('keeps the original Feishu note for a ticket already handed to a person', async () => {
  vi.mocked(queue.isHumanCancelled).mockResolvedValue(true);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const deps = testDeps({ readTicket: ticketReader(async () => ({ message: 'Hello' })) });
  try {
    await runCustomerJob(claimedJob({ job_id: 'takeover-note', ticket_id: 4207 }), new AbortController(), deps);
  } finally { warn.mockRestore(); }
  expect(deps.sendAlert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    note: '模式 B 人工优先保护：该工单此前已转人工客服，AI 坚决不介入。',
  }));
  expect(finish).toHaveBeenCalledWith(deps.pool, expect.anything(), expect.objectContaining({ reason: 'human_takeover' }));
});

it('keeps the original Feishu note when an in-flight handoff cannot be recorded', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const read = vi.fn(async (): Promise<Partial<TicketRead>> => beforeReasoning);
  vi.mocked(recordWorkerHandoff).mockRejectedValue(new Error('handoff table unavailable'));
  const deps = testDeps({
    readTicket: ticketReader(read),
    readEligibility: vi.fn<JobDeps['readEligibility']>().mockResolvedValue('eligible'),
    runAgent: async opts => {
      const finalCheck = await opts.finalCheck!([]);
      vi.mocked(ticketContext.readTicketMetadata).mockResolvedValue({ ticketState: null, updatedAt: 't2' });
      read.mockResolvedValue({ ...beforeReasoning, message: 'Please connect me with a person', hasRequestedHuman: true, latestRequestedHuman: true });
      await vi.advanceTimersByTimeAsync(5_000);
      return { finalCheck, reply: 'Public reply', customerReply: 'Draft', trace: agentTrace() };
    },
  });
  try {
    await runCustomerJob(claimedJob(ticket5352Job), new AbortController(), deps);
  } finally { warn.mockRestore(); }
  expect(deps.relay.send).not.toHaveBeenCalled();
  expect(deps.sendAlert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    note: '模式 B 人工优先保护：处理中检测到客户转人工诉求，旧答复已拦截并移交人工。',
  }));
  expect(finish).toHaveBeenCalledWith(deps.pool, expect.anything(), expect.objectContaining({ reason: 'human_request' }));
});

it('treats a shutdown during the delivery permit like any other interruption', async () => {
  const job = claimedJob(ticket5352Job);
  const controller = new AbortController();
  const deps = testDeps({
    readTicket: ticketReader(async () => beforeReasoning),
    readEligibility: vi.fn<JobDeps['readEligibility']>().mockResolvedValue('eligible'),
    runAgent: async opts => ({ finalCheck: await opts.finalCheck!([]), reply: 'Public reply', customerReply: 'Draft', trace: agentTrace() }),
  });
  vi.mocked(queue.deliverWithCustomerCoverage).mockImplementation(async () => {
    controller.abort();
    return { outcome: 'superseded' };
  });
  await runCustomerJob(job, controller, deps);
  expect(deps.relay.send).not.toHaveBeenCalled();
  expect(queue.ensureSuccessor).toHaveBeenCalledExactlyOnceWith(deps.pool, job,
    { reason: 'processing_interrupted', lease: { workerId: 'worker-test', attempt: 1 } });
  expect(queue.ensureSuccessor).toHaveBeenCalledBefore(finish);
  expect(finish).toHaveBeenCalledExactlyOnceWith(deps.pool, job, expect.objectContaining({
    status: 'cancelled', reason: 'processing_interrupted', delivery: null,
  }));
});
