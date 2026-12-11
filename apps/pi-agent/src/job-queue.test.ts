import { randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { claimNextJob, claimPublicDeliveryCheck, confirmPublicDelivery, deferUnconfirmedConversation, deliverWithCustomerCoverage, loadCustomerCoverage, loadInvestigationCheckpoint, recordStaffCoverage, ensureSuccessor, pendingSuccessor, saveInvestigationCheckpoint, ticketIdFromDatabase } from './job-queue.js';
import { finish } from './jobs/finish.js';
import type { InvestigationDigest } from './investigation-digest.js';

it('normalizes PostgreSQL bigint ticket ids before returning a claimed job', async () => {
  const client = {
    query: vi.fn(async (sql: string) => ({ rows: sql.includes('SELECT job_id')
      ? [{ job_id: 'job-1', ticket_id: '3726', prev_status: 'queued', attempts: 0 }]
      : sql.includes('RETURNING attempts') ? [{ attempts: 1 }] : [] })),
    release: vi.fn(),
  };
  const job = await claimNextJob({ connect: async () => client } as any, 'worker-1');
  expect(job?.ticket_id).toBe(3726);
  expect(typeof job?.ticket_id).toBe('number');
  expect(client.query).toHaveBeenLastCalledWith('COMMIT');
});

it.each(['9007199254740992', '0', '-1', '1.5', '1e3', null, undefined])(
  'rejects unsafe or malformed database ticket id %s', value => {
    expect(() => ticketIdFromDatabase(value)).toThrow('Invalid ticket_id');
  },
);

it('rolls back when a claimed job has an unsafe ticket id', async () => {
  const client = {
    query: vi.fn(async (sql: string) => ({ rows: sql.includes('SELECT job_id')
      ? [{ job_id: 'job-1', ticket_id: '9007199254740992', prev_status: 'queued' }]
      : [] })),
    release: vi.fn(),
  };
  await expect(claimNextJob({ connect: async () => client } as any, 'worker-1'))
    .rejects.toThrow('Invalid ticket_id');
  expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
  expect(client.release).toHaveBeenCalledOnce();
});
it('commits expired-job cleanup even when no job can be claimed', async () => {
  const client = { query: vi.fn(async () => ({ rows: [] })), release: vi.fn() };
  const pool = { connect: vi.fn(async () => client) };
  expect(await claimNextJob(pool as any, 'test')).toBeNull();
  const queries = client.query.mock.calls.map(call => call[0]);
  expect(queries.slice(0, 4)).toEqual(['BEGIN', expect.stringContaining('lease_owner = NULL'), 'COMMIT', 'BEGIN']);
  expect(queries.at(-1)).toBe('COMMIT');
  expect(queries).not.toContain('ROLLBACK');
  expect(client.release).toHaveBeenCalledOnce();
});
it('rolls back expired-job cleanup if writing the run records fails', async () => {
  const client = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('INSERT INTO run_records')) throw new Error('run record unavailable');
      return { rows: sql.includes('RETURNING job_id') ? [{ job_id: 'expired-job' }] : [] };
    }),
    release: vi.fn(),
  };
  await expect(claimNextJob({ connect: async () => client } as any, 'test')).rejects.toThrow('run record unavailable');
  expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
    'BEGIN', expect.stringContaining('RETURNING job_id'), expect.stringContaining('INSERT INTO run_records'), 'ROLLBACK',
  ]);
  expect(client.release).toHaveBeenCalledOnce();
});

it('rolls back and releases the client when claiming fails', async () => {
  const client = { query: vi.fn().mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error('DB failure')).mockResolvedValue({ rows: [] }), release: vi.fn() };
  await expect(claimNextJob({ connect: async () => client } as any, 'test')).rejects.toThrow('DB failure');
  expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
  expect(client.release).toHaveBeenCalledOnce();
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('PostgreSQL customer message coverage', () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL?.replace(/^postgresql\+\w+:\/\//, 'postgresql://') });
  const ticketIds: number[] = [];
  const workerId = 'coverage-test';

  afterAll(async () => {
    try {
      await pool.query('DELETE FROM investigation_checkpoints WHERE ticket_id = ANY($1::bigint[])', [ticketIds]);
      await pool.query('DELETE FROM run_records WHERE ticket_id = ANY($1::bigint[])', [ticketIds]);
      await pool.query('DELETE FROM public_deliveries WHERE ticket_id = ANY($1::bigint[])', [ticketIds]);
      await pool.query('DELETE FROM case_jobs WHERE ticket_id = ANY($1::bigint[])', [ticketIds]);
      await pool.query('DELETE FROM ticket_states WHERE ticket_id = ANY($1::bigint[])', [ticketIds]);
      await pool.query('DELETE FROM events WHERE ticket_id = ANY($1::bigint[])', [ticketIds]);
    } finally {
      await pool.end();
    }
  });

  async function createTicket() {
    const ticketId = randomInt(10 ** 12, 10 ** 13);
    ticketIds.push(ticketId);
    await pool.query('INSERT INTO ticket_states(ticket_id) VALUES ($1)', [ticketId]);
    return ticketId;
  }

  async function addJob(ticketId: number, status: 'running' | 'queued', mention = false, jobId: string = randomUUID()) {
    await pool.query(`
      INSERT INTO events (event_id, ticket_id, occurred_at, source, customer_origin, event_type, payload)
      VALUES ($1, $2, NOW(), 'test', 'internal', 'test', '{}')
    `, [jobId, ticketId]);
    await pool.query(`
      INSERT INTO case_jobs (job_id, session_id, event_id, expected_event_id, ticket_id, generation, status,
          attempts, available_at, lease_owner, lease_expires_at, is_operator_mention, config_revision,
          root_model_config_id, child_model_config_ids, model_digest, skill_digest, tool_digest)
      VALUES ($1, $1, $1, $1, $2, 1, $3, 1, NOW(), $4, NOW() + interval '3 minutes', $5,
          'test', 'test', '[]', 'test', 'test', 'test')
    `, [jobId, ticketId, status, status === 'running' ? workerId : null, mention]);
    return { job_id: jobId, ticket_id: ticketId };
  }

  it('claimNextJob records a run for a job that exhausted its attempts', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    await pool.query("UPDATE case_jobs SET attempts = 3, lease_expires_at = NOW() - interval '1 minute' WHERE job_id = $1", [job.job_id]);
    await claimNextJob(pool, workerId, async () => new Date());
    const { rows } = await pool.query('SELECT session_id, generation, status, outcome FROM run_records WHERE job_id = $1', [job.job_id]);
    expect(rows).toEqual([{
      session_id: `pi-session-${job.job_id}`, generation: '1', status: 'failed',
      outcome: { status: 'failed', error: 'lease_expired_max_attempts_exceeded', final_reply: '', delivery: null },
    }]);
  });

  it('keeps a sent receipt on a job with a long id when a later attempt expires', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running', false, randomUUID().padEnd(255, 'x'));
    await finish(pool, { ...job, generation: 1, attempts: 1, lease_owner: workerId,
      event_id: job.job_id, expected_event_id: null, is_operator_mention: false,
    }, { status: 'completed', startedAt: new Date(), delivery: { status: 'sent' } });
    await pool.query("UPDATE case_jobs SET status = 'running', attempts = 3, lease_expires_at = NOW() WHERE job_id = $1", [job.job_id]);
    await claimNextJob(pool, workerId, async () => new Date());
    const result = await pool.query('SELECT session_id, status, outcome FROM run_records WHERE job_id = $1', [job.job_id]);
    expect(result.rows).toEqual([{ session_id: job.job_id, status: 'completed', outcome: expect.objectContaining({
      status: 'completed', error: null, delivery: { status: 'sent' },
    }) }]);
  });

  async function admitMessage(ticketId: number, cursor: string | null) {
    await pool.query(`
      WITH next_sequence AS (
        UPDATE ticket_states SET latest_customer_seq = latest_customer_seq + 1
        WHERE ticket_id = $2 RETURNING latest_customer_seq
      )
      INSERT INTO events (event_id, ticket_id, occurred_at, source, customer_origin, event_type, message_id, customer_seq, payload)
      SELECT $1, $2, NOW(), 'ingress', 'customer', 'ticket.updated', $3, latest_customer_seq, '{}'
      FROM next_sequence
    `, [randomUUID(), ticketId, cursor]);
  }

  async function state(ticketId: number) {
    return (await pool.query('SELECT * FROM ticket_states WHERE ticket_id = $1', [ticketId])).rows[0];
  }

  const successorOptions = { reason: 'new message', lease: { workerId, attempt: 1 } };

  async function queuedCustomers(ticketId: number) {
    return (await pool.query(
      "SELECT job_id FROM case_jobs WHERE ticket_id = $1 AND status = 'queued' AND NOT is_operator_mention", [ticketId],
    )).rows;
  }

  it('does not claim a successor while the interrupted job still has a pending public delivery', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'zendesk:pending');
    await pool.query(`
      INSERT INTO public_deliveries (job_id, ticket_id, delivery_id, status, messages, reply_body, started_at, next_check_at)
      VALUES ($1, $2, $3, 'pending', '[{"cursors":["zendesk:pending"]}]', 'Answer', NOW(), NOW() + interval '2 minutes')
    `, [source.job_id, ticketId, randomUUID()]);
    const successor = await ensureSuccessor(pool, source, { ...successorOptions, reason: 'processing_interrupted' });
    expect(successor).not.toBeNull();
    await pool.query("UPDATE case_jobs SET status = 'cancelled' WHERE job_id = $1", [source.job_id]);
    await pool.query('UPDATE case_jobs SET available_at = NOW() WHERE job_id = $1', [successor]);

    // Other suites enqueue jobs concurrently. Scope this claim session to our ticket.
    const claimPool = new pg.Pool({ connectionString: pool.options.connectionString, max: 1 });
    try {
      await claimPool.query(`CREATE TEMP VIEW case_jobs AS SELECT * FROM public.case_jobs WHERE ticket_id = ${ticketId}`);
      expect(await claimNextJob(claimPool, workerId)).toBeNull();
      await pool.query(`UPDATE public_deliveries SET status = 'sent', confirmed_at = NOW(),
        receipt = '{"message_id":"sent-reply"}', next_check_at = NULL WHERE job_id = $1`, [source.job_id]);
      expect(await claimNextJob(claimPool, workerId)).toMatchObject({ job_id: successor });
    } finally {
      await claimPool.end();
    }
  });

  it('pendingSuccessor finds the customer job that will run after a failed one', async () => {
    const ticketId = await createTicket();
    const failed = await addJob(ticketId, 'running');
    await pool.query("UPDATE case_jobs SET status = 'failed' WHERE job_id = $1", [failed.job_id]);
    expect(await pendingSuccessor(pool, failed)).toBeNull();
    await addJob(ticketId, 'queued', true);
    expect(await pendingSuccessor(pool, failed)).toBeNull();
    const queued = await addJob(ticketId, 'queued');
    expect(await pendingSuccessor(pool, failed)).toBe(queued.job_id);
    await pool.query("UPDATE case_jobs SET status = 'running' WHERE job_id = $1", [queued.job_id]);
    expect(await pendingSuccessor(pool, failed)).toBe(queued.job_id);
    await pool.query('UPDATE ticket_states SET human_cancelled_at = NOW() WHERE ticket_id = $1', [ticketId]);
    expect(await pendingSuccessor(pool, failed)).toBeNull();
    await pool.query('UPDATE ticket_states SET human_cancelled_at = NULL, generation = generation + 1 WHERE ticket_id = $1', [ticketId]);
    expect(await pendingSuccessor(pool, failed)).toBeNull();
  });

  it('ensureSuccessor queues a successor 10 seconds out for an unanswered message', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'zendesk:first');
    await admitMessage(ticketId, 'zendesk:second');
    const id = await ensureSuccessor(pool, source, successorOptions);
    const { rows } = await pool.query(
      `SELECT job.expected_event_id, job.config_revision, job.root_model_config_id, job.model_digest,
         job.available_at - NOW() BETWEEN interval '9 seconds' AND interval '11 seconds' AS delayed,
         event.event_id, event.customer_origin, event.payload
       FROM case_jobs AS job JOIN events AS event ON event.event_id = job.event_id
       WHERE job.job_id = $1`, [id],
    );
    expect(rows).toEqual([{ expected_event_id: 'zendesk:first', config_revision: 'test', root_model_config_id: 'test',
      model_digest: 'test', delayed: true, event_id: expect.stringMatching(/^requeue:/), customer_origin: 'internal',
      payload: { source_job_id: source.job_id, reason: successorOptions.reason } }]);
  });

  it('ensureSuccessor coalesces with a queued customer job instead of inserting a second one', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    const queued = await addJob(ticketId, 'queued');
    await pool.query('UPDATE case_jobs SET generation = 2 WHERE job_id = $1', [queued.job_id]);
    await admitMessage(ticketId, 'zendesk:pending');
    const before = (await pool.query('SELECT NOW() AS started')).rows[0].started;
    expect(await ensureSuccessor(pool, source, successorOptions)).toBe(queued.job_id);
    expect(await queuedCustomers(ticketId)).toEqual([{ job_id: queued.job_id }]);
    const { rows } = await pool.query("SELECT available_at >= $2::timestamptz + interval '10 seconds' AS delayed FROM case_jobs WHERE job_id = $1", [queued.job_id, before]);
    expect(rows[0].delayed).toBe(true);
  });

  it('coalesces if another writer takes the queued slot during successor insertion', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    const other = await addJob(ticketId, 'queued');
    await pool.query("UPDATE case_jobs SET status = 'cancelled' WHERE job_id = $1", [other.job_id]);
    await admitMessage(ticketId, 'zendesk:pending');

    const client = await pool.connect();
    const query = client.query.bind(client);
    const intercepted = vi.spyOn(client, 'query').mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO case_jobs')) {
        await pool.query("UPDATE case_jobs SET status = 'queued' WHERE job_id = $1", [other.job_id]);
      }
      return query(sql, params);
    });
    try {
      const connection = { connect: async () => client } as unknown as pg.Pool;
      expect(await ensureSuccessor(connection, source, successorOptions)).toBe(other.job_id);
    } finally {
      intercepted.mockRestore();
    }
    expect(await queuedCustomers(ticketId)).toEqual([{ job_id: other.job_id }]);
    const events = await pool.query("SELECT event_id FROM events WHERE ticket_id = $1 AND event_type = 'requeue_after_interception'", [ticketId]);
    expect(events.rows).toEqual([]);
  });

  it('ensureSuccessor records observed messages and queues for them', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    const id = await ensureSuccessor(pool, source, { ...successorOptions, observed: [{ cursors: [] }, { cursors: ['zendesk:observed'] }] });
    expect(await queuedCustomers(ticketId)).toEqual([{ job_id: id }]);
    expect((await pool.query("SELECT message_id FROM events WHERE ticket_id = $1 AND event_type = 'customer.observed'", [ticketId])).rows)
      .toEqual([{ message_id: 'zendesk:observed' }]);
  });

  it('ensureSuccessor queues nothing when every message is answered', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'zendesk:answered');
    await recordStaffCoverage(pool, ticketId, ['zendesk:answered']);
    expect(await ensureSuccessor(pool, source, { ...successorOptions, observed: [{ cursors: ['zendesk:answered'] }] })).toBeNull();
    expect(await queuedCustomers(ticketId)).toEqual([]);
  });

  it('ensureSuccessor queues nothing after a takeover', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'zendesk:pending');
    await pool.query('UPDATE ticket_states SET human_cancelled_at = NOW() WHERE ticket_id = $1', [ticketId]);
    expect(await ensureSuccessor(pool, source, { ...successorOptions, observed: [{ cursors: ['zendesk:late'] }] })).toBeNull();
    expect(await queuedCustomers(ticketId)).toEqual([]);
    expect((await state(ticketId)).latest_customer_seq).toBe('1');
  });

  it('ensureSuccessor with a lease queues nothing once the source job lost it', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    await pool.query("UPDATE case_jobs SET lease_owner = 'new-owner' WHERE job_id = $1", [source.job_id]);
    expect(await ensureSuccessor(pool, source, { ...successorOptions, observed: [{ cursors: ['zendesk:late'] }] })).toBeNull();
    expect(await queuedCustomers(ticketId)).toEqual([]);
    expect((await state(ticketId)).latest_customer_seq).toBe('0');
  });

  it('ensureSuccessor ignores the source job itself when looking for active jobs', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    await admitMessage(ticketId, null);
    const first = await ensureSuccessor(pool, source, successorOptions);
    await pool.query("UPDATE case_jobs SET status = 'cancelled' WHERE job_id = $1", [first]);
    const second = await ensureSuccessor(pool, source, successorOptions);
    const { rows } = await pool.query('SELECT event_id, expected_event_id FROM case_jobs WHERE job_id = ANY($1)', [[first, second]]);
    expect(rows).toHaveLength(2);
    expect(rows[0].event_id).not.toBe(rows[1].event_id);
    for (const row of rows) expect(row.expected_event_id).toBe(row.event_id);
  });

  it('ensureSuccessor queues nothing while another customer job is running', async () => {
    const ticketId = await createTicket();
    const source = await addJob(ticketId, 'running');
    await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'zendesk:pending');
    expect(await ensureSuccessor(pool, source, successorOptions)).toBeNull();
    expect(await queuedCustomers(ticketId)).toEqual([]);
  });

  it('rolls back observed messages when the source job for a new successor is missing', async () => {
    const ticketId = await createTicket();
    const missing = { job_id: randomUUID(), ticket_id: ticketId };
    await expect(ensureSuccessor(pool, missing, { reason: 'gone', observed: [{ cursors: ['zendesk:pending'] }] })).rejects.toThrow();
    expect((await state(ticketId)).latest_customer_seq).toBe('0');
    expect(await queuedCustomers(ticketId)).toEqual([]);
  });

  it('keeps a job claimable after repeated delays in Zendesk history visibility', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    await pool.query("UPDATE case_jobs SET attempts=3, created_at=NOW()-interval '2 minutes' WHERE job_id=$1", [job.job_id]);
    expect(await deferUnconfirmedConversation(pool, job, workerId, 3)).toBe(true);
    const { rows } = await pool.query('SELECT status, lease_owner, attempts, available_at > NOW() AS delayed FROM case_jobs WHERE job_id=$1', [job.job_id]);
    expect(rows[0]).toMatchObject({ status: 'queued', lease_owner: null, attempts: 2, delayed: true });
  });

  it('records staff coverage only for messages the worker observed before the staff reply', async () => {
    const ticketId = await createTicket();
    await admitMessage(ticketId, 'messaging:first');
    await admitMessage(ticketId, 'messaging:second');
    await recordStaffCoverage(pool, ticketId, ['messaging:first']);
    expect(await state(ticketId)).toMatchObject({ latest_customer_seq: '2', answered_customer_seq: '1', answered_by_job_id: null });
    expect((await loadCustomerCoverage(pool, ticketId)).pendingCursors).toEqual(new Set(['messaging:second']));
  });

  it('leaves a concurrent newer webhook pending after a confirmed send and preserves an operator job', async () => {
    const ticketId = await createTicket();
    await admitMessage(ticketId, 'messaging:read');
    const running = await addJob(ticketId, 'running');
    const mention = await addJob(ticketId, 'queued', true);
    const result = await deliverWithCustomerCoverage(pool, {
      job: running, workerId, attempt: 1, startingSeq: 1n, reply: 'First answer',
      messages: [{ cursors: ['messaging:read', 'zendesk:history-read-id'] }],
    }, async deliveryId => {
      const { rows } = await pool.query('SELECT * FROM public_deliveries WHERE delivery_id = $1', [deliveryId]);
      expect(rows[0]).toMatchObject({ status: 'pending', reply_body: 'First answer' });
      await admitMessage(ticketId, 'messaging:after-read');
      return { ok: true, status: 'sent', ticket_id: ticketId };
    });
    expect(result.outcome).toBe('delivered');
    expect(await state(ticketId)).toMatchObject({ latest_customer_seq: '2', answered_customer_seq: '1', answered_by_job_id: running.job_id });
    const coverage = await loadCustomerCoverage(pool, ticketId);
    expect(coverage.pending).toEqual([{ seq: 2n, cursor: 'messaging:after-read' }]);
    expect(coverage.coveredCursors).toEqual(new Set(['messaging:read', 'zendesk:history-read-id']));
    expect(await queuedCustomers(ticketId)).toHaveLength(1);
    expect((await pool.query('SELECT status FROM case_jobs WHERE job_id = $1', [mention.job_id])).rows[0].status).toBe('queued');
  });

  it('writes the pending permit in a single transaction before calling the relay', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'messaging:read');
    const connect = vi.fn(() => pool.connect());
    const result = await deliverWithCustomerCoverage({ connect } as unknown as pg.Pool, {
      job, workerId, attempt: 1, startingSeq: 1n, reply: 'Answer', messages: [{ cursors: ['messaging:read'] }],
    }, async deliveryId => {
      expect.soft(connect).toHaveBeenCalledTimes(1);
      const { rows } = await pool.query(`SELECT status, started_at,
          next_check_at - started_at BETWEEN interval '119 seconds' AND interval '121 seconds' AS due_in_two_minutes
        FROM public_deliveries WHERE job_id = $1 AND delivery_id = $2`, [job.job_id, deliveryId]);
      expect(rows[0]).toEqual({ status: 'pending', started_at: expect.any(Date), due_in_two_minutes: true });
      return { ok: true, status: 'sent', ticket_id: ticketId };
    });
    expect(result.outcome).toBe('delivered');
  });

  it('reuses a stale reserved permit of the same job and keeps its delivery id', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'messaging:read');
    const deliveryId = randomUUID();
    await pool.query(`INSERT INTO public_deliveries (job_id, ticket_id, delivery_id, status, messages, reply_body)
      VALUES ($1, $2, $3, 'reserved', '[]', 'Old answer')`, [job.job_id, ticketId, deliveryId]);
    const messages = [{ cursors: ['messaging:read'] }];
    const result = await deliverWithCustomerCoverage(pool, {
      job, workerId, attempt: 1, startingSeq: 1n, reply: 'Current answer', messages,
    }, async (id, reply) => {
      expect([id, reply]).toEqual([deliveryId, 'Current answer']);
      const { rows } = await pool.query(`SELECT delivery_id, status, messages, reply_body, started_at, next_check_at
        FROM public_deliveries WHERE job_id = $1`, [job.job_id]);
      expect(rows).toEqual([{ delivery_id: deliveryId, status: 'pending', messages, reply_body: reply,
        started_at: expect.any(Date), next_check_at: expect.any(Date) }]);
      return { ok: true, status: 'sent', ticket_id: ticketId };
    });
    expect(result).toMatchObject({ outcome: 'delivered', deliveryId });
  });

  it('never answers past a known earlier message missing from the draft', async () => {
    // A and B were admitted and coalesced; history shows only B. A lower
    // sequence than the read boundary must still block the reply.
    const ticketId = await createTicket();
    await admitMessage(ticketId, 'messaging:unconfirmed-first');
    await admitMessage(ticketId, 'messaging:known-second');
    const running = await addJob(ticketId, 'running');
    const send = vi.fn(async () => ({ ok: true, status: 'sent', ticket_id: ticketId }));
    const opts = { job: running, workerId, attempt: 1, reply: 'Second answer', messages: [{ cursors: ['messaging:known-second'] }] };
    expect(await deliverWithCustomerCoverage(pool, { ...opts, startingSeq: 0n }, send)).toEqual({ outcome: 'new_customer_message' });
    expect(await deliverWithCustomerCoverage(pool, { ...opts, startingSeq: 2n }, send)).toEqual({ outcome: 'new_customer_message' });
    expect(send).not.toHaveBeenCalled();

    expect((await loadCustomerCoverage(pool, ticketId)).pendingCursors)
      .toEqual(new Set(['messaging:unconfirmed-first', 'messaging:known-second']));
  });

  it('bounds identity-less admissions by the read boundary only', async () => {
    const ticketId = await createTicket();
    await admitMessage(ticketId, 'messaging:read');
    await pool.query(`WITH next AS (UPDATE ticket_states SET latest_customer_seq = latest_customer_seq + 1 WHERE ticket_id = $2
      RETURNING latest_customer_seq) INSERT INTO events (event_id, ticket_id, occurred_at, source, customer_origin, event_type, customer_seq, payload)
      SELECT $1, $2, NOW(), 'ingress', 'customer', 'ticket.updated', latest_customer_seq, '{}' FROM next`, [randomUUID(), ticketId]);
    const running = await addJob(ticketId, 'running');
    const send = vi.fn(async () => ({ ok: true, status: 'sent', ticket_id: ticketId }));
    const opts = { job: running, workerId, attempt: 1, reply: 'Answer', messages: [{ cursors: ['messaging:read'] }] };
    expect(await deliverWithCustomerCoverage(pool, { ...opts, startingSeq: 1n }, send)).toEqual({ outcome: 'new_customer_message' });
    expect((await deliverWithCustomerCoverage(pool, { ...opts, startingSeq: 2n }, send)).outcome).toBe('delivered');
  });

  it('checks handoff before writing the delivery permit', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'messaging:read');
    const opts = { job, workerId, attempt: 1, startingSeq: 1n, reply: 'First answer',
      messages: [{ cursors: ['messaging:read'] }] };
    await pool.query('UPDATE ticket_states SET human_cancelled_at = NOW() WHERE ticket_id = $1', [ticketId]);
    const send = vi.fn(async () => ({ ok: true, status: 'sent', ticket_id: ticketId }));
    expect(await deliverWithCustomerCoverage(pool, opts, send)).toEqual({ outcome: 'superseded' });
    expect(send).not.toHaveBeenCalled();
    expect((await pool.query('SELECT delivery_id FROM public_deliveries WHERE ticket_id = $1', [ticketId])).rows).toEqual([]);
  });

  it('dispatches only the snapshot held by the pending permit', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    const competitor = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'messaging:read');
    const opts = { job, workerId, attempt: 1, startingSeq: 1n, reply: 'Original answer',
      messages: [{ cursors: ['messaging:read'] }] };
    const competingSend = vi.fn(async () => ({ ok: true, status: 'sent', ticket_id: ticketId }));
    const result = await deliverWithCustomerCoverage(pool, opts, async (deliveryId, reply) => {
      expect(reply).toBe(opts.reply);
      await admitMessage(ticketId, 'messaging:follow-up');
      const competingDraft = { ...opts, job: competitor, reply: 'Another answer', startingSeq: 2n,
        messages: [...opts.messages, { cursors: ['messaging:follow-up'] }] };
      expect(await deliverWithCustomerCoverage(pool, competingDraft, competingSend)).toEqual({ outcome: 'blocked', deliveryId });
      const { rows } = await pool.query(`SELECT job_id, status, messages, reply_body FROM public_deliveries
        WHERE ticket_id = $1`, [ticketId]);
      expect(rows).toEqual([{ job_id: job.job_id, status: 'pending', messages: opts.messages, reply_body: opts.reply }]);
      return { ok: true, status: 'sent', ticket_id: ticketId };
    });
    expect(result.outcome).toBe('delivered');
    expect(competingSend).not.toHaveBeenCalled();
    expect((await loadCustomerCoverage(pool, ticketId)).pendingCursors).toEqual(new Set(['messaging:follow-up']));
  });

  it('allows handoff while a started HTTP call is pending and preserves cancellation after confirmation', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'messaging:read');
    const abort = new AbortController();
    const result = await deliverWithCustomerCoverage(pool, {
      job, workerId, attempt: 1, startingSeq: 1n, reply: 'First answer', signal: abort.signal,
      messages: [{ cursors: ['messaging:read'] }],
    }, async () => {
      await pool.query('UPDATE ticket_states SET human_cancelled_at = NOW(), generation = 2 WHERE ticket_id = $1', [ticketId]);
      await pool.query("UPDATE case_jobs SET status = 'cancelled', dead_letter_reason = 'human_takeover' WHERE job_id = $1", [job.job_id]);
      abort.abort();
      return { ok: true, status: 'sent', ticket_id: ticketId };
    });
    expect(result).toMatchObject({ outcome: 'delivered', jobStatus: 'cancelled' });
    expect((await pool.query('SELECT status, dead_letter_reason FROM case_jobs WHERE job_id = $1', [job.job_id])).rows[0])
      .toEqual({ status: 'cancelled', dead_letter_reason: 'human_takeover' });
    expect(await state(ticketId)).toMatchObject({ generation: '2', answered_customer_seq: '1' });
  });

  it('fences an ambiguous send through lease expiry and retry, then reconciles only its reserved cursors', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    await admitMessage(ticketId, 'messaging:read');
    const opts = { job, workerId, attempt: 1, startingSeq: 1n, reply: 'Answer',
      messages: [{ cursors: ['messaging:read', 'zendesk:history-read'] }] };
    const send = vi.fn(async () => { throw new Error('Socket reset after relay submission'); });
    const result = await deliverWithCustomerCoverage(pool, opts, send);
    expect(result.outcome).toBe('uncertain');
    expect(await state(ticketId)).toMatchObject({ answered_customer_seq: '0' });
    const check = await claimPublicDeliveryCheck(pool);
    expect(check).toMatchObject({ job_id: job.job_id, last_error: 'browser_relay_confirmation_missing' });
    expect(await claimPublicDeliveryCheck(pool)).toBeNull();

    // Incidents must remain fenced even if the historical admin retry SQL is used.
    await pool.query(`UPDATE case_jobs SET status = 'running', attempts = 3,
      lease_expires_at = NOW() - interval '10 minutes' WHERE job_id = $1`, [job.job_id]);
    expect((await claimNextJob(pool, 'other-worker'))?.job_id).not.toBe(job.job_id);
    expect((await pool.query('SELECT status FROM case_jobs WHERE job_id = $1', [job.job_id])).rows[0].status).toBe('running');
    await pool.query("UPDATE case_jobs SET status = 'queued' WHERE job_id = $1", [job.job_id]);
    expect((await claimNextJob(pool, 'other-worker'))?.job_id).not.toBe(job.job_id);
    await pool.query("UPDATE case_jobs SET status = 'failed' WHERE job_id = $1", [job.job_id]);
    await admitMessage(ticketId, 'messaging:new-follow-up');
    const successor = await addJob(ticketId, 'queued');
    expect((await claimNextJob(pool, 'other-worker'))?.job_id).not.toBe(successor.job_id);

    const evidence = { source: 'zendesk-conversation', message_id: 'positive-proof' } as const;
    await expect(confirmPublicDelivery(pool, check!, evidence)).resolves.toBe('completed');
    await expect(confirmPublicDelivery(pool, check!, evidence)).resolves.toBe('completed');
    expect(send).toHaveBeenCalledOnce();
    expect(await state(ticketId)).toMatchObject({ answered_customer_seq: '1', latest_customer_seq: '2' });
    expect((await loadCustomerCoverage(pool, ticketId)).pendingCursors).toEqual(new Set(['messaging:new-follow-up']));
    expect((await pool.query('SELECT outcome FROM run_records WHERE job_id = $1', [job.job_id])).rows[0].outcome.delivery)
      .toMatchObject({ status: 'sent', ...evidence });
  });

  it('coalesces concurrent requeues, records each observed identity, and retains the operator job', async () => {
    const ticketId = await createTicket();
    const running = await addJob(ticketId, 'running');
    const mention = await addJob(ticketId, 'queued', true);
    const results = await Promise.all(['a', 'b'].map(id => ensureSuccessor(pool, running, {
      ...successorOptions, observed: [{ cursors: [`messaging:${id}`] }],
    })));
    expect(results[0]).toBeTruthy();
    expect(results[0]).toBe(results[1]);
    expect(results[0]).not.toBe(mention.job_id);
    expect(await queuedCustomers(ticketId)).toEqual([{ job_id: results[0] }]);
    expect((await loadCustomerCoverage(pool, ticketId)).pendingCursors).toEqual(new Set(['messaging:a', 'messaging:b']));
  });

  const digest = (label: string): InvestigationDigest => ({ version: 1, capturedAt: new Date().toISOString(), messages: ['messaging:a'],
    checks: [{ id: label, question: 'q', source: 'dify-docs', kind: 'document', status: 'pending' }], observations: [] });
  const checkpointLabel = async (ticketId: number) => (await loadInvestigationCheckpoint(pool, ticketId))?.checks[0]?.id;

  it('stores investigation checkpoints only for the lease holder of a public job, newest first', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    const save = (sequence: number, label: string, overrides: Partial<{ workerId: string; attempt: number }> = {}) =>
      saveInvestigationCheckpoint(pool, { job, workerId, attempt: 1, sequence, digest: digest(label), ...overrides });
    expect(await checkpointLabel(ticketId)).toBeUndefined();
    expect(await save(1, 'first')).toBe(true);
    expect(await save(3, 'third')).toBe(true);
    // A delayed write from an earlier turn of the same attempt is ignored.
    expect(await save(2, 'second')).toBe(false);
    expect(await save(4, 'stale-owner', { workerId: 'someone-else' })).toBe(false);
    expect(await checkpointLabel(ticketId)).toBe('third');
    // A reclaimed attempt supersedes every write of the earlier attempt.
    await pool.query('UPDATE case_jobs SET attempts = 2 WHERE job_id = $1', [job.job_id]);
    expect(await save(5, 'old-attempt')).toBe(false);
    expect(await save(1, 'second-attempt', { attempt: 2 })).toBe(true);
    expect(await checkpointLabel(ticketId)).toBe('second-attempt');
    // A deferral can reuse the same attempt count with a new lease and turn counter.
    await pool.query('UPDATE case_jobs SET lease_owner = $2 WHERE job_id = $1', [job.job_id, 'new-lease']);
    expect(await save(1, 'resumed-lease', { workerId: 'new-lease', attempt: 2 })).toBe(true);
    expect(await save(9, 'expired-lease', { attempt: 2 })).toBe(false);
    const mention = await addJob(ticketId, 'running', true);
    expect(await saveInvestigationCheckpoint(pool, { job: mention, workerId, attempt: 1, sequence: 9, digest: digest('mention') })).toBe(false);
    expect(await checkpointLabel(ticketId)).toBe('resumed-lease');
    // Another ticket sees nothing.
    expect(await checkpointLabel(await createTicket())).toBeUndefined();
  });

  it('never restores a checkpoint across a generation, a takeover or a resume boundary', async () => {
    const ticketId = await createTicket();
    const job = await addJob(ticketId, 'running');
    expect(await saveInvestigationCheckpoint(pool, { job, workerId, attempt: 1, sequence: 1, digest: digest('gen-1') })).toBe(true);
    await pool.query('UPDATE ticket_states SET human_cancelled_at = NOW() WHERE ticket_id = $1', [ticketId]);
    expect(await checkpointLabel(ticketId)).toBeUndefined();
    expect(await saveInvestigationCheckpoint(pool, { job, workerId, attempt: 1, sequence: 2, digest: digest('during-takeover') })).toBe(false);
    await pool.query('UPDATE ticket_states SET human_cancelled_at = NULL, human_resumed_at = NOW() WHERE ticket_id = $1', [ticketId]);
    expect(await checkpointLabel(ticketId)).toBeUndefined();
    await pool.query('UPDATE ticket_states SET human_resumed_at = NULL, generation = 2 WHERE ticket_id = $1', [ticketId]);
    expect(await checkpointLabel(ticketId)).toBeUndefined();
    // The generation-1 job can no longer write; a generation-2 job replaces the old row.
    expect(await saveInvestigationCheckpoint(pool, { job, workerId, attempt: 1, sequence: 3, digest: digest('stale-generation') })).toBe(false);
    const next = await addJob(ticketId, 'running');
    await pool.query('UPDATE case_jobs SET generation = 2 WHERE job_id = $1', [next.job_id]);
    expect(await saveInvestigationCheckpoint(pool, { job: next, workerId, attempt: 1, sequence: 1, digest: digest('gen-2') })).toBe(true);
    expect(await checkpointLabel(ticketId)).toBe('gen-2');
    expect((await pool.query('SELECT generation FROM investigation_checkpoints WHERE ticket_id = $1', [ticketId])).rows).toEqual([{ generation: '2' }]);
  });

  it('allows only one concurrent claim for a ticket with customer and operator jobs ready', async () => {
    const ticketId = await createTicket();
    const customer = await addJob(ticketId, 'queued');
    const mention = await addJob(ticketId, 'queued', true);
    await pool.query(`UPDATE case_jobs SET available_at = NOW() - interval '1 day' WHERE ticket_id = $1`, [ticketId]);
    const claims = await Promise.all([claimNextJob(pool, workerId), claimNextJob(pool, workerId)]);
    const forTicket = claims.filter(job => job?.ticket_id === ticketId);
    expect(forTicket).toHaveLength(1);
    const statuses = (await pool.query(`SELECT job_id, status FROM case_jobs WHERE ticket_id = $1`, [ticketId])).rows;
    expect(statuses).toEqual(expect.arrayContaining([
      { job_id: forTicket[0].job_id, status: 'running' },
      { job_id: (forTicket[0].job_id === customer.job_id ? mention : customer).job_id, status: 'queued' },
    ]));
  });
});
