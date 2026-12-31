import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConversation } from './conversation.js';
import { readTicketMetadata } from './ticket-context.js';
import { createOpenConnectorServiceConfig, parseOpenConnectorResult, callOpenConnectorTool } from './openconnector.js';

function reply(payload: unknown, structured = false): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: structured
    ? { structuredContent: payload }
    : { content: [{ type: 'text', text: JSON.stringify(payload) }] } }));
}
const config = () => createOpenConnectorServiceConfig('https://connector.test/mcp', 'test');
const guide = () => reply({ ok: true, data: { capability: { operationType: 'read', policy: { allowed: true } } } });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('conversation read recovery', () => {
  it('uses the complete per-request MCP envelope instead of the legacy SSE route', async () => {
    const fetcher = vi.fn(async () => reply({ ok: true, data: [] }));
    vi.stubGlobal('fetch', fetcher);
    await callOpenConnectorTool(config(), 'list_connections', { service: 'zendesk' });
    const request = fetcher.mock.calls[0][1];
    expect(request.headers).toMatchObject({ 'MCP-Protocol-Version': '2026-07-28', 'MCP-Method': 'tools/call', 'MCP-Name': 'list_connections' });
    expect(JSON.parse(request.body).params._meta).toEqual({
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    });
  });
  it('loads ticket metadata with a live read check and flat Zendesk input', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(guide()).mockResolvedValueOnce(reply({
      ok: true, data: { success: true, data: { ticket: { id: 6246, subject: 'Example', status: 'open', assignee_id: null } } },
    }, true));
    vi.stubGlobal('fetch', fetcher);
    expect((await readTicketMetadata(6246, config())).subject).toBe('Example');
    const target = { actionId: 'zendesk_mcp.get_ticket', connectionName: 'default' };
    expect(fetcher.mock.calls.map(([, request]) => JSON.parse(request.body).params)).toMatchObject([
      { name: 'get_action_guide', arguments: target },
      { name: 'execute_action', arguments: { ...target, input: { ticket_id: 6246, force_refresh: true } } },
    ]);
  });

  it.each([{ operationType: 'write' }, { operationType: 'read', policy: { allowed: false } }])(
    'stops before execution on an unsafe or denied conversation guide', async capability => {
      const fetcher = vi.fn().mockResolvedValueOnce(reply({ ok: true, data: { capability } }));
      vi.stubGlobal('fetch', fetcher);
      await expect(loadConversation(6246, config())).rejects.toThrow(/only read actions|denied/);
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it('recovers empty preflight and empty read responses without losing pagination', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(''))
      .mockResolvedValueOnce(guide())
      .mockResolvedValueOnce(new Response(''))
      .mockResolvedValueOnce(reply({ ok: true, data: { success: true, data: { events: [{ id: 1 }], meta: { has_more: true, after_cursor: 'next' } } } }, true))
      .mockResolvedValueOnce(guide())
      .mockResolvedValueOnce(reply({ success: true, data: { events: [{ id: 2 }], meta: { has_more: false } } }));
    vi.stubGlobal('fetch', fetcher);
    const pending = loadConversation(3726, config());
    const assertion = expect(pending).resolves.toEqual([{ id: 1 }, { id: 2 }]);
    await vi.runAllTimersAsync();
    await assertion;
    const calls = fetcher.mock.calls.map(([, request]) => JSON.parse(request.body).params);
    expect(calls.map(call => call.name)).toEqual([
      'get_action_guide', 'get_action_guide', 'execute_action', 'execute_action', 'get_action_guide', 'execute_action',
    ]);
    expect(calls[5].arguments).toEqual({
      actionId: 'zendesk_mcp.get_ticket_conversation_log', connectionName: 'default',
      input: { ticket_id: 3726, force_refresh: true, conversation_page_size: 25, conversation_after: 'next' },
    });
  });

  it.each([undefined, 'same'])('refuses missing/repeated next cursor %s', async cursor => {
    vi.stubGlobal('fetch', vi.fn(async (_, request) =>
      JSON.parse(request.body).params.name === 'get_action_guide' ? guide() :
        reply({ success: true, data: { events: [], meta: { has_more: true, after_cursor: cursor } } })));
    await expect(loadConversation(3726, config())).rejects.toThrow(/missing or repeated cursor/);
  });

  it('rejects a failed Zendesk response inside a successful connector call', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(guide()).mockResolvedValueOnce(
      reply({ ok: true, data: { success: false, error: { message: 'conversation inaccessible' } } }),
    ));
    await expect(loadConversation(6246, config())).rejects.toThrow('conversation inaccessible');
  });

  it('surfaces upstream tool failure instead of calling it invalid conversation', () => {
    expect(() => parseOpenConnectorResult({ isError: true, structuredContent: { ok: false, error: { message: 'upstream unavailable' } } })).toThrow('upstream unavailable');
  });

  it('stops after three empty responses', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => new Response(''));
    vi.stubGlobal('fetch', fetcher);
    const assertion = expect(callOpenConnectorTool(config(), 'list_connections', { service: 'zendesk' })).rejects.toThrow('empty response');
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('does not retry unauthorized requests', async () => {
    const fetcher = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(callOpenConnectorTool(config(), 'list_connections', { service: 'zendesk' })).rejects.toThrow('401');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not retry a Cloudflare resource limit explicitly marked non-retryable', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error_code: 1102, retryable: false }), { status: 503 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(callOpenConnectorTool(config(), 'list_connections', { service: 'zendesk' })).rejects.toThrow('1102');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not call upstream after cancellation', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(callOpenConnectorTool(config(), 'list_connections', { service: 'zendesk' }, AbortSignal.abort())).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
