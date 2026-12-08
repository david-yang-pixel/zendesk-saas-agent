import { afterEach, expect, it, vi } from 'vitest';
import {
  findPublicDeliveryEvidence,
  prepareBrowserRelay,
  releaseBrowserRelayPrepare,
  sendBrowserRelay,
} from './relay.js';

function stubRelay() {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, status: 'sent', ticket_id: 1 }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  return () => fetchMock.mock.calls[0] as unknown as [string, RequestInit];
}

afterEach(() => vi.unstubAllGlobals());

it('passes the caller abort signal to the relay request', async () => {
  const lastCall = stubRelay();
  const signal = AbortSignal.timeout(60_000);
  await sendBrowserRelay('https://relay.example/', 'key', 1, 'hello', { signal });
  const [url, init] = lastCall();
  expect(url).toBe('https://relay.example/send');
  expect(init.signal).toBe(signal);
});

it('keeps the ordinary payload unchanged and opts out of the footer only when asked', async () => {
  let lastCall = stubRelay();
  await sendBrowserRelay('https://relay.example', 'key', 1, 'hello');
  expect(JSON.parse(String(lastCall()[1].body))).toEqual({ ticket_id: 1, body: 'hello' });

  lastCall = stubRelay();
  await sendBrowserRelay('https://relay.example', 'key', 1, 'hello', { appendFooter: false });
  expect(JSON.parse(String(lastCall()[1].body))).toEqual({ ticket_id: 1, body: 'hello', append_footer: false });
});

it.each([
  { ok: true, status: 'sent', ticket_id: 19 },
  { ok: true, status: 'sent' },
  { ok: 'true', status: 'sent', ticket_id: 1 },
  { ok: true, status: 'queued', ticket_id: 1 },
])('rejects a relay response without a matching positive receipt %o', async response => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(response)));
  await expect(sendBrowserRelay('https://relay.example', 'key', 1, 'hello')).rejects.toThrow('did not confirm');
});

it('recognizes only fresh public staff history carrying the exact invisible marker', async () => {
  const lastCall = stubRelay();
  const id = '12345678-5678-4678-a678-123456789abc';
  const started = new Date('2026-09-01T00:00:00Z');
  await sendBrowserRelay('https://relay.example', 'key', 1, 'hello', { deliveryId: id });
  const [, init] = lastCall();
  const payload = JSON.parse(String(init.body));
  expect(init.redirect).toBe('error');
  expect(Object.keys(payload)).toEqual(['ticket_id', 'body']);
  expect(payload.body.replace(/[\u200b\u200c\u2063]/g, '')).toBe('hello');
  expect(payload.body).not.toContain(id);
  const event = { id: 'verified', created_at: '2026-09-01T00:00:01Z', public: true,
    author: { type: 'agent' }, content: { text: payload.body } };
  expect(findPublicDeliveryEvidence([event], id, started)).toEqual({ source: 'zendesk-conversation', message_id: 'verified' });
  expect(findPublicDeliveryEvidence([
    { ...event, author: { type: 'end-user', display_name: 'Support Agent' } },
    { ...event, metadata: { is_public: false } },
    { ...event, public: undefined },
    { ...event, created_at: '2026-08-01T00:00:00Z' },
    { ...event, content: { text: 'hello' } },
  ], id, started)).toBeNull();
  expect(findPublicDeliveryEvidence([event], '12345678-5678-4678-a678-123456789abd', started)).toBeNull();
});

it('prewarms a ticket page via POST /prepare and cleans up its timeout timer', async () => {
  vi.useFakeTimers();
  try {
    const fetchMock = vi.fn(async () => Response.json({
      ok: true,
      ticket_id: 5868,
      status: 'prepared',
      reused_page: false,
      timings: { total_ms: 4200 },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await prepareBrowserRelay('https://relay.example/', 'secret-key', 5868);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://relay.example/prepare');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      'Authorization': 'Bearer secret-key',
    });
    expect(JSON.parse(String(init.body))).toEqual({ ticket_id: 5868 });
    expect(result).toMatchObject({ ok: true, ticket_id: 5868, status: 'prepared' });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('treats HTTP 404/405 from an older relay as unsupported without throwing', async () => {
  for (const status of [404, 405]) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not Found', { status })));
    await expect(prepareBrowserRelay('https://relay.example', 'secret-key', 5868)).resolves.toMatchObject({
      ok: false,
      ticket_id: 5868,
      status: 'unsupported',
      error: `http_${status}`,
    });
    await expect(releaseBrowserRelayPrepare('https://relay.example', 'secret-key', 5868)).resolves.toEqual({
      ok: false,
      ticket_id: 5868,
      released: false,
    });
  }
});

it('releases a prewarmed ticket tab via DELETE /prepare/{ticket_id} and cleans up timers', async () => {
  vi.useFakeTimers();
  try {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, ticket_id: 5868, released: true }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await releaseBrowserRelayPrepare('https://relay.example/', 'secret-key', 5868);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://relay.example/prepare/5868');
    expect(init.method).toBe('DELETE');
    expect(init.redirect).toBe('error');
    expect(init.headers).toEqual({ Authorization: 'Bearer secret-key' });
    expect(result).toEqual({ ok: true, ticket_id: 5868, released: true });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('propagates caller abort to prepareBrowserRelay and throws on server error', async () => {
  const controller = new AbortController();
  let seenSignal: AbortSignal | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    seenSignal = init.signal ?? undefined;
    controller.abort();
    throw new DOMException('Aborted', 'AbortError');
  }));
  await expect(prepareBrowserRelay('https://relay.example', 'secret-key', 5868, { signal: controller.signal })).rejects.toThrow('Aborted');
  expect(seenSignal?.aborted).toBe(true);

  vi.stubGlobal('fetch', vi.fn(async () => new Response('Internal error', { status: 500 })));
  await expect(prepareBrowserRelay('https://relay.example', 'secret-key', 5868)).rejects.toThrow('HTTP 500');
  await expect(releaseBrowserRelayPrepare('https://relay.example', 'secret-key', 5868)).rejects.toThrow('HTTP 500');
});
