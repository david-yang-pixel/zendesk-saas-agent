import { describe, expect, it, vi } from 'vitest';
import type { CustomTool } from './mcp.js';
import { withRunDiscoveryCache } from './openconnector.js';

function discovery(name = 'get_action_guide') {
  const execute = vi.fn<CustomTool['execute']>().mockResolvedValue({ details: { ok: true } });
  return { name, label: name, description: '', promptSnippet: '', parameters: {}, execute };
}

describe('discovery within one support run', () => {
  it('reuses an exact guide only in the same run, independent of key order', async () => {
    const tool = discovery();
    const run = withRunDiscoveryCache(tool);
    const args = { actionId: 'example.read', connectionName: 'a' };
    const first = await run.execute('1', args);
    first.details.ok = false;
    expect((await run.execute('2', { connectionName: 'a', actionId: 'example.read' })).details.ok).toBe(true);
    await run.execute('3', { ...args, connectionName: 'b' });
    await withRunDiscoveryCache(tool).execute('4', args);
    expect(tool.execute).toHaveBeenCalledTimes(3);
  });

  it('keeps pages distinct and retries errors', async () => {
    const tool = discovery('list_connections');
    tool.execute.mockResolvedValueOnce({ isError: true });
    const run = withRunDiscoveryCache(tool);
    await run.execute('1', {});
    await run.execute('2', {});
    await run.execute('3', { cursor: 'next' });
    await run.execute('4', { cursor: 'next' });
    expect(tool.execute).toHaveBeenCalledTimes(3);
    await expect(run.execute('5', {}, AbortSignal.abort())).rejects.toThrow();
  });

  it('does not cache partial discovery responses', async () => {
    const tool = discovery('list_connections');
    tool.execute
      .mockResolvedValueOnce({ details: { structuredContent: { ok: true, data: [], partial: true, skippedServices: ['feishu'] } } })
      .mockResolvedValueOnce({ details: { structuredContent: { ok: true, data: [{ service: 'feishu', connectionName: 'dify' }] } } });
    const run = withRunDiscoveryCache(tool);
    await run.execute('1', {});
    await run.execute('2', {});
    await run.execute('3', {});
    expect(tool.execute).toHaveBeenCalledTimes(2);
  });

  it('executes every business read', async () => {
    const tool = discovery('execute_action');
    const run = withRunDiscoveryCache(tool);
    await run.execute('1', {});
    await run.execute('2', {});
    await run.execute('3', {
      actionId: 'custom_mcp.call_tool',
      connectionName: 'dify-docs',
      input: { toolName: 'official_docs_search', arguments: { query: 'billing' } },
    });
    await run.execute('4', {
      actionId: 'custom_mcp.call_tool',
      connectionName: 'dify-docs',
      input: { toolName: 'official_docs_search', arguments: { query: 'billing' } },
    });
    await run.execute('5', {
      actionId: 'feishu.search_documents',
      connectionName: 'dify',
      input: { query: 'SaaS' },
    });
    await run.execute('6', {
      actionId: 'feishu.search_documents',
      connectionName: 'dify',
      input: { query: 'SaaS' },
    });
    expect(tool.execute).toHaveBeenCalledTimes(6);
  });

  it('caches successful custom_mcp.list_tools discovery within one run without caching errors or separate connections', async () => {
    const tool = discovery('execute_action');
    tool.execute.mockResolvedValueOnce({ isError: true });
    const run = withRunDiscoveryCache(tool);

    // Failed discovery is retried.
    await run.execute('1', { actionId: 'custom_mcp.list_tools', connectionName: 'dify-docs', input: {} });
    const second = await run.execute('2', { actionId: 'custom_mcp.list_tools', connectionName: 'dify-docs', input: {} });
    second.details.ok = false;

    // Identical discovery (including omitted empty input / different key order) reuses a cloned copy.
    const third = await run.execute('3', { connectionName: 'dify-docs', actionId: 'custom_mcp.list_tools' });
    expect(third.details.ok).toBe(true);

    // Distinct connections and separate runs stay isolated.
    await run.execute('4', { actionId: 'custom_mcp.list_tools', connectionName: 'dify-db', input: {} });
    await withRunDiscoveryCache(tool).execute('5', { actionId: 'custom_mcp.list_tools', connectionName: 'dify-docs', input: {} });

    expect(tool.execute).toHaveBeenCalledTimes(4);
  });
});
