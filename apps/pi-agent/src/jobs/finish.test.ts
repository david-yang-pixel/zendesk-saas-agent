import { expect, it, vi } from 'vitest';
import { finish } from './finish.js';
import type { ClaimedJob } from './types.js';

const job: ClaimedJob = {
  job_id: 'job', ticket_id: 42, generation: 1, attempts: 2, lease_owner: 'worker',
  event_id: 'event', expected_event_id: null, is_operator_mention: false,
};

it('writes the run record before ending the leased job', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  await finish({ query }, job, { status: 'cancelled', startedAt: new Date(), reason: 'customer_message_already_answered' });
  expect(query).toHaveBeenCalledTimes(2);
  expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('INSERT INTO run_records'), expect.any(Array));
  expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('UPDATE case_jobs'),
    ['job', 'worker', 2, 'cancelled', 'customer_message_already_answered']);
});

it('keeps the job open if writing its run record fails', async () => {
  const query = vi.fn().mockRejectedValueOnce(new Error('write failed'));
  await expect(finish({ query }, job, { status: 'completed', startedAt: new Date() })).rejects.toThrow('write failed');
  expect(query).toHaveBeenCalledTimes(1);
});
