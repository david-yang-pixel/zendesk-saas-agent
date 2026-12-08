import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeModel, FakePiSession } from '../test-support/fake-pi-session.js';

// Real worker + real Pi agent orchestration + isolated PostgreSQL. Only the
// model (a scripted Pi session), Zendesk reads and Browser Relay are doubles.
const sdk = vi.hoisted(() => ({ model: undefined as unknown as FakeModel, sessions: [] as FakePiSession[] }));
const zendesk = vi.hoisted(() => ({
  events: [] as Record<string, any>[],
  ticket: { subject: 'Test ticket', status: 'open', assignee_id: null as number | null },
  conversationReads: 0,
  reads: [] as string[],
  // OpenConnector business reads executed through the real investigation wrappers.
  read: (args: any): unknown => ({ content: [{ type: 'text', text: JSON.stringify({ content: `read ${args?.connectionName}` }) }] }),
  internalNotes: [] as unknown[],
}));
vi.mock('@earendil-works/pi-coding-agent', async () => (await import('../test-support/fake-pi-session.js')).fakePiSdk(sdk));
vi.mock('./project-skills.js', () => ({
  getProjectSkills: () => [{ name: 'dify-saas-support', filePath: '/tmp/SKILL.md' }],
  inlineSkillBody: () => '# support skill',
  createProjectSkillReadTool: () => ({ name: 'read', label: 'read', description: 'read', promptSnippet: 'read', parameters: {}, execute: async () => ({ content: [] }) }),
}));
vi.mock('./openconnector.js', () => ({
  createOpenConnectorServiceConfig: () => ({ name: 'openconnector-test' }),
  startReadToolDirectoryRefresh: () => () => {},
  describeReadToolDirectory: async () => 'DIRECTORY',
  discoverOpenConnectorTools: async () => [{ name: 'execute_action', label: '', description: '', promptSnippet: '', parameters: {},
    execute: async (_id: string, args: any) => { zendesk.reads.push(args?.connectionName); return zendesk.read(args); } }],
  withRunDiscoveryCache: (tool: unknown) => tool,
  inferOpenConnectorService: () => undefined,
  callOpenConnectorCustomMcpTool: async (_service: unknown, _connection: string, operation: string) => {
    if (operation === 'get_ticket') return { data: { ticket: { ...zendesk.ticket } } };
    if (operation === 'get_ticket_conversation_log') {
      zendesk.conversationReads++;
      return { data: { events: zendesk.events.map(event => ({ ...event })), meta: { has_more: false } } };
    }
    throw new Error(`Unexpected read ${operation}`);
  },
  parseOpenConnectorResult: (result: unknown) => result,
}));

import { finalOutput } from '../test-support/fake-pi-session.js';
import { modelEndpointKey } from './endpoint-cooldown.js';

const testDatabase = process.env.TEST_DATABASE_URL?.replace(/^postgresql\+\w+:\/\//, 'postgresql://');
const TICKET = 7001;
const waitFor = (verify: () => Promise<void> | void, timeout = 15_000) => vi.waitFor(verify, { timeout, interval: 50 });

let admin: pg.Pool;
let db: pg.Pool;
let schema: string;
let stopWorker: (() => Promise<void>) | undefined;
let outbound: { ticket_id: number; body: string; append_footer?: boolean }[];
let prewarmed: number[];
let released: number[];
let onSend: ((payload: { body: string }) => Promise<void>) | undefined;
let time: number;

const at = () => new Date(time += 1_000).toISOString();
const customer = (id: string, text: string, created = at()) => ({
  id: `history-${id}`, reference: `zen:sunco:conversation_message:${id}`, created_at: created,
  author: { type: 'end-user', id: 'the-customer' }, content: { text },
});

async function admit(id: string, opts: { eventType?: string; enqueue?: boolean } = {}) {
  const eventId = randomUUID();
  const cursor = `messaging:${id}`;
  await db.query(`WITH next AS (UPDATE ticket_states SET latest_customer_seq = latest_customer_seq + 1 WHERE ticket_id = $2
      RETURNING latest_customer_seq)
    INSERT INTO events (event_id, ticket_id, occurred_at, source, customer_origin, event_type, message_id, customer_seq, payload)
    SELECT $1, $2, NOW(), 'ingress', 'customer', $4, $3, latest_customer_seq, '{}' FROM next`,
  [eventId, TICKET, cursor, opts.eventType ?? 'ticket.updated']);
  if (opts.enqueue === false) return undefined;
  // Ingress coalesces into the one queued customer job, or queues a new one.
  const coalesced = await db.query(`UPDATE case_jobs SET expected_event_id = $2, available_at = NOW()
    WHERE ticket_id = $1 AND status = 'queued' AND NOT is_operator_mention RETURNING job_id`, [TICKET, cursor]);
  if (coalesced.rows[0]) return coalesced.rows[0].job_id as string;
  await db.query(`INSERT INTO case_jobs (job_id, session_id, event_id, expected_event_id, ticket_id, generation, status,
      config_revision, root_model_config_id, child_model_config_ids, model_digest, skill_digest, tool_digest)
    VALUES ($1, $1, $1, $2, $3, 1, 'queued', 'test', 'test', '[]', 'test', 'test', 'test')`, [eventId, cursor, TICKET]);
  return eventId;
}

const job = async (jobId: string) => (await db.query('SELECT * FROM case_jobs WHERE job_id = $1', [jobId])).rows[0];
const answeredBy = async () => Object.fromEntries((await db.query(
  'SELECT message_id, answered_by_job_id FROM events WHERE ticket_id = $1 AND customer_seq IS NOT NULL ORDER BY customer_seq', [TICKET],
)).rows.map(row => [row.message_id, row.answered_by_job_id]));

async function startWorker() {
  const before = new Set(process.listeners('SIGTERM'));
  vi.resetModules();
  const { workerCompletion } = await import('./worker.js');
  const added = () => process.listeners('SIGTERM').find(listener => !before.has(listener));
  await waitFor(() => { expect(added()).toBeDefined(); });
  const shutdown = added()!;
  stopWorker = async () => {
    stopWorker = undefined;
    shutdown('SIGTERM');
    await workerCompletion;
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
  };
}

/** A model that runs one investigation tool, then answers every FACT it has seen. */
function scriptedModel(hooks: { tool?: (signal: AbortSignal) => Promise<void>; review?: () => Promise<void> } = {}) {
  const state = { toolRuns: 0, reviews: 0 };
  sdk.model = async ({ lastUser, userTexts }) => {
    if (lastUser.startsWith('Customer Ticket') && state.toolRuns === 0) {
      state.toolRuns++;
      return { tool: { name: 'execute_action', args: { actionId: 'dify.logs' }, run: async signal => {
        await hooks.tool?.(signal);
        return { ok: true };
      } } };
    }
    if (lastUser.startsWith('Final reply quality review')) {
      state.reviews++;
      await hooks.review?.();
    }
    // Answer the unreplied customer input it was given (not older history in the context block).
    const input = userTexts.map(text => text.startsWith('Customer Ticket')
      ? /Customer Message:\n"{3}\n([\s\S]*?)\n"{3}/.exec(text)?.[1] ?? ''
      : /^\[\[customer-update:/m.test(text) ? text : '');
    const facts = [...new Set(input.flatMap(text => text.match(/FACT-[A-Z0-9]+/g) ?? []))];
    return { text: finalOutput(`We checked ${facts.join(' and ')} for you.`) };
  };
  return state;
}

describe.skipIf(!testDatabase)('worker conversation timing with a live Pi session', () => {
  beforeEach(async () => {
    sdk.sessions.length = 0;
    zendesk.events = [];
    zendesk.ticket = { subject: 'Test ticket', status: 'open', assignee_id: null };
    zendesk.conversationReads = 0;
    zendesk.reads = [];
    zendesk.internalNotes = [];
    outbound = [];
    prewarmed = [];
    released = [];
    onSend = undefined;
    time = Date.now() - 600_000;
    for (const stream of [console, process.stdout] as any[]) {
      if (stream === console) { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); }
      else vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    }
    schema = `worker_steer_${randomUUID().replace(/-/g, '')}`;
    admin = new pg.Pool({ connectionString: testDatabase });
    const url = new URL(testDatabase!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    db = new pg.Pool({ connectionString: url.toString() });
    await admin.query(`CREATE SCHEMA ${schema}`);
    for (const table of ['ticket_states', 'events', 'case_jobs', 'run_records', 'public_deliveries', 'model_endpoint_cooldowns', 'human_handoffs',
      'investigation_checkpoints', 'internal_draft_deliveries']) {
      await db.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
    await db.query(`ALTER TABLE case_jobs ADD FOREIGN KEY (event_id) REFERENCES events(event_id);
      ALTER TABLE public_deliveries ADD FOREIGN KEY (job_id) REFERENCES case_jobs(job_id);
      ALTER TABLE run_records ADD FOREIGN KEY (job_id) REFERENCES case_jobs(job_id);
      CREATE TABLE system_settings (key text PRIMARY KEY, value jsonb NOT NULL);
      INSERT INTO system_settings VALUES ('model_config', '{"base_url":"https://model.example/v1","model":"test","api_key":"test"}');
      INSERT INTO ticket_states (ticket_id) VALUES (${TICKET});`);
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('SERVICE_PORT', '0');
    vi.stubEnv('CASEWORK_OPENCONNECTOR_MCP_URL', 'https://connector.example/mcp');
    vi.stubEnv('CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME', 'test');
    vi.stubEnv('CASEWORK_BROWSER_RELAY_URL', 'https://relay.example');
    vi.stubEnv('CASEWORK_BROWSER_RELAY_API_KEY', 'test-relay-key');
    vi.stubEnv('FEISHU_WEBHOOK_URL', '');
    vi.stubEnv('CASEWORK_WORKER_CONCURRENCY', '1');
    vi.stubEnv('ZENDESK_BASE_URL', 'https://example.zendesk.com');
    vi.stubEnv('ZENDESK_EMAIL', 'agent@example.test');
    vi.stubEnv('ZENDESK_API_TOKEN', 'test-token');
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url === `https://example.zendesk.com/api/v2/tickets/${TICKET}.json` && init.method === 'PUT') {
        zendesk.internalNotes.push(JSON.parse(String(init.body)));
        return Response.json({ ticket: { id: TICKET } });
      }
      if (url === 'https://relay.example/prepare' && init.method === 'POST') {
        const payload = JSON.parse(String(init.body));
        prewarmed.push(payload.ticket_id);
        return Response.json({ ok: true, ticket_id: payload.ticket_id, status: 'prepared' });
      }
      if (url === `https://relay.example/prepare/${TICKET}` && init.method === 'DELETE') {
        released.push(TICKET);
        return Response.json({ ok: true, ticket_id: TICKET, released: true });
      }
      if (url !== 'https://relay.example/send') throw new Error(`Unexpected fetch ${url}`);
      const payload = JSON.parse(String(init.body));
      outbound.push(payload);
      await onSend?.(payload);
      // Zendesk now shows the automated reply, carrying its delivery marker.
      if (!zendesk.events.some(event => event.id === `reply-${outbound.length}`)) {
        zendesk.events.push({ id: `reply-${outbound.length}`, created_at: at(), public: true,
          author: { type: 'agent', id: 'relay-operator' }, content: { text: payload.body } });
      }
      return Response.json({ ok: true, status: 'sent', ticket_id: TICKET });
    }));
  });

  afterEach(async () => {
    await stopWorker?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  it('steers a supplement admitted during a tool call into the same session and answers both with one send', async () => {
    zendesk.events.push(customer('a', 'My workflow keeps failing. FACT-A'));
    const first = (await admit('a'))!;
    let successor: string | undefined;
    const model = scriptedModel({ tool: async () => {
      // Ingress persists the supplement (and queues its job) before the worker is told.
      zendesk.events.push(customer('b', 'It only happens with PDF uploads. FACT-B'));
      successor = await admit('b');
      await waitFor(() => { expect(sdk.sessions[0].steered.length).toBe(1); }, 10_000);
    } });
    await startWorker();
    await waitFor(async () => expect((await job(first)).status).toBe('completed'), 20_000);

    expect(sdk.sessions).toHaveLength(1);
    expect(model.toolRuns).toBe(1);
    expect(outbound).toHaveLength(1);
    expect(outbound[0].body).toMatch(/FACT-A and FACT-B/);
    expect(outbound[0]).not.toHaveProperty('append_footer');
    expect(await answeredBy()).toEqual({ 'messaging:a': first, 'messaging:b': first });
    // The job ingress queued for the supplement finds it already answered.
    await waitFor(async () => expect(await job(successor!)).toMatchObject({ status: 'cancelled', dead_letter_reason: 'customer_message_already_answered' }));
    expect(outbound).toHaveLength(1);
    expect(sdk.sessions).toHaveLength(1);
    expect(prewarmed).toEqual([TICKET]);
    expect(released).toEqual([]);
  }, 40_000);

  it('waits for an earlier message missing from history instead of answering only the later one', async () => {
    zendesk.events.push(customer('b', 'Here is my workspace ID ws-9. FACT-B'));
    await admit('a');
    const queued = (await admit('b'))!;
    scriptedModel();
    await startWorker();
    await waitFor(async () => expect(await job(queued)).toMatchObject({ status: 'queued', dead_letter_reason: 'waiting_for_conversation_snapshot' }));
    expect(sdk.sessions).toHaveLength(0);
    expect(outbound).toHaveLength(0);

    // History catches up; A is older than B.
    zendesk.events.unshift(customer('a', 'I was charged twice this month. FACT-A', new Date(time - 60_000).toISOString()));
    await db.query('UPDATE case_jobs SET available_at = NOW() WHERE job_id = $1', [queued]);
    await waitFor(async () => expect((await job(queued)).status).toBe('completed'), 20_000);
    expect(outbound).toHaveLength(1);
    expect(outbound[0].body).toMatch(/FACT-A and FACT-B/);
    expect(await answeredBy()).toEqual({ 'messaging:a': queued, 'messaging:b': queued });
  }, 40_000);

  it('keeps waiting when a known message is late, even after several minutes', async () => {
    zendesk.events.push(customer('b', 'Here is my workspace ID ws-9. FACT-B'));
    await admit('a');
    const queued = (await admit('b'))!;
    await db.query(`UPDATE case_jobs SET dead_letter_reason = 'waiting_for_conversation_snapshot',
      snapshot_wait_since = NOW() - interval '5 minutes' WHERE job_id = $1`, [queued]);
    await startWorker();
    await waitFor(async () => expect((await job(queued)).available_at.getTime()).toBeGreaterThan(Date.now()));
    expect(outbound).toHaveLength(0);
    expect(await answeredBy()).toEqual({ 'messaging:a': null, 'messaging:b': null });
  }, 20_000);

  it('delays delivery if the final metadata read omits the assignee, then honors a confirmed assignment', async () => {
    zendesk.events.push(customer('a', 'Please investigate FACT-A'));
    const first = (await admit('a'))!;
    scriptedModel({ tool: async () => { Reflect.deleteProperty(zendesk.ticket, 'assignee_id'); } });
    await startWorker();
    await waitFor(async () => expect(await job(first)).toMatchObject({ status: 'queued', dead_letter_reason: 'waiting_for_ticket_state' }));
    zendesk.ticket.assignee_id = 42;
    await db.query('UPDATE case_jobs SET available_at = NOW() WHERE job_id = $1', [first]);
    await waitFor(async () => expect(await job(first)).toMatchObject({ status: 'cancelled', dead_letter_reason: 'ticket_assigned_to_human' }));
    expect(outbound).toHaveLength(0);
  }, 30_000);

  it('does not send publicly when a person is assigned during analysis, and keeps the draft for them', async () => {
    zendesk.events.push(customer('a', 'My workflow keeps failing. FACT-A'));
    const first = (await admit('a'))!;
    scriptedModel({ tool: async () => { zendesk.ticket.assignee_id = 424242; } });
    await startWorker();
    await waitFor(async () => expect(await job(first)).toMatchObject({ status: 'cancelled', dead_letter_reason: 'ticket_assigned_to_human' }), 20_000);
    expect(outbound).toHaveLength(0);
    const run = (await db.query('SELECT status, outcome FROM run_records WHERE job_id = $1', [first])).rows[0];
    expect(run).toMatchObject({ status: 'cancelled', outcome: { internal_draft: expect.stringContaining('FACT-A'), error: 'ticket_assigned_to_human' } });
    expect(await answeredBy()).toEqual({ 'messaging:a': null });
  }, 40_000);

  it('stops for a public staff answer even when there is no further customer webhook', async () => {
    zendesk.events.push(customer('a', 'Can I remove my card?'));
    const first = (await admit('a'))!;
    scriptedModel({ tool: async signal => {
      Object.assign(zendesk.ticket, { updated_at: at() });
      zendesk.events.push({ id: 'staff', created_at: at(), author: { type: 'agent', 'zen:support:user_id': 42 },
        content: { text: 'I can help with the payment method.' } });
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } });
    await startWorker();
    await waitFor(async () => expect(await job(first)).toMatchObject({ status: 'cancelled', dead_letter_reason: 'customer_message_already_answered' }));
    expect(outbound).toHaveLength(0);
  }, 25_000);

  it.each(['takeover', 'assignee'])('stops for a changed %s without another message or waiting for the tool', async event => {
    zendesk.events.push(customer('a', 'My workflow keeps failing. FACT-A'));
    const first = (await admit('a'))!;
    let toolAborted = false;
    scriptedModel({ tool: signal => new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 30_000);
      signal.addEventListener('abort', () => { toolAborted = true; clearTimeout(timer); resolve(); }, { once: true });
      if (event === 'assignee') zendesk.ticket.assignee_id = 42;
      else void db.query('UPDATE ticket_states SET human_cancelled_at = NOW() WHERE ticket_id = $1', [TICKET]);
    }) });
    const started = Date.now();
    await startWorker();
    await waitFor(async () => expect((await job(first)).status).toBe('cancelled'), 15_000);
    expect(Date.now() - started).toBeLessThan(14_000);
    expect(toolAborted).toBe(true);
    expect(outbound).toHaveLength(0);
    expect(prewarmed).toEqual([TICKET]);
    await waitFor(() => expect(released).toEqual([TICKET]));
  }, 40_000);

  it('hands off a sentence-phrased human request read mid-run without waiting for the tool', async () => {
    zendesk.events.push(customer('a', 'My workflow keeps failing. FACT-A'));
    const first = (await admit('a'))!;
    let toolAborted = false;
    scriptedModel({ tool: signal => new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 30_000);
      signal.addEventListener('abort', () => { toolAborted = true; clearTimeout(timer); resolve(); }, { once: true });
      // Not a standalone command, so ingress admits it as an ordinary message.
      zendesk.events.push(customer('h', 'Can I speak with a real person?'));
      void admit('h');
    }) });
    await startWorker();
    await waitFor(async () => expect((await job(first)).status).toBe('cancelled'), 15_000);
    expect(toolAborted).toBe(true);
    expect(outbound).toHaveLength(0);
    const handoffs = (await db.query('SELECT ticket_id FROM human_handoffs WHERE ticket_id = $1', [TICKET])).rows;
    expect(handoffs).toHaveLength(1);
    expect((await db.query('SELECT human_cancelled_at FROM ticket_states WHERE ticket_id = $1', [TICKET])).rows[0].human_cancelled_at)
      .toBeInstanceOf(Date);
  }, 40_000);

  it('revises the same session when a message is visible at the final check (stale draft)', async () => {
    zendesk.events.push(customer('a', 'My workflow keeps failing. FACT-A'));
    const first = (await admit('a'))!;
    let shown = false;
    const model = scriptedModel({ review: async () => {
      if (shown) return;
      shown = true;
      // Visible in Zendesk before its webhook: only the final read can see it.
      zendesk.events.push(customer('c', 'Update: it started after I changed the model. FACT-C'));
    } });
    await startWorker();
    await waitFor(async () => expect((await job(first)).status).toBe('completed'), 20_000);
    expect(sdk.sessions).toHaveLength(1);
    expect(model.toolRuns).toBe(1);
    expect(model.reviews).toBe(2);
    expect(outbound).toHaveLength(1);
    expect(outbound[0].body).toMatch(/FACT-A and FACT-C/);
    // The observed message is persisted as answered, so its late webhook is not re-answered.
    expect(await answeredBy()).toEqual({ 'messaging:a': first, 'messaging:c': first });
  }, 40_000);

  it('leaves a message admitted after the send permit to a durable successor without resending', async () => {
    zendesk.events.push(customer('a', 'My workflow keeps failing. FACT-A'));
    const first = (await admit('a'))!;
    scriptedModel();
    onSend = async () => {
      if (outbound.length !== 1) return;
      zendesk.events.push(customer('d', 'Also, can I export logs? FACT-D'));
      await admit('d', { enqueue: false });
    };
    await startWorker();
    await waitFor(async () => expect((await job(first)).status).toBe('completed'));
    // Confirming the first delivery also commits the successor for the late message.
    const { rows: successors } = await db.query<{ job_id: string }>(
      'SELECT job_id FROM case_jobs WHERE ticket_id = $1 AND expected_event_id = $2', [TICKET, 'messaging:d'],
    );
    expect(successors).toHaveLength(1);
    const successor = successors[0].job_id;
    expect(successor).not.toBe(first);
    await waitFor(async () => expect((await job(successor)).status).toBe('completed'), 30_000);

    expect(outbound).toHaveLength(2);
    expect(outbound[0].body).toContain('FACT-A');
    expect(outbound[0].body).not.toContain('FACT-D');
    expect(outbound[1].body).toContain('FACT-D');
    expect(outbound[1].body).not.toContain('FACT-A');
    expect(await answeredBy()).toEqual({ 'messaging:a': first, 'messaging:d': successor });
  }, 50_000);

  it.each([
    { composer: 'keeps the delivery marker', shown: (body: string) => body },
    { composer: 'drops zero-width characters', shown: (body: string) => body.replace(/[\u200b\u200c\u2063]/g, '') },
  ])('answers a message sent while its own reply is still being delivered when the composer $composer (#5908)', async ({ shown }) => {
    zendesk.events.push(customer('a', 'Name: Test\nEmail: test@example.invalid\n\nMy workflow keeps failing. FACT-A'));
    const first = (await admit('a'))!;
    scriptedModel();
    let successor: string | undefined;
    onSend = async payload => {
      if (outbound.length !== 1) return;
      // The customer writes while Browser Relay is still posting; ingress queues a job for it.
      zendesk.events.push(customer('j', 'Can you answer in Japanese? FACT-J'));
      successor = await admit('j');
      // Zendesk already shows the AI reply, but the relay has not acknowledged it yet,
      // so the delivery is still pending when the in-flight monitor reads history.
      zendesk.events.push({ id: 'reply-1', created_at: at(), public: true,
        author: { type: 'agent', id: 'relay-operator' }, content: { text: shown(payload.body) } });
      const reads = zendesk.conversationReads;
      await waitFor(() => expect(zendesk.conversationReads).toBeGreaterThan(reads), 10_000);
    };
    await startWorker();
    await waitFor(async () => expect((await job(first)).status).toBe('completed'), 30_000);
    await waitFor(async () => expect(await job(successor!)).toMatchObject({ status: 'completed', dead_letter_reason: null }), 30_000);

    expect(outbound).toHaveLength(2);
    expect(outbound[1].body).toContain('FACT-J');
    const { rows } = await db.query('SELECT answered_by_staff FROM events WHERE ticket_id = $1 AND message_id = $2', [TICKET, 'messaging:j']);
    expect(rows[0].answered_by_staff).toBe(false);
    expect(await answeredBy()).toEqual({ 'messaging:a': first, 'messaging:j': successor });
  }, 70_000);

  describe('investigation checkpoints', () => {
    type Turn = Awaited<ReturnType<FakeModel>>;
    const read = (connectionName: string, id: string, toolName: string): Turn => ({ tool: { name: 'execute_action', id,
      args: { connectionName, actionId: 'custom_mcp.call_tool', input: { toolName, arguments: { q: id } } } } });
    const docRead = (id: string) => read('dify-docs', id, 'read_page');
    const dbRead = (id: string) => read('dify-db', id, 'query');
    const checks = (id: string, values: unknown[]): Turn => ({ tool: { name: 'investigation_check', id, args: { checks: values } } });
    const plan = checks('plan', [
      { id: 'policy', question: 'Credits in the Professional plan?', source: 'dify-docs', kind: 'document', status: 'pending' },
      { id: 'usage', question: 'Credits used this month?', source: 'dify-db', kind: 'record', status: 'pending' },
    ]);
    const bothVerified = checks('review-1', [
      { id: 'policy', status: 'verified', callIds: ['doc-1'], explanation: 'Current plan page.' },
      { id: 'usage', status: 'verified', callIds: ['db-1'], explanation: 'Usage row for this workspace.' },
    ]);
    const decision = (claims?: unknown[]) => JSON.stringify({ approved: true, claimMode: claims ? 'verified' : 'qualified',
      answersLatestQuestion: true, requestsOnlyMissingDetails: true, usesApplicableEvidence: true, ...(claims ? { claimEvidence: claims } : {}) });
    type Script = { main: Turn[]; review: string; onStart?: (prompt: string) => void };
    const reviewed = (reply: string, claims?: unknown[]) => `=== INTERNAL NOTE ===\n${decision(claims)}\nReviewed.\n=== CUSTOMER REPLY ===\n${reply}`;

    function scripted(scripts: Script[]) {
      const steps = new Map<unknown, number>();
      sdk.model = async ({ lastUser, userTexts }) => {
        const index = sdk.sessions.length - 1;
        const script = scripts[index];
        if (lastUser.startsWith('Final reply quality review')) return { text: script.review };
        const step = steps.get(sdk.sessions[index]) ?? 0;
        if (step === 0) script.onStart?.(userTexts[0]);
        steps.set(sdk.sessions[index], step + 1);
        return script.main[step] ?? { text: reviewed('Draft.') };
      };
    }

    beforeEach(() => {
      zendesk.read = (args: any) => {
        const data = args.connectionName === 'dify-docs'
          ? { content: 'Plan page: Professional includes 5000 message credits per month.' }
          : { rows: [{ used: 4100 }] };
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }] };
      };
    });

    const checkpoint = async () => (await db.query('SELECT job_id, version, digest FROM investigation_checkpoints WHERE ticket_id = $1', [TICKET])).rows[0];

    it('resumes an investigation interrupted by a worker restart from its last complete turn', async () => {
      zendesk.events.push(customer('a', 'How many credits does Professional include, and how many have I used? FACT-A'));
      const first = (await admit('a'))!;
      let hung = false;
      let resumedPrompt = '';
      scripted([
        { main: [plan, docRead('doc-1'), dbRead('db-1'), bothVerified, { tool: { name: 'execute_action', id: 'slow', run: signal => new Promise(resolve => {
          hung = true;
          signal.addEventListener('abort', () => resolve({ isError: true }), { once: true });
        }) } }], review: reviewed('unused') },
        { main: [dbRead('db-2'), checks('review-2', [{ id: 'usage', status: 'verified', callIds: ['db-2'], explanation: 'Fresh usage row.' }])],
          review: reviewed('Professional includes 5000 credits a month, and you have used 4100. FACT-A', [
            { claim: 'Professional includes 5000 credits a month', observationIds: ['doc-1'] },
            { claim: 'You have used 4100 credits', observationIds: ['db-2'] }]),
          onStart: prompt => { resumedPrompt = prompt; } },
      ]);
      await startWorker();
      await waitFor(() => expect(hung).toBe(true));
      await waitFor(async () => expect((await checkpoint())?.digest.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'usage', status: 'verified' })])));
      // Container restart (SIGTERM): the run stops mid-tool; its admitted message keeps a queued successor.
      await stopWorker!();
      expect(await job(first)).toMatchObject({ status: 'cancelled', dead_letter_reason: 'processing_interrupted' });
      const successor = (await db.query(`SELECT job_id FROM case_jobs WHERE ticket_id = $1 AND status = 'queued'`, [TICKET])).rows[0].job_id;
      await db.query('UPDATE case_jobs SET available_at = NOW() WHERE job_id = $1', [successor]);
      await startWorker();
      await waitFor(async () => expect((await job(successor)).status).toBe('completed'), 20_000);

      expect(outbound).toHaveLength(1);
      expect(outbound[0].body).toContain('5000 credits a month');
      expect(resumedPrompt).toContain('Earlier investigation of this ticket');
      expect(resumedPrompt).toContain('continues the same messages');
      expect(resumedPrompt).toContain('Professional includes 5000 message credits per month.');
      // The reviewed document carried over (its ID passed the verified review);
      // the mutable usage record was read again.
      expect(zendesk.reads.filter(source => source === 'dify-docs')).toHaveLength(1);
      expect(zendesk.reads.filter(source => source === 'dify-db')).toHaveLength(2);
      const stored = await checkpoint();
      expect(stored.job_id).toBe(successor);
      expect(JSON.stringify(stored.digest)).not.toContain('you have used 4100');
      expect(stored.digest.messages).toEqual(expect.arrayContaining(['messaging:a']));
    }, 60_000);

    it('lets a successor for a new message reuse reviewed documents without re-reading them', async () => {
      zendesk.events.push(customer('a', 'How many credits does Professional include, and how many have I used? FACT-A'));
      const first = (await admit('a'))!;
      let successorPrompt = '';
      scripted([
        { main: [plan, docRead('doc-1'), dbRead('db-1'), bothVerified], review: reviewed('Professional includes 5000 credits; you used 4100. FACT-A', [
          { claim: 'Professional includes 5000 credits', observationIds: ['doc-1'] }, { claim: 'You used 4100', observationIds: ['db-1'] }]) },
        { main: [], review: reviewed('Yes. The plan page lists Professional at 5000 credits per month; extra usage needs an upgrade. FACT-B', [
          { claim: 'Professional includes 5000 credits per month', observationIds: ['doc-1'] }]),
          onStart: prompt => { successorPrompt = prompt; } },
      ]);
      await startWorker();
      await waitFor(async () => expect((await job(first)).status).toBe('completed'), 20_000);
      zendesk.events.push(customer('b', 'Does that 5000 reset monthly? FACT-B'));
      const second = (await admit('b'))!;
      await waitFor(async () => expect((await job(second)).status).toBe('completed'), 30_000);
      expect(outbound).toHaveLength(2);
      expect(outbound[1].body).toContain('FACT-B');
      expect(successorPrompt).toContain('The customer has written since');
      expect(successorPrompt).toContain('leads, not evidence');
      expect(zendesk.reads).toEqual(['dify-docs', 'dify-db']);
    }, 60_000);

    it('keeps operator mentions out of the public checkpoint in both directions', async () => {
      zendesk.events.push(customer('a', 'How many credits does Professional include, and how many have I used? FACT-A'));
      const first = (await admit('a'))!;
      let mentionPrompt = '';
      scripted([
        { main: [plan, docRead('doc-1'), dbRead('db-1'), bothVerified], review: reviewed('Professional includes 5000 credits; you used 4100. FACT-A', [
          { claim: 'Professional includes 5000 credits', observationIds: ['doc-1'] }, { claim: 'You used 4100', observationIds: ['db-1'] }]) },
        { main: [docRead('doc-m')], onStart: prompt => { mentionPrompt = prompt; },
          review: `=== INTERNAL NOTE ===\n${decision()}\nReviewed.\n=== OPERATOR ANSWER ===\nInternal billing note SECRET-OPS checked.\n=== CUSTOMER REPLY ===\nWe are reviewing your credit balance.` },
      ]);
      await startWorker();
      await waitFor(async () => expect((await job(first)).status).toBe('completed'), 20_000);
      const before = await checkpoint();
      const mentionId = randomUUID();
      await db.query(`INSERT INTO events (event_id, ticket_id, occurred_at, source, customer_origin, event_type, message_id, payload)
        VALUES ($1, $2, NOW(), 'ingress', 'internal', 'operator.mention', 'mention:991', $3)`,
      [mentionId, TICKET, JSON.stringify({ body: '@agent check the internal billing note SECRET-OPS' })]);
      await db.query(`INSERT INTO case_jobs (job_id, session_id, event_id, expected_event_id, ticket_id, generation, status, is_operator_mention,
          config_revision, root_model_config_id, child_model_config_ids, model_digest, skill_digest, tool_digest)
        VALUES ($1, $1, $1, 'mention:991', $2, 1, 'queued', true, 'test', 'test', '[]', 'test', 'test', 'test')`, [mentionId, TICKET]);
      await waitFor(async () => expect((await job(mentionId)).status).toBe('completed'), 20_000);
      expect(zendesk.internalNotes).toHaveLength(1);
      expect(outbound).toHaveLength(1);
      expect(prewarmed).toEqual([TICKET]);
      expect(released).toEqual([]);
      expect(mentionPrompt).toContain('SECRET-OPS');
      expect(mentionPrompt).not.toContain('Earlier investigation');
      const after = await checkpoint();
      expect(after).toEqual(before);
      expect(JSON.stringify(after.digest)).not.toContain('SECRET-OPS');
    }, 60_000);
  });

  describe('first-contact investigation', () => {
    const form = (id: string, fields: string) => ({ ...customer(id, ''), content: { type: 'formResponse', fields: [], text_fallback: fields } });

    it('investigates an issue submitted in the name field on its first run', async () => {
      zendesk.events.push(form('f1', 'Name: Why can I not remove my card? FACT-CARD\nEmail: alex@example.test\nWorkspace ID: ws-test'));
      const first = (await admit('f1', { eventType: 'customer.form_only' }))!;
      scriptedModel();
      await startWorker();
      await waitFor(async () => expect((await job(first)).status).toBe('completed'));
      expect(sdk.sessions).toHaveLength(1);
      expect(sdk.sessions[0].prompts[0]).toContain('Workspace ID: ws-test');
      expect(outbound).toHaveLength(1);
      expect(outbound[0].body).toContain('FACT-CARD');
    }, 30_000);

    it('reclaims a timed-out investigation with fresh customer input and sends once', async () => {
      zendesk.events.push(customer('a', 'I cannot remove my card. FACT-CARD'));
      const first = (await admit('a'))!;
      const next = scriptedModel();
      const recovered = sdk.model;
      sdk.model = async turn => {
        sdk.model = recovered;
        zendesk.events.push(customer('b', 'Also worried about FACT-SECURITY'));
        await admit('b');
        const { ModelTurnTimeout } = await import('./model-turn-watchdog.js');
        throw new ModelTurnTimeout('idle model stream');
      };
      await startWorker();
      await waitFor(async () => expect(await job(first)).toMatchObject({ status: 'completed', attempts: 2 }));
      expect(next.toolRuns).toBe(1);
      expect(outbound).toHaveLength(1);
      expect(outbound[0].body).toContain('FACT-CARD and FACT-SECURITY');
    }, 30_000);

    it('answers a form with a substantive question normally and keeps the footer', async () => {
      zendesk.events.push(form('f1', 'Name: Alex\nEmail: alex@example.test'));
      zendesk.events.push(customer('q', 'How do I reset my API key? FACT-Q'));
      await admit('f1', { eventType: 'customer.form_only' });
      const queued = (await admit('q'))!;
      scriptedModel();
      await startWorker();
      await waitFor(async () => expect((await job(queued)).status).toBe('completed'), 20_000);
      expect(sdk.sessions).toHaveLength(1);
      expect(outbound).toHaveLength(1);
      expect(outbound[0].body).toContain('FACT-Q');
      expect(outbound[0]).not.toHaveProperty('append_footer');
    }, 40_000);

    it('keeps the first form queued during model cooldown, then processes it once', async () => {
      await db.query(`INSERT INTO model_endpoint_cooldowns (endpoint_key, window_id, retry_at)
        VALUES ($1, $2, NOW() + interval '5 minutes')`, [modelEndpointKey('https://model.example/v1'), randomUUID()]);
      zendesk.events.push(form('f1', 'Name: Can I remove my card? FACT-CARD\nEmail: alex@example.test'));
      const first = (await admit('f1', { eventType: 'customer.form_only' }))!;
      scriptedModel();
      await startWorker();
      await new Promise(resolve => setTimeout(resolve, 2000));
      expect(await job(first)).toMatchObject({ status: 'queued', attempts: 0 });
      expect(outbound).toHaveLength(0);
      await db.query('UPDATE model_endpoint_cooldowns SET retry_at = NOW()');
      await waitFor(async () => expect((await job(first)).status).toBe('completed'));
      expect(outbound).toHaveLength(1);
      expect(outbound[0].body).toContain('FACT-CARD');
    }, 40_000);
  });
});
