import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertDbGatewaySqlHasClosedStrings,
  callOpenConnectorTool,
  createOpenConnectorServiceConfig,
  describeReadToolDirectory,
  discoverOpenConnectorTools,
  inferOpenConnectorService,
  refreshReadToolDirectory,
  startReadToolDirectoryRefresh,
  validateOpenConnectorControlCall,
} from './openconnector.js';

function mcpResponse(payload: unknown): Response {
  return new Response(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    },
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sseMcpResponse(result: unknown): Response {
  return new Response(`event: message\ndata: ${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result,
  })}\n\n`, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpenConnector hard read-only boundary', () => {
  it.each(['', '  ', null])('treats an empty optional service filter (%s) as unscoped discovery via list_apps', async service => {
    const fetchMock = vi.fn(async () => mcpResponse({ ok: true, data: [], nextCursor: null }));
    vi.stubGlobal('fetch', fetchMock);
    await callOpenConnectorTool(createOpenConnectorServiceConfig('https://example.test/mcp', 'test'), 'list_connections', { service });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).params).toMatchObject({
      name: 'list_apps',
      arguments: { limit: 50 },
    });
  });
  it('rejects an unterminated DB string without exposing SQL in the error', () => {
    expect(() => assertDbGatewaySqlHasClosedStrings("SELECT 1 WHERE tenant_id IN ('first','second)"))
      .toThrow(/unterminated quoted string/);
    expect(() => assertDbGatewaySqlHasClosedStrings("SELECT 'O''Brien', E'escaped\\'quote', $$literal'$$ -- ' comment"))
      .not.toThrow();
  });

  it('stops malformed DB SQL after read classification but before remote execution', async () => {
    const fetchMock = vi.fn(async () => mcpResponse({ ok: true, data: {
      tools: [{ name: 'db_gateway_query', operationType: 'read', confirmationRequired: false }],
    } }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    await expect(callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool', connectionName: 'dify-db',
      input: { toolName: 'db_gateway_query', arguments: { database: 'prod', sql: "SELECT 1 WHERE tenant_id IN ('first','second)" } },
    })).rejects.toThrow(/no database request was sent/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['dify_db.db_gateway_query', { sql: "SELECT 'unterminated" }, /unterminated/],
    ['zendesk_mcp.get_ticket_conversation_log', { conversation_after: 'ocmcp1.wrapped' }, /pagination.cursor/],
  ] as const)('preserves input checks on %s', async (actionId, input, expected) => {
    const fetchMock = vi.fn(async () => mcpResponse({ ok: true, data: { capability: { operationType: 'read' } } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(callOpenConnectorTool(createOpenConnectorServiceConfig('https://example.test', 'test'),
      'execute_action', { actionId, connectionName: 'default', input })).rejects.toThrow(expected);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('accepts Pi-qualified Custom MCP read names only after canonical read-policy verification', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mcpResponse({ ok: true, data: {
        tools: [{ name: 'get_ticket', operationType: 'read', confirmationRequired: false }],
      } }))
      .mockResolvedValueOnce(mcpResponse({ ok: true, data: { ticket: { id: 3726 } } }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    await expect(callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool', connectionName: 'zendesk',
      input: { toolName: 'custom_mcp.remote.get_ticket', arguments: { ticket_id: 3726 } },
    })).resolves.toBeDefined();
    const executed = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(executed.params.arguments.input.toolName).toBe('get_ticket');
  });

  it('normalizes tool alias and inline arguments for custom_mcp.call_tool', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mcpResponse({ ok: true, data: {
        tools: [{ name: 'official_docs_search', operationType: 'read', confirmationRequired: false }],
      } }))
      .mockResolvedValueOnce(mcpResponse({ ok: true, data: { results: [] } }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    await expect(callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool', connectionName: 'dify-docs',
      input: { tool: 'official_docs_search', query: 'Cloudflare human verification' },
    })).resolves.toBeDefined();
    const executed = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(executed.params.arguments.input.toolName).toBe('official_docs_search');
    expect(executed.params.arguments.input.arguments.query).toBe('Cloudflare human verification');
  });

  it('does not use qualified names to bypass a Custom MCP write classification', async () => {
    const fetchMock = vi.fn(async () => mcpResponse({ ok: true, data: {
      tools: [{ name: 'update_ticket_status', operationType: 'write', confirmationRequired: true }],
    } }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    await expect(callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool', connectionName: 'zendesk',
      input: { toolName: 'custom_mcp.remote.update_ticket_status', arguments: { ticket_id: 3726 } },
    })).rejects.toThrow(/only read tools are allowed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('discovers controls from a streamable HTTP event response', async () => {
    const fetchMock = vi.fn(async () => sseMcpResponse({
      tools: [
        { name: 'list_connections', description: 'List connections', inputSchema: { type: 'object', required: ['service'] } },
        { name: 'search_actions', description: 'Search actions', inputSchema: { type: 'object' } },
        { name: 'get_action_guide', description: 'Get guide', inputSchema: { type: 'object' } },
        { name: 'execute_action', description: 'Execute', inputSchema: { type: 'object' } },
        { name: 'list_apps', description: 'List apps', inputSchema: { type: 'object' } },
      ],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    const tools = await discoverOpenConnectorTools(config);

    expect(tools.map(tool => tool.name)).toEqual([
      'list_connections', 'search_actions', 'get_action_guide', 'execute_action', 'list_read_tools',
    ]);
    expect(tools.find(tool => tool.name === 'list_connections')?.parameters.required).toEqual([]);
    expect(tools.find(tool => tool.name === 'get_action_guide')?.parameters.required).toEqual(['actionId', 'connectionName']);
    expect(tools.find(tool => tool.name === 'execute_action')?.parameters.required).toEqual(['actionId', 'connectionName']);
    expect(tools.find(tool => tool.name === 'search_actions')?.parameters.required).toEqual(['service']);
  });

  it('reads tool results from a streamable HTTP event response', async () => {
    const fetchMock = vi.fn(async () => sseMcpResponse({
      content: [{ type: 'text', text: JSON.stringify({ ok: true, data: { connections: [] } }) }],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    await expect(callOpenConnectorTool(config, 'list_connections', {
      service: 'custom_mcp',
    })).resolves.toEqual({
      content: [{ type: 'text', text: JSON.stringify({ ok: true, data: [] }) }], structuredContent: { ok: true, data: [] },
    });
  });

  it('allows discovery across every connected service but blocks Gmail execution', () => {
    expect(() => validateOpenConnectorControlCall('list_connections', {})).not.toThrow();
    expect(() => validateOpenConnectorControlCall('search_actions', {})).toThrow(/service filter/);
    expect(() => validateOpenConnectorControlCall('search_actions', { service: 'gmail' })).toThrow(/disabled/);
    expect(() => validateOpenConnectorControlCall('execute_action', {
      actionId: 'custom_mcp.list_tools', connectionName: 'gmail-mcp', input: {},
    })).toThrow(/disabled/);
    expect(() => validateOpenConnectorControlCall('list_apps', {})).toThrow(/not exposed/);
  });

  it.each([
    ['binance_mcp', 'default'], ['zendesk_kg_mcp', 'default'], ['helm_watchdog', 'default'], ['flux_mcp', 'default'],
    ['ssh', 'default'], ['supabase', 'default'], ['vercel', 'default'], ['docker_hub', 'default'],
    ['cloudflare_dns', 'default'], ['cloudflare_r2', 'default'], ['cloudflare_worker', 'default'],
    ['feishu_custom_bot', 'default'], ['cloudflare_mcp', 'personal'], ['feishu', 'default'], ['custom_mcp', 'Flux'],
    ['custom_mcp', 'zendesk-kg-mcp'], ['custom_mcp', 'helm-watchdog'], ['custom_mcp', 'binance-mcp'],
  ])('excludes %s/%s from the directory and rejects direct calls before contacting it', async (service, connectionName) => {
    const fetchMock = directoryFetch(() => ({ connections: [{ service, connectionName }] }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    expect(await refreshReadToolDirectory(config)).toEqual([]);
    expect(catalogRequests(fetchMock)).toEqual([]);
    const callsAfterRefresh = fetchMock.mock.calls.length;
    const actionId = service === 'custom_mcp' ? 'custom_mcp.call_tool' : `${service}.read`;
    for (const control of ['get_action_guide', 'execute_action']) {
      await expect(callOpenConnectorTool(config, control, { actionId, connectionName })).rejects.toThrow(/disabled/);
    }
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterRefresh);
  });

  it('hides Gmail from unscoped connected-service discovery', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(String(init.body)).params;
      if (name === 'list_apps') return mcpResponse({ ok: true, data: [
        { service: 'gmail' }, { service: 'custom_mcp' }, { service: 'feishu' },
      ], nextCursor: null });
      if (name === 'list_connections' && args.service === 'custom_mcp') {
        return mcpResponse({ ok: true, data: [{ connectionName: 'gmail-mcp', available: true }], nextCursor: null });
      }
      if (name === 'list_connections' && args.service === 'feishu') {
        return mcpResponse({ ok: true, data: [{ connectionName: 'dify', available: true }], nextCursor: null });
      }
      throw new Error(`Unexpected request: ${name} ${JSON.stringify(args)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const result = await callOpenConnectorTool(config, 'list_connections', {});
    expect(result.structuredContent.data).toEqual([{ service: 'feishu', connectionName: 'dify' }]);
    expect(fetchMock.mock.calls.some(([, init]) => JSON.stringify(init?.body).includes('"gmail"'))).toBe(false);
  });

  it('surfaces plain-text OpenConnector MCP validation errors clearly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        isError: true,
        content: [{ type: 'text', text: 'Input validation error: service is required' }],
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    await expect(callOpenConnectorTool(config, 'list_connections', { service: 'feishu' }))
      .rejects.toThrow(/Input validation error: service is required/);
  });

  it('keeps every native read action discoverable without returning repeated provider profiles', async () => {
    const largeProfile = { grantedScopes: Array.from({ length: 1000 }, (_, index) => `scope-${index}`) };
    vi.stubGlobal('fetch', vi.fn(async () => mcpResponse({ ok: true, data: [
      { id: 'feishu.search_documents', operationType: 'read', description: 'Search documents', capability: { connection: { profile: largeProfile } } },
      { id: 'feishu.search_messages', operationType: 'read', description: 'Search messages', capability: { connection: { profile: largeProfile } } },
      { id: 'feishu.update_document', operationType: 'write', description: 'Update document', capability: { connection: { profile: largeProfile } } },
    ], page: { nextCursor: null } })));
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const result = await callOpenConnectorTool(config, 'search_actions', { service: 'feishu' });
    expect(result.structuredContent.data.map((action: any) => action.id)).toEqual([
      'feishu.search_documents', 'feishu.search_messages', 'feishu.update_document',
    ]);
    expect(JSON.stringify(result).length).toBeLessThan(2000);
    expect(JSON.stringify(result)).not.toContain('grantedScopes');
  });

  it('keeps a selected guide and read-only Custom MCP schema while omitting connection profiles and write tools', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mcpResponse({ ok: true, data: {
        capability: { operationType: 'read', policy: { allowed: true }, connection: { profile: { grantedScopes: Array(1000).fill('scope') } } },
        markdown: '## Input Parameters\nquery: string\n\n## Current Connection\nGranted scopes: many\n\n## Notes For Agents\nCall execute_action',
      } }))
      .mockResolvedValueOnce(mcpResponse({ ok: true, data: { tools: [
        { name: 'search_docs', operationType: 'read', confirmationRequired: false, inputSchema: { required: ['query'] }, connection: { profile: 'large' } },
        { name: 'write_doc', operationType: 'write', confirmationRequired: true },
      ] } }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const guide = await callOpenConnectorTool(config, 'get_action_guide', { actionId: 'feishu.search_documents', connectionName: 'dify' });
    expect(JSON.stringify(guide)).toContain('query: string');
    expect(JSON.stringify(guide)).not.toContain('Granted scopes: many');
    expect(JSON.stringify(guide)).not.toContain('grantedScopes');
    const tools = await callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.list_tools', connectionName: 'dify-docs', input: {},
    });
    expect(tools.structuredContent.data.tools).toEqual([{
      name: 'search_docs', description: '', operationType: 'read', confirmationRequired: false,
      inputSchema: { required: ['query'] },
    }]);
    expect(JSON.stringify(tools)).not.toContain('write_doc');
    expect(JSON.stringify(tools)).not.toContain('profile');
  });

  it('catalogs all read tools from connected native and Custom MCP services without listing Gmail', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      if (request.method === 'tools/list') return sseMcpResponse({ tools: [
        { name: 'list_connections' }, { name: 'search_actions' },
        { name: 'get_action_guide' }, { name: 'execute_action' },
      ] });
      const { name, arguments: args } = request.params;
      if (name === 'list_apps') return mcpResponse({ ok: true, data: [
        { service: 'feishu' }, { service: 'custom_mcp' }, { service: 'gmail' },
      ], nextCursor: null });
      if (name === 'list_connections') return mcpResponse({ ok: true, data: [
        { service: 'feishu', connectionName: 'dify' },
        { service: 'custom_mcp', connectionName: 'dify-docs' },
        { service: 'custom_mcp', connectionName: 'github-mcp' },
        { service: 'gmail', connectionName: 'default' },
      ].filter(c => c.service === args.service).map(({ connectionName }) => ({ connectionName, available: true })), nextCursor: null });
      if (name === 'search_actions') return mcpResponse({ ok: true, data: [
        { id: 'feishu.search_docs', operationType: 'read', description: 'Search Feishu docs' },
        { id: 'feishu.update_doc', operationType: 'write', description: 'Modify a doc' },
      ], nextCursor: null });
      if (name === 'execute_action' && args.actionId === 'custom_mcp.list_tools') {
        return mcpResponse({ ok: true, data: { tools: args.connectionName === 'dify-docs'
          ? [
            { name: 'official_docs_search', operationType: 'read', confirmationRequired: false },
            { name: 'edit_article', operationType: 'write', confirmationRequired: true },
          ]
          : [
            { name: 'github_code_search', operationType: 'read', confirmationRequired: false },
            { name: 'github_create_issue', operationType: 'write', confirmationRequired: true },
          ] } });
      }
      throw new Error(`Unexpected request: ${name}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const directory = (await discoverOpenConnectorTools(config)).find(tool => tool.name === 'list_read_tools');
    const result = await directory!.execute('call-1', {});
    expect(result.isError).not.toBe(true);
    expect(result.details.tools.map((tool: any) => `${tool.connectionName}/${tool.toolName || tool.actionId}`)).toEqual([
      'dify-docs/official_docs_search', 'github-mcp/github_code_search', 'dify/feishu.search_docs',
    ]);
    expect(fetchMock.mock.calls.some(([, init]) => JSON.stringify(init?.body).includes('gmail.'))).toBe(false);
  });

  it('pages a service-scoped read directory and rejects a Gmail scope before network use', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      if (request.method === 'tools/list') return sseMcpResponse({ tools: [
        { name: 'list_connections' }, { name: 'search_actions' },
        { name: 'get_action_guide' }, { name: 'execute_action' },
      ] });
      if (request.params.name === 'list_connections') return mcpResponse({ ok: true, data: [
        { service: 'custom_mcp', connectionName: 'dify-docs' },
      ] });
      if (request.params.name === 'execute_action') return mcpResponse({ ok: true, data: {
        tools: Array.from({ length: 51 }, (_, index) => ({
          name: `read_${index}`, operationType: 'read', confirmationRequired: false,
        })),
      } });
      throw new Error('Unexpected request');
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const directory = (await discoverOpenConnectorTools(config)).find(tool => tool.name === 'list_read_tools')!;
    const initialCalls = fetchMock.mock.calls.length;
    const denied = await directory.execute('call-1', { service: 'gmail' });
    expect(denied.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(initialCalls);
    const first = await directory.execute('call-2', { service: 'custom_mcp', connectionName: 'dify-docs' });
    const second = await directory.execute('call-3', { service: 'custom_mcp', connectionName: 'dify-docs', offset: 50 });
    expect(first.details).toMatchObject({ total: 51, nextOffset: 50 });
    expect(second.details).toMatchObject({ total: 51, nextOffset: null });
    expect(second.details.tools).toHaveLength(1);
    const filtered = await directory.execute('call-filter', { service: 'custom_mcp', connectionName: 'dify-docs', query: 'read_9' });
    expect(filtered.details).toMatchObject({ total: 1, nextOffset: null });
    expect(filtered.details.tools[0].toolName).toBe('read_9');
    const noMatch = await directory.execute('call-empty', { service: 'custom_mcp', connectionName: 'dify-docs', query: 'not-a-tool' });
    expect(noMatch.details).toMatchObject({ total: 0, tools: [] });
    expect(fetchMock).toHaveBeenCalledTimes(initialCalls + 2);
  });

  it('continues native action pages so the directory does not silently omit later reads', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      if (request.method === 'tools/list') return sseMcpResponse({ tools: [
        { name: 'list_connections' }, { name: 'search_actions' },
        { name: 'get_action_guide' }, { name: 'execute_action' },
      ] });
      if (request.params.name === 'list_connections') return mcpResponse({ ok: true, data: [
        { service: 'feishu', connectionName: 'dify' },
      ] });
      if (request.params.name === 'search_actions') {
        const cursor = request.params.arguments.cursor;
        return mcpResponse(cursor
          ? { ok: true, data: [{ id: 'feishu.search_policy', operationType: 'read' }], page: { nextCursor: null } }
          : { ok: true, data: [
            { id: 'feishu.search_docs', operationType: 'read' },
            { id: 'feishu.edit_doc', operationType: 'write' },
            { id: 'feishu.hidden_read', operationType: 'read', capability: { policy: { allowed: false } } },
          ], page: { nextCursor: 'oas1.second-page' } });
      }
      throw new Error('Unexpected request');
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const directory = (await discoverOpenConnectorTools(config)).find(tool => tool.name === 'list_read_tools')!;
    const result = await directory.execute('call-1', { service: 'feishu' });
    expect(result.details.tools.map((tool: any) => tool.actionId)).toEqual([
      'feishu.search_docs', 'feishu.search_policy',
    ]);
    expect(fetchMock.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).params?.name === 'search_actions')).toHaveLength(2);
  });

  it('blocks a dynamically classified custom MCP write before invoking it', async () => {
    const fetchMock = vi.fn(async () => mcpResponse({
      ok: true,
      data: {
        tools: [{ name: 'update_ticket_status', operationType: 'write', confirmationRequired: true }],
      },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    await expect(callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool',
      connectionName: 'zendesk',
      input: { toolName: 'update_ticket_status', arguments: { ticket_id: 1 } },
    })).rejects.toThrow(/only read tools are allowed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects confirmOperation without contacting OpenConnector', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    await expect(callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool',
      connectionName: 'zendesk',
      input: {
        toolName: 'update_ticket_status',
        arguments: { ticket_id: 1 },
        confirmOperation: 'write',
      },
    })).rejects.toThrow(/confirmOperation is forbidden/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows a dynamically classified custom MCP read and invokes it without confirmation', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mcpResponse({
        ok: true,
        data: {
          tools: [{ name: 'get_ticket', operationType: 'read', confirmationRequired: false }],
        },
      }))
      .mockResolvedValueOnce(mcpResponse({ ok: true, data: { ticket: { id: 1 } } }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    await callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool',
      connectionName: 'zendesk',
      input: { toolName: 'get_ticket', arguments: { ticket_id: 1 } },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondRequest = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(secondRequest.params.arguments.input).toEqual({
      toolName: 'get_ticket',
      arguments: { ticket_id: 1 },
    });
    expect(secondRequest.params.arguments.input).not.toHaveProperty('confirmOperation');
  });

  it('reuses a recent custom MCP read classification instead of listing tools before every call', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mcpResponse({
        ok: true,
        data: {
          tools: [{ name: 'get_ticket', operationType: 'read', confirmationRequired: false }],
        },
      }))
      .mockImplementation(async () => mcpResponse({ ok: true, data: { ticket: { id: 1 } } }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const params = {
      actionId: 'custom_mcp.call_tool',
      connectionName: 'zendesk',
      input: { toolName: 'get_ticket', arguments: { ticket_id: 1 } },
    };

    await callOpenConnectorTool(config, 'execute_action', params);
    await callOpenConnectorTool(config, 'execute_action', params);

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('warms customMcpToolCache on explicit custom_mcp.list_tools while still rejecting write/confirmation tools and honoring TTL', async () => {
    vi.useFakeTimers();
    try {
      let listToolsCalls = 0;
      let callToolCalls = 0;
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { name, arguments: args } = JSON.parse(String(init.body)).params;
        if (name === 'execute_action' && args.actionId === 'custom_mcp.list_tools') {
          listToolsCalls++;
          return mcpResponse({
            ok: true,
            data: {
              tools: [
                { name: 'official_docs_search', operationType: 'read', confirmationRequired: false },
                { name: 'edit_doc', operationType: 'write', confirmationRequired: true },
                { name: 'sensitive_read', operationType: 'read', confirmationRequired: true },
              ],
            },
          });
        }
        if (name === 'execute_action' && args.actionId === 'custom_mcp.call_tool') {
          callToolCalls++;
          return mcpResponse({ ok: true, data: { results: [] } });
        }
        throw new Error(`Unexpected request: ${name} ${JSON.stringify(args)}`);
      });
      vi.stubGlobal('fetch', fetchMock);
      const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

      const listed = await callOpenConnectorTool(config, 'execute_action', {
        actionId: 'custom_mcp.list_tools',
        connectionName: 'dify-docs',
        input: {},
      });
      expect(listed.structuredContent.data.tools.map((t: any) => t.name)).toEqual(['official_docs_search']);
      expect(listToolsCalls).toBe(1);

      // Immediate read call reuses the warmed cache without repeating custom_mcp.list_tools.
      await callOpenConnectorTool(config, 'execute_action', {
        actionId: 'custom_mcp.call_tool',
        connectionName: 'dify-docs',
        input: { toolName: 'official_docs_search', arguments: { query: 'invoice' } },
      });
      expect(listToolsCalls).toBe(1);
      expect(callToolCalls).toBe(1);

      // Non-read and confirmation-required descriptors from raw list_tools stay blocked.
      await expect(callOpenConnectorTool(config, 'execute_action', {
        actionId: 'custom_mcp.call_tool',
        connectionName: 'dify-docs',
        input: { toolName: 'edit_doc', arguments: {} },
      })).rejects.toThrow(/only read tools are allowed/);
      await expect(callOpenConnectorTool(config, 'execute_action', {
        actionId: 'custom_mcp.call_tool',
        connectionName: 'dify-docs',
        input: { toolName: 'sensitive_read', arguments: {} },
      })).rejects.toThrow(/only read tools are allowed/);
      expect(listToolsCalls).toBe(1);
      expect(callToolCalls).toBe(1);

      // After the 60s TTL expires, call_tool re-fetches live descriptors.
      vi.advanceTimersByTime(60_001);
      await callOpenConnectorTool(config, 'execute_action', {
        actionId: 'custom_mcp.call_tool',
        connectionName: 'dify-docs',
        input: { toolName: 'official_docs_search', arguments: { query: 'invoice' } },
      });
      expect(listToolsCalls).toBe(2);
      expect(callToolCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never caches error or malformed custom_mcp.list_tools payloads in customMcpToolCache', async () => {
    let listToolsCalls = 0;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(String(init.body)).params;
      if (name === 'execute_action' && args.actionId === 'custom_mcp.list_tools') {
        listToolsCalls++;
        if (listToolsCalls === 1) {
          return mcpResponse({ ok: false, error: { message: 'temporary failure' } });
        }
        if (listToolsCalls === 2) {
          return mcpResponse({ ok: true, data: { tools: 'not-an-array' } });
        }
        return mcpResponse({
          ok: true,
          data: { tools: [{ name: 'official_docs_search', operationType: 'read', confirmationRequired: false }] },
        });
      }
      if (name === 'execute_action' && args.actionId === 'custom_mcp.call_tool') {
        return mcpResponse({ ok: true, data: { results: [] } });
      }
      throw new Error(`Unexpected request: ${name} ${JSON.stringify(args)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    await callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.list_tools', connectionName: 'dify-docs', input: {},
    });
    await callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.list_tools', connectionName: 'dify-docs', input: {},
    });
    expect(listToolsCalls).toBe(2);

    // Neither failed nor malformed payload cached anything, so call_tool fetches live.
    await callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool',
      connectionName: 'dify-docs',
      input: { toolName: 'official_docs_search', arguments: { query: 'billing' } },
    });
    expect(listToolsCalls).toBe(3);
  });

  it('warms customMcpToolCache during refreshReadToolDirectory so immediate custom_mcp.call_tool skips redundant list_tools', async () => {
    let listToolsCalls = 0;
    let callToolCalls = 0;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(String(init.body)).params;
      if (name === 'list_apps') return mcpResponse({ ok: true, data: [{ service: 'custom_mcp' }], nextCursor: null });
      if (name === 'list_connections') return mcpResponse({ ok: true, data: [{ connectionName: 'dify-docs', available: true }], nextCursor: null });
      if (name === 'execute_action' && args.actionId === 'custom_mcp.list_tools') {
        listToolsCalls++;
        return mcpResponse({
          ok: true,
          data: {
            tools: [
              { name: 'official_docs_search', operationType: 'read', confirmationRequired: false },
              { name: 'write_doc', operationType: 'write', confirmationRequired: true },
            ],
          },
        });
      }
      if (name === 'execute_action' && args.actionId === 'custom_mcp.call_tool') {
        callToolCalls++;
        return mcpResponse({ ok: true, data: { results: [{ url: 'https://docs.dify.ai/en/cloud' }] } });
      }
      throw new Error(`Unexpected request: ${name} ${JSON.stringify(args)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    await refreshReadToolDirectory(config);
    expect(listToolsCalls).toBe(1);

    await callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool',
      connectionName: 'dify-docs',
      input: { toolName: 'official_docs_search', arguments: { query: 'subscription' } },
    });
    expect(listToolsCalls).toBe(1);
    expect(callToolCalls).toBe(1);

    await expect(callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.call_tool',
      connectionName: 'dify-docs',
      input: { toolName: 'write_doc', arguments: {} },
    })).rejects.toThrow(/only read tools are allowed/);
    expect(listToolsCalls).toBe(1);
    expect(callToolCalls).toBe(1);
  });

  it('blocks native provider writes after reading the live action guide', async () => {
    const fetchMock = vi.fn(async () => mcpResponse({
      ok: true,
      data: { capability: { operationType: 'write' } },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    await expect(callOpenConnectorTool(config, 'execute_action', {
      actionId: 'linear.create_issue',
      connectionName: 'default',
      input: { title: 'must not be created' },
    })).rejects.toThrow(/only read actions are allowed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('allows a native provider read after checking the live action guide', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mcpResponse({
        ok: true,
        data: { capability: { operationType: 'read' } },
      }))
      .mockResolvedValueOnce(mcpResponse({ ok: true, data: { issues: [] } }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    await callOpenConnectorTool(config, 'execute_action', {
      actionId: 'linear.search_issues',
      connectionName: 'default',
      input: { query: 'runtime error' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('attributes OpenConnector calls to their underlying evidence service', () => {
    expect(inferOpenConnectorService('execute_action', {
      actionId: 'custom_mcp.call_tool', connectionName: 'github-mcp',
    })).toBe('github');
    expect(inferOpenConnectorService('execute_action', {
      actionId: 'feishu.search_messages', connectionName: 'default',
    })).toBe('feishu');
    expect(inferOpenConnectorService('list_connections', { service: 'custom_mcp' })).toBe('custom_mcp');
  });
});

type DirectoryFixture = {
  connections: Array<{ service: string; connectionName: string }>;
  customTools?: Record<string, string[]>;
  nativeActions?: Record<string, string[]>;
};

/** A fake OpenConnector serving one directory snapshot; `hold` delays catalog responses. */
function directoryFetch(fixture: () => DirectoryFixture, hold?: Promise<void>) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (request.method === 'tools/list') return sseMcpResponse({ tools: [
      { name: 'list_connections', inputSchema: { type: 'object', required: ['service'] } },
      { name: 'search_actions', inputSchema: { type: 'object', required: ['query'] } },
      { name: 'get_action_guide', inputSchema: { type: 'object', required: ['actionId'] } },
      { name: 'execute_action', inputSchema: { type: 'object', required: ['actionId'] } },
    ] });
    const { name, arguments: args } = request.params;
    const current = fixture();
    if (name === 'list_apps') {
      const services = [...new Set(current.connections.map(connection => connection.service))];
      return mcpResponse({ ok: true, data: services.map(service => ({ service })), nextCursor: null });
    }
    if (name === 'list_connections') {
      if (typeof args?.service !== 'string' || !args.service) {
        return new Response(JSON.stringify({
          jsonrpc: '2.0', id: 1,
          result: { isError: true, content: [{ type: 'text', text: 'Input validation error: service is required' }] },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return mcpResponse({
        ok: true,
        data: current.connections
          .filter(connection => connection.service === args.service)
          .map(({ connectionName }) => ({ connectionName, available: true })),
        nextCursor: null,
      });
    }
    if (hold) await hold;
    if (name === 'search_actions') {
      if (typeof args?.query !== 'string' || !args.query) {
        return new Response(JSON.stringify({
          jsonrpc: '2.0', id: 1,
          result: { isError: true, content: [{ type: 'text', text: 'Input validation error: query is required' }] },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return mcpResponse({
        ok: true,
        data: (current.nativeActions?.[args.service] ?? []).map(id => ({ id, operationType: 'read', available: true })),
        nextCursor: null,
      });
    }
    if (name === 'execute_action' && args.actionId === 'custom_mcp.list_tools') return mcpResponse({ ok: true, data: {
      tools: (current.customTools?.[args.connectionName] ?? []).map(tool => ({ name: tool, operationType: 'read', confirmationRequired: false })),
    } });
    throw new Error(`Unexpected request: ${name}`);
  });
}

function catalogRequests(fetchMock: ReturnType<typeof directoryFetch>): string[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).params)
    .filter(params => params?.name === 'search_actions' || params?.arguments?.actionId === 'custom_mcp.list_tools')
    .map(params => params.name === 'search_actions' ? params.arguments.service : params.arguments.connectionName);
}

describe('OpenConnector read-tool directory freshness', () => {
  const fixture: DirectoryFixture = {
    connections: [
      { service: 'custom_mcp', connectionName: 'dify-docs' },
      { service: 'custom_mcp', connectionName: 'github-mcp' },
      { service: 'feishu', connectionName: 'dify' },
      { service: 'linear', connectionName: 'default' },
    ],
    customTools: { 'dify-docs': ['official_docs_search'], 'github-mcp': ['github_code_search'] },
    nativeActions: { feishu: ['feishu.search_docs'], linear: ['linear.search_issues'] },
  };

  it('requests every connection catalog before any of them answers', async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const fetchMock = directoryFetch(() => fixture, hold);
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    const refreshed = refreshReadToolDirectory(config);
    await vi.waitFor(() => expect(catalogRequests(fetchMock).sort()).toEqual(['dify-docs', 'feishu', 'github-mcp', 'linear']));
    release();
    expect((await refreshed).map(entry => entry.toolName || entry.actionId)).toEqual([
      'official_docs_search', 'github_code_search', 'feishu.search_docs', 'linear.search_issues',
    ]);
  });

  it('answers a scoped directory query from a fresh full directory without contacting OpenConnector', async () => {
    const fetchMock = directoryFetch(() => fixture);
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const directory = (await discoverOpenConnectorTools(config)).find(tool => tool.name === 'list_read_tools')!;
    await refreshReadToolDirectory(config);
    const callsAfterRefresh = fetchMock.mock.calls.length;

    const scoped = await directory.execute('call-1', { service: 'custom_mcp', connectionName: 'github-mcp' });
    expect(scoped.details.tools).toEqual([
      { service: 'custom_mcp', connectionName: 'github-mcp', actionId: 'custom_mcp.call_tool', toolName: 'github_code_search', description: '' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterRefresh);
  });

  it('replaces the directory after a successful refresh and keeps the last good one after a failed refresh', async () => {
    let current: DirectoryFixture = fixture;
    const fetchMock = directoryFetch(() => current);
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const directory = (await discoverOpenConnectorTools(config)).find(tool => tool.name === 'list_read_tools')!;
    await refreshReadToolDirectory(config);

    current = { ...fixture, customTools: { ...fixture.customTools, 'dify-docs': ['official_docs_read_page'] } };
    await refreshReadToolDirectory(config);
    const updated = await directory.execute('call-1', { connectionName: 'dify-docs' });
    expect(updated.details.tools.map((tool: any) => tool.toolName)).toEqual(['official_docs_read_page']);

    fetchMock.mockImplementation(async () => new Response('upstream unavailable', { status: 500 }));
    await expect(refreshReadToolDirectory(config)).rejects.toThrow();
    const kept = await directory.execute('call-2', { connectionName: 'dify-docs' });
    expect(kept.isError).not.toBe(true);
    expect(kept.details.tools.map((tool: any) => tool.toolName)).toEqual(['official_docs_read_page']);
  });

  it('prewarms immediately and refreshes on the interval until stopped', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = directoryFetch(() => fixture);
      vi.stubGlobal('fetch', fetchMock);
      const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
      const listAppsCalls = () => fetchMock.mock.calls
        .filter(([, init]) => JSON.parse(String(init?.body)).params?.name === 'list_apps').length;

      const stop = startReadToolDirectoryRefresh(config, 60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(listAppsCalls()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(listAppsCalls()).toBe(2);
      stop();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(listAppsCalls()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies compact search_actions via cached get_action_guide and ignores denied actions', async () => {
    let guideCalls = 0;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(String(init.body)).params;
      if (name === 'list_apps') return mcpResponse({ ok: true, data: [{ service: 'linear' }], nextCursor: null });
      if (name === 'list_connections') {
        expect(args.service).toBe('linear');
        return mcpResponse({ ok: true, data: [{ connectionName: 'default', available: true }], nextCursor: null });
      }
      if (name === 'search_actions') {
        expect(args.query).toBe('linear');
        expect(args.limit).toBeLessThanOrEqual(20);
        return mcpResponse({
          ok: true,
          data: [
            { id: 'linear.list_linear_teams', description: 'List teams', available: true },
            { id: 'linear.create_linear_issue', description: 'Create issue', available: true },
            { id: 'linear.delete_linear_issue', description: 'Delete issue', available: true },
            { id: 'linear.unavailable_action', description: 'Unavailable', available: false },
          ],
          nextCursor: null,
        });
      }
      if (name === 'get_action_guide') {
        guideCalls++;
        if (args.actionId === 'linear.list_linear_teams') {
          return mcpResponse({ ok: true, data: { capability: { operationType: 'read', policy: { allowed: true } } } });
        }
        if (args.actionId === 'linear.create_linear_issue') {
          return mcpResponse({ ok: true, data: { capability: { operationType: 'write', policy: { allowed: true } } } });
        }
        return mcpResponse({ ok: false, error: { code: 'connection_operation_not_allowed', message: 'denied' } });
      }
      throw new Error(`Unexpected request: ${name}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    const first = await refreshReadToolDirectory(config);
    expect(first.map(entry => entry.actionId)).toEqual(['linear.list_linear_teams']);
    expect(guideCalls).toBe(3);

    // Subsequent refreshes reuse the cached native action classifications.
    const second = await refreshReadToolDirectory(config);
    expect(second.map(entry => entry.actionId)).toEqual(['linear.list_linear_teams']);
    expect(guideCalls).toBe(3);
  });

  it('keeps directory refresh alive on a transient get_action_guide failure and retries it on the next refresh', async () => {
    let transientAttempts = 0;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(String(init.body)).params;
      if (name === 'list_apps') return mcpResponse({ ok: true, data: [{ service: 'linear' }], nextCursor: null });
      if (name === 'list_connections') return mcpResponse({ ok: true, data: [{ connectionName: 'default', available: true }], nextCursor: null });
      if (name === 'search_actions') {
        return mcpResponse({
          ok: true,
          data: [
            { id: 'linear.list_linear_teams', description: 'List teams', available: true },
            { id: 'linear.search_issues', description: 'Search issues', available: true },
          ],
          nextCursor: null,
        });
      }
      if (name === 'get_action_guide') {
        if (args.actionId === 'linear.list_linear_teams') {
          return mcpResponse({ ok: true, data: { capability: { operationType: 'read', policy: { allowed: true } } } });
        }
        transientAttempts++;
        if (transientAttempts === 1) {
          return mcpResponse({ ok: false, error: { code: 'rate_limited', message: 'slow down' } });
        }
        return mcpResponse({ ok: true, data: { capability: { operationType: 'read', policy: { allowed: true } } } });
      }
      throw new Error(`Unexpected request: ${name}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    const first = await refreshReadToolDirectory(config);
    expect(first.map(entry => entry.actionId)).toEqual(['linear.list_linear_teams']);
    expect(transientAttempts).toBe(1);

    // Transient failure was evicted, so the next refresh retries and picks it up.
    const second = await refreshReadToolDirectory(config);
    expect(second.map(entry => entry.actionId)).toEqual(['linear.list_linear_teams', 'linear.search_issues']);
    expect(transientAttempts).toBe(2);
  });

  it('keys native action capability cache per connection and expires cached entries after TTL', async () => {
    vi.useFakeTimers();
    try {
      let guideCalls = 0;
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { name, arguments: args } = JSON.parse(String(init.body)).params;
        if (name === 'list_apps') return mcpResponse({ ok: true, data: [{ service: 'linear' }], nextCursor: null });
        if (name === 'list_connections') {
          return mcpResponse({
            ok: true,
            data: [
              { connectionName: 'team-a', available: true },
              { connectionName: 'team-b', available: true },
            ],
            nextCursor: null,
          });
        }
        if (name === 'search_actions') {
          return mcpResponse({ ok: true, data: [{ id: 'linear.list_linear_teams', available: true }], nextCursor: null });
        }
        if (name === 'get_action_guide') {
          guideCalls++;
          return args.connectionName === 'team-a'
            ? mcpResponse({ ok: true, data: { capability: { operationType: 'read', policy: { allowed: true } } } })
            : mcpResponse({ ok: false, error: { code: 'connection_operation_not_allowed', message: 'denied' } });
        }
        throw new Error(`Unexpected request: ${name}`);
      });
      vi.stubGlobal('fetch', fetchMock);
      const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

      const first = await refreshReadToolDirectory(config);
      expect(first.map(entry => `${entry.connectionName}/${entry.actionId}`)).toEqual(['team-a/linear.list_linear_teams']);
      expect(guideCalls).toBe(2);

      // Denials expire after ~5 minutes (+10% jitter max = 5.5m) while read grants stay cached for ~1h.
      vi.advanceTimersByTime(6 * 60_000);
      await refreshReadToolDirectory(config);
      expect(guideCalls).toBe(3);

      // After 70 minutes (> 1h + 10% jitter), both entries expire and re-check.
      vi.advanceTimersByTime(70 * 60_000);
      await refreshReadToolDirectory(config);
      expect(guideCalls).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pages list_apps, list_connections and search_actions via top-level nextCursor, deduplicates actions, and rejects cursor loops', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(String(init.body)).params;
      if (name === 'list_apps') {
        return mcpResponse(args.cursor === '1'
          ? { ok: true, data: [{ service: 'notion' }], nextCursor: null }
          : { ok: true, data: [{ service: 'feishu' }], nextCursor: '1' });
      }
      if (name === 'list_connections') {
        if (args.service === 'feishu') {
          return mcpResponse(args.cursor === '1'
            ? { ok: true, data: [{ connectionName: 'dify', available: true }], nextCursor: null }
            : { ok: true, data: [{ connectionName: 'personal', available: true }, { connectionName: 'offline', available: false }], nextCursor: '1' });
        }
        return mcpResponse({ ok: true, data: [{ connectionName: 'default', available: true }], nextCursor: null });
      }
      if (name === 'search_actions' && args.service === 'feishu') {
        return mcpResponse(args.cursor === 'p2'
          ? { ok: true, data: [
            { id: 'feishu.search_docs', operationType: 'read', description: 'Duplicate across pages' },
            { id: 'feishu.get_task', description: 'Compact item needing guide check', available: true },
          ], nextCursor: null }
          : { ok: true, data: [
            { id: 'feishu.search_docs', operationType: 'read', description: 'First copy' },
          ], nextCursor: 'p2' });
      }
      if (name === 'search_actions' && args.service === 'notion') {
        return mcpResponse({ ok: true, data: [{ id: 'notion.search', operationType: 'read' }], nextCursor: null });
      }
      if (name === 'get_action_guide' && args.actionId === 'feishu.get_task') {
        return mcpResponse({ ok: true, data: { capability: { operationType: 'read', policy: { allowed: true } } } });
      }
      throw new Error(`Unexpected request: ${name} ${JSON.stringify(args)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    const entries = await refreshReadToolDirectory(config);
    expect(entries.map(entry => `${entry.service}/${entry.connectionName}/${entry.actionId}`)).toEqual([
      'feishu/dify/feishu.get_task',
      'feishu/dify/feishu.search_docs',
      'notion/default/notion.search',
    ]);

    // Cursor loop must fail loudly instead of looping forever.
    const loopFetch = vi.fn(async (_url: string, init: RequestInit) => {
      const { name } = JSON.parse(String(init.body)).params;
      if (name === 'list_apps') return mcpResponse({ ok: true, data: [{ service: 'linear' }], nextCursor: 'same' });
      throw new Error(`Unexpected request: ${name}`);
    });
    vi.stubGlobal('fetch', loopFetch);
    await expect(refreshReadToolDirectory(createOpenConnectorServiceConfig('https://loop.example/mcp', 'token')))
      .rejects.toThrow(/invalid app cursor/);
  });

  it('keeps healthy services when one service fails during unscoped list_connections, and clamps search_actions/list_connections limits', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { name, arguments: args } = JSON.parse(String(init.body)).params;
      if (name === 'list_apps') return mcpResponse({ ok: true, data: [{ service: 'feishu' }, { service: 'linear' }], nextCursor: null });
      if (name === 'list_connections' && args.service === 'feishu') {
        return new Response('upstream unavailable', { status: 500 });
      }
      if (name === 'list_connections' && args.service === 'linear') {
        return mcpResponse({
          ok: true,
          data: [
            { connectionName: 'default', available: true },
            { connectionName: 'disabled', available: false },
            { service: 'other', connectionName: 'wrong-svc', available: true },
          ],
          nextCursor: null,
        });
      }
      if (name === 'search_actions') {
        return mcpResponse({ ok: true, data: [{ id: 'linear.search_issues', available: true }], nextCursor: null });
      }
      throw new Error(`Unexpected request: ${name} ${JSON.stringify(args)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

    const connections = await callOpenConnectorTool(config, 'list_connections', {});
    expect(connections.structuredContent).toEqual({
      ok: true,
      data: [{ service: 'linear', connectionName: 'default' }],
      partial: true,
      skippedServices: ['feishu'],
    });

    await callOpenConnectorTool(config, 'search_actions', { service: 'linear', query: '  ', limit: 99 });
    await callOpenConnectorTool(config, 'search_actions', { service: 'linear', limit: 0 });
    await callOpenConnectorTool(config, 'list_connections', { service: 'linear', limit: 999 });
    const searchArgs = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body)).params)
      .filter(params => params.name === 'search_actions')
      .map(params => params.arguments);
    expect(searchArgs).toEqual([
      { service: 'linear', query: 'linear', limit: 20 },
      { service: 'linear', query: 'linear', limit: 1 },
    ]);
    const listArgs = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body)).params)
      .filter(params => params.name === 'list_connections' && params.arguments.service === 'linear')
      .map(params => params.arguments);
    expect(listArgs.at(-1)?.limit).toBe(50);

    // When every service fails, unscoped list_connections throws instead of returning empty data.
    const allFailFetch = vi.fn(async (_url: string, init: RequestInit) => {
      const { name } = JSON.parse(String(init.body)).params;
      if (name === 'list_apps') return mcpResponse({ ok: true, data: [{ service: 'feishu' }, { service: 'linear' }], nextCursor: null });
      return new Response('upstream unavailable', { status: 500 });
    });
    vi.stubGlobal('fetch', allFailFetch);
    await expect(callOpenConnectorTool(createOpenConnectorServiceConfig('https://allfail.example/mcp', 'token'), 'list_connections', {}))
      .rejects.toThrow(/500/);
  });

  it('preserves previous entries for skipped services during a partial refresh without blocking scoped live lookups', async () => {
    let failFeishu = false;
    let feishuScopedCalls = 0;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      if (request.method === 'tools/list') {
        return sseMcpResponse({ tools: [
          { name: 'list_connections' }, { name: 'search_actions' },
          { name: 'get_action_guide' }, { name: 'execute_action' },
        ] });
      }
      const { name, arguments: args } = request.params;
      if (name === 'list_apps') return mcpResponse({ ok: true, data: [{ service: 'feishu' }, { service: 'linear' }], nextCursor: null });
      if (name === 'list_connections' && args.service === 'feishu') {
        feishuScopedCalls++;
        if (failFeishu) return new Response('upstream unavailable', { status: 500 });
        return mcpResponse({ ok: true, data: [{ connectionName: 'dify', available: true }], nextCursor: null });
      }
      if (name === 'list_connections' && args.service === 'linear') {
        return mcpResponse({ ok: true, data: [{ connectionName: 'default', available: true }], nextCursor: null });
      }
      if (name === 'search_actions' && args.service === 'feishu') {
        return mcpResponse({ ok: true, data: [{ id: 'feishu.search_docs', operationType: 'read' }], nextCursor: null });
      }
      if (name === 'search_actions' && args.service === 'linear') {
        return mcpResponse({ ok: true, data: [{ id: 'linear.search_issues', operationType: 'read' }], nextCursor: null });
      }
      throw new Error(`Unexpected request: ${name} ${JSON.stringify(args)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    const directory = (await discoverOpenConnectorTools(config)).find(tool => tool.name === 'list_read_tools')!;

    // First refresh succeeds completely.
    await refreshReadToolDirectory(config);
    expect(await describeReadToolDirectory(config)).toContain('feishu.search_docs');

    // Second refresh hits a Feishu outage: previous Feishu entries are preserved in the prompt directory...
    failFeishu = true;
    const partial = await refreshReadToolDirectory(config);
    expect(partial.map(entry => entry.actionId)).toEqual(['feishu.search_docs', 'linear.search_issues']);

    // ...and once Feishu recovers, a scoped list_read_tools query does a live fetch instead of trusting the partial snapshot.
    failFeishu = false;
    const beforeScoped = feishuScopedCalls;
    const scoped = await directory.execute('call-scoped', { service: 'feishu' });
    expect(scoped.isError).not.toBe(true);
    expect(scoped.details.tools.map((t: any) => t.actionId)).toEqual(['feishu.search_docs']);
    expect(feishuScopedCalls).toBeGreaterThan(beforeScoped);
  });

  it('aborts in-flight directory refresh without poisoning the shared guide cache for another caller, and uses short denial TTL for policy.allowed=false', async () => {
    vi.useFakeTimers();
    try {
      let releaseGuide!: () => void;
      const guideGate = new Promise<void>(resolve => { releaseGuide = resolve; });
      let policyAllowed = false;
      let guideCalls = 0;
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const { name, arguments: args } = JSON.parse(String(init.body)).params;
        if (name === 'list_apps') return mcpResponse({ ok: true, data: [{ service: 'linear' }], nextCursor: null });
        if (name === 'list_connections') return mcpResponse({ ok: true, data: [{ connectionName: 'default', available: true }], nextCursor: null });
        if (name === 'search_actions') {
          return mcpResponse({ ok: true, data: [{ id: 'linear.list_linear_teams', available: true }], nextCursor: null });
        }
        if (name === 'get_action_guide') {
          guideCalls++;
          if (guideCalls === 1) await guideGate;
          return mcpResponse({
            ok: true,
            data: { capability: { operationType: 'read', policy: { allowed: policyAllowed } } },
          });
        }
        throw new Error(`Unexpected request: ${name} ${JSON.stringify(args)}`);
      });
      vi.stubGlobal('fetch', fetchMock);
      const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');

      const controller = new AbortController();
      const firstRun = refreshReadToolDirectory(config, controller.signal);
      const secondRun = refreshReadToolDirectory(config);
      await vi.waitFor(() => expect(guideCalls).toBe(1));

      controller.abort(new DOMException('Caller cancelled', 'AbortError'));
      await expect(firstRun).rejects.toThrow(/Caller cancelled|Aborted/);

      releaseGuide();
      expect(await secondRun).toEqual([]);
      expect(guideCalls).toBe(1);

      // policy.allowed=false uses the short 5-minute denial TTL; after 6 minutes it re-checks and picks up the grant.
      policyAllowed = true;
      vi.advanceTimersByTime(6 * 60_000);
      const afterGrant = await refreshReadToolDirectory(config);
      expect(afterGrant.map(entry => entry.actionId)).toEqual(['linear.list_linear_teams']);
      expect(guideCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('OpenConnector read-tool directory prompt', () => {
  it('describes nothing until a full directory has been loaded, without contacting OpenConnector', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    expect(await describeReadToolDirectory(config)).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists each connection with its read tools so sources can be chosen without discovery calls', async () => {
    const fetchMock = directoryFetch(() => ({
      connections: [
        { service: 'custom_mcp', connectionName: 'dify-docs' },
        { service: 'custom_mcp', connectionName: 'zendesk' },
        { service: 'feishu', connectionName: 'dify' },
        { service: 'feishu', connectionName: 'policy-space' },
      ],
      customTools: { 'dify-docs': ['official_docs_search', 'official_docs_read_page'], zendesk: ['get_ticket'] },
      nativeActions: { feishu: ['feishu.search_docs', 'feishu.get_document_content'] },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    await refreshReadToolDirectory(config);
    const callsAfterRefresh = fetchMock.mock.calls.length;

    const text = await describeReadToolDirectory(config);
    expect(text).toContain('- dify-docs: official_docs_read_page, official_docs_search');
    expect(text).toContain('- zendesk: get_ticket');
    expect(text).toContain('- feishu (dify): feishu.get_document_content, feishu.search_docs');
    expect(text).toContain('custom_mcp.call_tool');
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterRefresh);
  });

  it('stops describing a directory that has expired without a successful refresh', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', directoryFetch(() => ({
        connections: [{ service: 'custom_mcp', connectionName: 'dify-docs' }],
        customTools: { 'dify-docs': ['official_docs_search'] },
      })));
      const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
      await refreshReadToolDirectory(config);
      expect(await describeReadToolDirectory(config)).toContain('official_docs_search');
      vi.advanceTimersByTime(5 * 60_000 + 1);
      expect(await describeReadToolDirectory(config)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a large provider line and counts every action it leaves out', async () => {
    const actions = Array.from({ length: 300 }, (_, index) => `feishu.read_action_${String(index).padStart(3, '0')}`);
    vi.stubGlobal('fetch', directoryFetch(() => ({
      connections: [{ service: 'feishu', connectionName: 'dify' }],
      nativeActions: { feishu: actions },
    })));
    const config = createOpenConnectorServiceConfig('https://connector.example/mcp', 'runtime-token');
    await refreshReadToolDirectory(config);

    const line = (await describeReadToolDirectory(config))!.split('\n').find(value => value.startsWith('- feishu'))!;
    expect(line.length).toBeLessThan(1_000);
    const shown = line.match(/feishu\.read_action_\d{3}/g)!.length;
    expect(shown).toBeGreaterThan(0);
    expect(line).toContain(`+${300 - shown} more`);
  });
});
