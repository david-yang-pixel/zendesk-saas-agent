import {
  callMcpTool,
  discoverMcpTools,
  type CustomTool,
  type McpServiceConfig,
} from './mcp.js';
import { setTimeout as delay } from 'node:timers/promises';

// Only used on controls and operations that have passed the read-only guard.
async function readWithRetry<T>(read: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(45_000);
    const boundedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await read(boundedSignal);
    } catch (error: any) {
      if (signal?.aborted || error?.retryable === false) throw error;
      const transient = error?.name === 'TimeoutError' ||
        /MCP returned an empty response|fetch failed|call failed \((429|502|503|504)\)/.test(error?.message || '');
      if (!transient || attempt >= 2) throw error;
      await delay(500 * 2 ** attempt, undefined, { signal });
    }
  }
}

export function parseOpenConnectorResult(result: any): Record<string, any> {
  const payload = parseJsonTextResult(result);
  if (result?.isError || payload.ok === false || payload.success === false) {
    throw new Error(`OpenConnector tool failed: ${payload.error?.message || payload.message || JSON.stringify(payload.error || payload)}`);
  }
  return payload;
}

export const OPENCONNECTOR_AGENT_TOOLS = [
  'list_connections',
  'search_actions',
  'get_action_guide',
  'execute_action',
] as const;

const OPENCONNECTOR_TOOL_SET = new Set<string>(OPENCONNECTOR_AGENT_TOOLS);
const READ_TOOL_DIRECTORY_NAME = 'list_read_tools';
const BLOCKED_SERVICES = new Set([
  // Standalone providers for the excluded legacy MCP connections below.
  'binance_mcp', 'zendesk_kg_mcp', 'helm_watchdog', 'flux_mcp',
  'feishu_custom_bot', // Outbound messaging only.
  'gmail', 'ssh', 'supabase', 'vercel', 'docker_hub', 'cloudflare_dns', 'cloudflare_r2', 'cloudflare_worker',
]);
const EXCLUDED_CUSTOM_CONNECTIONS = new Set(['binance-mcp', 'zendesk-kg-mcp', 'helm-watchdog', 'flux']);
const CUSTOM_MCP_TOOL_CACHE_TTL_MS = 60_000;
const READ_TOOL_DIRECTORY_TTL_MS = 5 * 60_000;
// Refresh before the TTL ends so no investigation waits on a cold directory.
const READ_TOOL_DIRECTORY_REFRESH_MS = 4 * 60_000;
const FULL_DIRECTORY_KEY = JSON.stringify([null, null]);
// Per-connection budget in the prompt; list_read_tools pages the remainder.
const READ_TOOL_DIRECTORY_LINE_LIMIT = 700;
const READ_TOOL_PAGE_SIZE = 50;
const DISCOVERY_DESCRIPTION_LIMIT = 220;
const CONNECTION_LIST_PAGE_SIZE = 50;
// OpenConnector caps search_actions at 20 items per page and requires a query.
const ACTION_SEARCH_PAGE_SIZE = 20;
// Directory-time native action classification cache; execute_action still checks live get_action_guide.
const NATIVE_ACTION_CAPABILITY_TTL_MS = 60 * 60_000;
const NATIVE_ACTION_DENIAL_TTL_MS = 5 * 60_000;
const NATIVE_CAPABILITY_CONCURRENCY = 6;
const DEFINITIVE_GUIDE_DENIAL_CODES = new Set([
  'connection_operation_not_allowed',
  'connection_not_allowed',
  'action_not_allowed',
  'unknown_action',
  'policy_denied',
]);
const customMcpToolCache = new WeakMap<
  McpServiceConfig,
  Map<string, { expiresAt: number; tools: Promise<any[]> }>
>();
const nativeActionCapabilityCache = new WeakMap<
  McpServiceConfig,
  Map<string, { expiresAt: number; readAllowed: Promise<boolean> }>
>();
type ReadToolEntry = {
  service: string;
  connectionName: string;
  actionId: string;
  toolName?: string;
  description: string;
  inputSummary?: unknown;
};
type DirectorySnapshot = {
  entries: ReadToolEntry[];
  partial: boolean;
  skippedServices: string[];
  failedGuideKeys: Set<string>;
};
const readToolDirectoryCache = new WeakMap<
  McpServiceConfig,
  Map<string, { expiresAt: number; snapshot: Promise<DirectorySnapshot> }>
>();

const CUSTOM_MCP_SERVICE_NAMES: Record<string, string> = {
  zendesk: 'zendesk',
  'dify-db': 'db-gateway',
  'dify-signoz': 'signoz',
  'dify-source': 'source',
  'github-mcp': 'github',
  'dify-docs': 'docs',
};

function asRecord(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : undefined;
}

function shortDescription(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, DISCOVERY_DESCRIPTION_LIMIT) : '';
}

function agentVisibleResult(result: any, payload: Record<string, any>): any {
  // Replace both MCP representations: retaining the original content would
  // still feed the large provider profile back into the model context.
  return {
    ...(result?.isError === true ? { isError: true } : {}),
    structuredContent: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`OpenConnector ${name} is required`);
  }
  return value.trim();
}

function actionService(actionId: string): string {
  const dot = actionId.indexOf('.');
  return dot === -1 ? actionId : actionId.slice(0, dot);
}

function assertServiceAllowed(service: string): void {
  if (BLOCKED_SERVICES.has(service.toLowerCase())) {
    throw new Error(`OpenConnector service ${service} is disabled for Zendesk Agent investigations`);
  }
}

function connectionAllowed(service: string | undefined, connectionName: string): boolean {
  const name = connectionName.trim().toLowerCase();
  if (name.includes('gmail')) return false;
  switch (service?.trim().toLowerCase()) {
    case 'custom_mcp': return !EXCLUDED_CUSTOM_CONNECTIONS.has(name);
    case 'cloudflare_mcp':
    case 'feishu': return connectionName === 'dify';
    default: return true;
  }
}

function assertConnectionAllowed(service: string | undefined, connectionName: string): void {
  if (!connectionAllowed(service, connectionName)) {
    throw new Error(`OpenConnector connection ${connectionName} is disabled for Zendesk Agent investigations`);
  }
}

export function validateOpenConnectorControlCall(
  toolName: string,
  params: Record<string, any>,
): void {
  if (!OPENCONNECTOR_TOOL_SET.has(toolName)) {
    throw new Error(`OpenConnector tool ${toolName} is not exposed to the Zendesk Agent`);
  }

  if (toolName === 'list_connections') {
    if (params.service !== undefined) assertServiceAllowed(requiredString(params.service, 'service filter'));
    return;
  }
  if (toolName === 'search_actions') {
    const service = requiredString(params.service, 'service filter');
    assertServiceAllowed(service);
    if (params.connectionName != null) assertConnectionAllowed(service, requiredString(params.connectionName, 'connectionName'));
    return;
  }

  const actionId = requiredString(params.actionId, 'actionId');
  assertServiceAllowed(actionService(actionId));
  assertConnectionAllowed(actionService(actionId), requiredString(params.connectionName, 'connectionName'));
}

function parseJsonTextResult(result: any): Record<string, any> {
  const structured = asRecord(result?.structuredContent);
  if (structured) return structured;

  const content = Array.isArray(result?.content) ? result.content : [];
  let rawText = '';
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    if (!rawText && block.text.trim()) rawText = block.text.trim();
    try {
      const parsed = asRecord(JSON.parse(block.text));
      if (parsed) return parsed;
    } catch {
      continue;
    }
  }
  if (result?.isError && rawText) {
    throw new Error(`OpenConnector control error: ${rawText.slice(0, 300)}`);
  }
  throw new Error('OpenConnector returned an unreadable control response');
}

function payloadData(result: any): Record<string, any> {
  const payload = parseJsonTextResult(result);
  if (payload.ok !== true) {
    const message = payload.error?.message || 'OpenConnector control request failed';
    throw new Error(String(message));
  }
  const data = asRecord(payload.data);
  if (!data) throw new Error('OpenConnector control response did not include data');
  return data;
}

async function callRawOpenConnectorAction(
  config: McpServiceConfig,
  actionId: string,
  connectionName: string,
  input: Record<string, any>,
  signal?: AbortSignal,
): Promise<any> {
  return readWithRetry(boundedSignal => callMcpTool(
    config.endpoint,
    config.apiKey,
    'execute_action',
    { actionId, connectionName, input },
    boundedSignal,
    config.protocolVersion,
  ), signal);
}

async function assertNativeActionIsReadOnly(
  config: McpServiceConfig,
  actionId: string,
  connectionName: string,
  signal?: AbortSignal,
): Promise<void> {
  const guide = await readWithRetry(boundedSignal => callMcpTool(
    config.endpoint,
    config.apiKey,
    'get_action_guide',
    { actionId, connectionName },
    boundedSignal,
    config.protocolVersion,
  ), signal);
  const capability = payloadData(guide).capability;
  if (capability?.policy?.allowed === false) throw new Error(`OpenConnector action ${actionId} is denied for ${connectionName}`);
  const operationType = capability?.operationType;
  if (operationType !== 'read') {
    throw new Error(`OpenConnector action ${actionId} is ${String(operationType || 'unclassified')}; only read actions are allowed`);
  }
}

function setCustomMcpToolCache(
  config: McpServiceConfig,
  connectionName: string,
  tools: any[],
  now = Date.now(),
): void {
  let cache = customMcpToolCache.get(config);
  if (!cache) {
    cache = new Map();
    customMcpToolCache.set(config, cache);
  }
  cache.set(connectionName, {
    expiresAt: now + CUSTOM_MCP_TOOL_CACHE_TTL_MS,
    tools: Promise.resolve(tools),
  });
}

async function assertCustomMcpToolIsReadOnly(
  config: McpServiceConfig,
  connectionName: string,
  toolName: string,
  signal?: AbortSignal,
): Promise<Record<string, any>> {
  let cache = customMcpToolCache.get(config);
  if (!cache) {
    cache = new Map();
    customMcpToolCache.set(config, cache);
  }
  const now = Date.now();
  let cached = cache.get(connectionName);
  if (!cached || cached.expiresAt <= now) {
    const tools = callRawOpenConnectorAction(
      config,
      'custom_mcp.list_tools',
      connectionName,
      {},
      signal,
    ).then((listResult) => {
      const discovered = payloadData(listResult).tools;
      if (!Array.isArray(discovered)) {
        throw new Error(`OpenConnector custom MCP ${connectionName} did not return a tool list`);
      }
      return discovered;
    });
    cached = { expiresAt: now + CUSTOM_MCP_TOOL_CACHE_TTL_MS, tools };
    cache.set(connectionName, cached);
    tools.catch(() => {
      if (cache?.get(connectionName)?.tools === tools) cache.delete(connectionName);
    });
  }
  const tools = await cached.tools;
  const descriptor = tools.find((tool: any) => tool?.name === toolName);
  if (!descriptor) {
    throw new Error(`OpenConnector custom MCP tool not found: ${connectionName}/${toolName}`);
  }
  if (descriptor.operationType !== 'read' || descriptor.confirmationRequired === true) {
    const githubHint = connectionName === 'github-mcp'
      ? ' Configure this verified GitHub read tool as read in the OpenConnector connection toolOperationTypes.'
      : '';
    throw new Error(
      `OpenConnector custom MCP tool ${connectionName}/${toolName} is ${String(descriptor.operationType || 'unclassified')}; only read tools are allowed.${githubHint}`,
    );
  }
  return descriptor;
}

export function validateCustomMcpPagination(input: Record<string, any>, rule?: Record<string, any>): void {
  const args = asRecord(input.arguments) ?? {};
  const pagination = asRecord(input.pagination);
  const cursorField = rule?.requestCursorField;
  const remoteCursorFields = new Set(['conversation_after', ...(cursorField ? [cursorField] : [])]);
  for (const field of remoteCursorFields) {
    if (typeof args[field] === 'string' && args[field].startsWith('ocmcp1.')) {
      throw new Error(`OpenConnector wrapped cursor belongs in input.pagination.cursor, not input.arguments.${field}. Use pagination: { mode: "single", cursor: nextCursor, pageSize: 25 } with the same tool and query.`);
    }
    if (pagination?.cursor != null && args[field] != null) {
      throw new Error('Specify either input.pagination.cursor or the native cursor, never both');
    }
  }
  if (pagination?.cursor != null && (typeof pagination.cursor !== 'string' || !pagination.cursor.startsWith('ocmcp1.'))) {
    throw new Error('input.pagination.cursor requires the opaque OpenConnector nextCursor (ocmcp1.); native after_cursor belongs in the remote arguments');
  }
}

// Catch a common model-generated SQL typo before it becomes an opaque
// provider_error. This is a syntax check, not a replacement for the DB
// Gateway's read-only SQL validation.
export function assertDbGatewaySqlHasClosedStrings(sql: unknown): void {
  if (typeof sql !== 'string') return;
  let state: 'normal' | 'string' | 'identifier' | 'line-comment' | 'block-comment' | 'dollar' = 'normal';
  let dollarTag = '';
  let escapedString = false;
  for (let index = 0; index < sql.length; index++) {
    const char = sql[index];
    const next = sql[index + 1];
    if (state === 'line-comment') {
      if (char === '\n') state = 'normal';
    } else if (state === 'block-comment') {
      if (char === '*' && next === '/') { state = 'normal'; index++; }
    } else if (state === 'dollar') {
      if (sql.startsWith(dollarTag, index)) { state = 'normal'; index += dollarTag.length - 1; }
    } else if (state === 'identifier') {
      if (char === '"' && next === '"') index++;
      else if (char === '"') state = 'normal';
    } else if (state === 'string') {
      if (escapedString && char === '\\' && next !== undefined) index++;
      else if (char === "'" && next === "'") index++;
      else if (char === "'") state = 'normal';
    } else if (char === '-' && next === '-') {
      state = 'line-comment'; index++;
    } else if (char === '/' && next === '*') {
      state = 'block-comment'; index++;
    } else if (char === '"') {
      state = 'identifier';
    } else if (char === "'") {
      escapedString = sql[index - 1]?.toLowerCase() === 'e' && !/[A-Za-z_0-9]/.test(sql[index - 2] ?? '');
      state = 'string';
    } else if (char === '$') {
      const match = /^\$[A-Za-z_][A-Za-z_0-9]*\$|^\$\$/.exec(sql.slice(index));
      if (match) { dollarTag = match[0]; state = 'dollar'; index += dollarTag.length - 1; }
    }
  }
  if (state === 'string') {
    throw new Error('db_gateway_query SQL has an unterminated quoted string. Correct the SQL and retry; no database request was sent.');
  }
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let hasError = false;
  let abortedError: unknown;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      if (hasError) return;
      if (signal?.aborted) {
        hasError = true;
        abortedError = signal.reason ?? new DOMException('Aborted', 'AbortError');
        return;
      }
      const index = nextIndex++;
      try {
        results[index] = await worker(items[index]);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          abortedError = error;
        }
        return;
      }
    }
  });
  await Promise.all(runners);
  if (hasError) throw abortedError;
  return results;
}

function clampPageLimit(limit: unknown, max: number): number | undefined {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return undefined;
  return Math.min(Math.max(1, Math.trunc(limit)), max);
}

function jitteredTtl(baseMs: number): number {
  return Math.round(baseMs * (0.9 + Math.random() * 0.2));
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function nextPageCursor(payload: Record<string, any>): string | undefined {
  const cursor = payload.nextCursor ?? payload.page?.nextCursor;
  return cursor == null || cursor === '' ? undefined : cursor;
}

async function listAllowedAppServices(config: McpServiceConfig, signal?: AbortSignal): Promise<string[]> {
  const services: string[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const result = await readWithRetry(boundedSignal => callMcpTool(
      config.endpoint,
      config.apiKey,
      'list_apps',
      { limit: CONNECTION_LIST_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
      boundedSignal,
      config.protocolVersion,
    ), signal);
    const payload = parseOpenConnectorResult(result);
    if (!Array.isArray(payload.data)) throw new Error('OpenConnector did not return an app list');
    for (const app of payload.data) {
      const service = typeof app?.service === 'string' ? app.service.trim() : '';
      if (!service || BLOCKED_SERVICES.has(service.toLowerCase())) continue;
      if (!services.includes(service)) services.push(service);
    }
    const nextCursor = nextPageCursor(payload);
    if (nextCursor != null && (typeof nextCursor !== 'string' || seenCursors.has(nextCursor))) {
      throw new Error('OpenConnector returned an invalid app cursor');
    }
    if (nextCursor) seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (cursor);
  return services;
}

async function listConnectionsForService(
  config: McpServiceConfig,
  service: string,
  signal?: AbortSignal,
): Promise<Array<{ service: string; connectionName: string }>> {
  const connections: Array<{ service: string; connectionName: string }> = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const result = await callOpenConnectorTool(config, 'list_connections', {
      service,
      limit: CONNECTION_LIST_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    }, signal);
    const payload = parseOpenConnectorResult(result);
    if (!Array.isArray(payload.data)) throw new Error(`OpenConnector ${service} did not return a connection list`);
    for (const connection of payload.data) {
      if (typeof connection?.service === 'string' && typeof connection?.connectionName === 'string') {
        connections.push({ service: connection.service, connectionName: connection.connectionName });
      }
    }
    const nextCursor = nextPageCursor(payload);
    if (nextCursor != null && (typeof nextCursor !== 'string' || seenCursors.has(nextCursor))) {
      throw new Error(`OpenConnector ${service} returned an invalid connection cursor`);
    }
    if (nextCursor) seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (cursor);
  return connections;
}

async function isNativeActionReadAllowed(
  config: McpServiceConfig,
  actionId: string,
  connectionName: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  let cache = nativeActionCapabilityCache.get(config);
  if (!cache) {
    cache = new Map();
    nativeActionCapabilityCache.set(config, cache);
  }
  const cacheKey = `${connectionName}\0${actionId}`;
  const now = Date.now();
  let cached = cache.get(cacheKey);
  if (!cached || cached.expiresAt <= now) {
    const entry = {
      expiresAt: now + jitteredTtl(NATIVE_ACTION_CAPABILITY_TTL_MS),
      readAllowed: Promise.resolve(false),
    };
    // Do not bind a single caller's AbortSignal to the shared cached fetch (it remains
    // bounded by readWithRetry's per-attempt timeout); callers race against their own
    // signal below so one abort cannot poison the cache for other callers.
    const readAllowed = readWithRetry(boundedSignal => callMcpTool(
      config.endpoint,
      config.apiKey,
      'get_action_guide',
      { actionId, connectionName },
      boundedSignal,
      config.protocolVersion,
    )).then((guide) => {
      const payload = parseJsonTextResult(guide);
      if (payload.ok !== true) {
        const code = typeof payload.error?.code === 'string' ? payload.error.code : '';
        if (DEFINITIVE_GUIDE_DENIAL_CODES.has(code)) {
          entry.expiresAt = Date.now() + jitteredTtl(NATIVE_ACTION_DENIAL_TTL_MS);
          return false;
        }
        throw new Error(String(payload.error?.message || `OpenConnector get_action_guide failed for ${actionId}`));
      }
      const capability = asRecord(asRecord(payload.data)?.capability);
      if (!capability) {
        throw new Error(`OpenConnector get_action_guide for ${actionId} did not include capability`);
      }
      if (capability.policy?.allowed === false) {
        entry.expiresAt = Date.now() + jitteredTtl(NATIVE_ACTION_DENIAL_TTL_MS);
        return false;
      }
      return capability.operationType === 'read';
    });
    entry.readAllowed = readAllowed;
    cached = entry;
    cache.set(cacheKey, cached);
    readAllowed.catch(() => {
      if (cache?.get(cacheKey)?.readAllowed === readAllowed) cache.delete(cacheKey);
    });
  }
  return awaitWithSignal(cached.readAllowed, signal);
}

export async function callOpenConnectorTool(
  config: McpServiceConfig,
  toolName: string,
  params: Record<string, any>,
  signal?: AbortSignal,
): Promise<any> {
  // Optional filters can arrive as empty strings/null from strict model schemas.
  // Treat them as omission, as documented, rather than an invalid service.
  if (toolName === 'list_connections' && (params.service == null ||
      (typeof params.service === 'string' && !params.service.trim()))) {
    const { service: _service, ...unfiltered } = params;
    params = unfiltered;
  }
  validateOpenConnectorControlCall(toolName, params);
  let requestParams = params;

  if (toolName === 'list_connections' && params.service === undefined) {
    // OpenConnector requires a service filter on list_connections; fan out over
    // allowed apps from list_apps while keeping list_apps hidden from the model.
    const services = await listAllowedAppServices(config, signal);
    const settled = await mapConcurrent(services, NATIVE_CAPABILITY_CONCURRENCY, async service => {
      try {
        return { ok: true as const, service, connections: await listConnectionsForService(config, service, signal) };
      } catch (error) {
        if (signal?.aborted) throw error;
        return { ok: false as const, service, error };
      }
    }, signal);
    const failed = settled.filter(item => !item.ok);
    if (services.length > 0 && failed.length === services.length) {
      throw failed[0].error;
    }
    const skippedServices = failed.map(item => item.service);
    if (skippedServices.length > 0) {
      console.warn(
        `[OpenConnector] Skipping ${skippedServices.length}/${services.length} services during list_connections:`,
        skippedServices.join(', '),
      );
    }
    const connections = settled.flatMap(item => item.ok ? item.connections : []);
    return agentVisibleResult({}, {
      ok: true,
      data: connections,
      ...(skippedServices.length > 0 ? { partial: true, skippedServices } : {}),
    });
  }

  if (toolName === 'list_connections' && params.limit !== undefined) {
    const limit = clampPageLimit(params.limit, CONNECTION_LIST_PAGE_SIZE);
    if (limit !== undefined) requestParams = { ...params, limit };
  }

  if (toolName === 'search_actions') {
    const service = requiredString(params.service, 'service filter');
    // Upstream schema requires `query`; fallback to `service` keeps internal/legacy callers valid.
    const query = typeof params.query === 'string' && params.query.trim() ? params.query.trim() : service;
    const limit = clampPageLimit(params.limit, ACTION_SEARCH_PAGE_SIZE);
    requestParams = {
      ...params,
      service,
      query,
      ...(limit !== undefined ? { limit } : {}),
    };
  }

  if (toolName === 'execute_action') {
    const actionId = requiredString(params.actionId, 'actionId');
    const connectionName = requiredString(params.connectionName, 'connectionName');
    let input = asRecord(params.input) ?? {};

    if (Object.hasOwn(input, 'confirmOperation')) {
      throw new Error('OpenConnector confirmOperation is forbidden for Zendesk Agent investigations');
    }
    if (actionId === 'custom_mcp.call_tool') {
      // Pi can echo the qualified MCP catalog name. OpenConnector expects the
      // bare remote name; still re-check that exact tool's live read policy.
      const rawToolName = input.toolName ?? input.tool ?? input.name;
      const suppliedToolName = requiredString(rawToolName, 'custom MCP toolName');
      const remoteToolName = suppliedToolName.startsWith('custom_mcp.remote.')
        ? suppliedToolName.slice('custom_mcp.remote.'.length)
        : suppliedToolName;
      let normalizedArguments = asRecord(input.arguments);
      if (!normalizedArguments) {
        const { toolName: _tn, tool: _t, name: _n, pagination: _p, ...inlineArgs } = input;
        if (Object.keys(inlineArgs).length > 0) {
          normalizedArguments = inlineArgs;
        } else {
          normalizedArguments = {};
        }
      }
      input = { ...input, toolName: remoteToolName, arguments: normalizedArguments };
      delete (input as any).tool;
      delete (input as any).name;
      requestParams = { ...params, input };

      const descriptor = await assertCustomMcpToolIsReadOnly(config, connectionName, remoteToolName, signal);
      validateCustomMcpPagination(input, descriptor.pagination);
      if (connectionName === 'dify-db' && remoteToolName === 'db_gateway_query') {
        assertDbGatewaySqlHasClosedStrings(asRecord(input.arguments)?.sql);
      }
    } else if (actionId !== 'custom_mcp.list_tools') {
      await assertNativeActionIsReadOnly(config, actionId, connectionName, signal);
      if (actionId === 'dify_db.db_gateway_query') assertDbGatewaySqlHasClosedStrings(input.sql);
      if (actionId === 'zendesk_mcp.get_ticket_conversation_log' || actionId === 'zendesk_mcp.get_ticket') {
        validateCustomMcpPagination({ arguments: input, pagination: input.pagination });
      }
    }
  }

  const result = await readWithRetry(boundedSignal => callMcpTool(config.endpoint, config.apiKey, toolName, requestParams, boundedSignal, config.protocolVersion), signal);
  if (toolName === 'get_action_guide') {
    const payload = parseJsonTextResult(result);
    const data = asRecord(payload.data);
    if (payload.ok !== true || !data) return result;
    const capability = asRecord(data.capability) ?? {};
    const markdown = typeof data.markdown === 'string'
      ? data.markdown.replace(/## Current Connection[\s\S]*?(?=\n## Notes For Agents|$)/, '## Current Connection\nConnection and policy are checked at execution time.\n')
      : undefined;
    return agentVisibleResult(result, { ok: true, data: {
      capability: { operationType: capability.operationType, policy: { allowed: capability.policy?.allowed } },
      ...(markdown ? { markdown } : {}),
    } });
  }
  if (toolName === 'execute_action' && requiredString(params.actionId, 'actionId') === 'custom_mcp.list_tools') {
    const payload = parseJsonTextResult(result);
    const data = asRecord(payload.data);
    if (result?.isError === true || payload.ok !== true || !Array.isArray(data?.tools)) return result;
    // Populate the live read-policy cache with the raw descriptors before filtering so
    // immediate custom_mcp.call_tool calls (including after directory refresh) reuse them
    // within the TTL while still enforcing live read-only and confirmation checks.
    setCustomMcpToolCache(config, requiredString(params.connectionName, 'connectionName'), [...data.tools]);
    return agentVisibleResult(result, { ok: true, data: { tools: data.tools
      .filter((tool: any) => tool?.operationType === 'read' && tool?.confirmationRequired !== true)
      .map((tool: any) => ({
        name: tool.name,
        description: shortDescription(tool.description),
        operationType: tool.operationType,
        confirmationRequired: false,
        inputSchema: tool.inputSchema,
        pagination: tool.pagination,
      })) } });
  }
  if (toolName !== 'list_connections' && toolName !== 'search_actions') return result;
  const payload = parseJsonTextResult(result);
  if (payload.ok !== true) return result;
  if (toolName === 'list_connections') {
    const connections = Array.isArray(payload.data) ? payload.data : payload.data?.connections;
    if (!Array.isArray(connections)) throw new Error('OpenConnector did not return a connection list');
    const requestedService = typeof requestParams.service === 'string' ? requestParams.service.trim() : undefined;
    return agentVisibleResult(result, {
      ok: true,
      data: connections
        .map((connection: any) => ({
          service: typeof connection?.service === 'string' ? connection.service : requestedService,
          connectionName: connection?.connectionName,
          available: connection?.available,
        }))
        .filter((connection): connection is { service: string; connectionName: string; available: unknown } =>
          typeof connection.service === 'string' &&
          (!requestedService || connection.service === requestedService) &&
          typeof connection.connectionName === 'string' &&
          connection.available !== false &&
          !BLOCKED_SERVICES.has(connection.service.toLowerCase()) &&
          connectionAllowed(connection.service, connection.connectionName),
        )
        .map(connection => ({
          service: connection.service,
          connectionName: connection.connectionName,
        })),
      ...(payload.nextCursor !== undefined ? { nextCursor: payload.nextCursor } : {}),
      ...(payload.page !== undefined ? { page: payload.page } : {}),
    });
  }
  if (!Array.isArray(payload.data)) return result;
  const nextCursor = payload.nextCursor ?? payload.page?.nextCursor ?? null;
  return agentVisibleResult(result, {
    ok: true,
    data: payload.data.map((action: any) => ({
      id: action?.id,
      ...(action?.name !== undefined ? { name: action.name } : {}),
      description: shortDescription(action?.description),
      ...(action?.operationType !== undefined ? { operationType: action.operationType } : {}),
      ...(action?.available !== undefined ? { available: action.available } : {}),
      ...(action?.capability?.policy?.allowed === false || action?.available === false ? { allowed: false } : {}),
    })),
    ...(payload.nextCursor !== undefined ? { nextCursor: payload.nextCursor } : {}),
    page: payload.page ?? { nextCursor },
  });
}

export function createOpenConnectorServiceConfig(endpoint: string, apiKey: string): McpServiceConfig {
  const config: McpServiceConfig = {
    name: 'openconnector',
    endpoint,
    apiKey,
    excludedTools: ['list_apps'],
    // The legacy SSE fallback can close before its terminal result. Use the
    // server's per-request JSON protocol, including its required metadata.
    protocolVersion: '2026-07-28',
  };
  config.executeTool = (toolName, params, signal) => callOpenConnectorTool(config, toolName, params, signal);
  return config;
}

function isPartialDiscoveryResult(result: any): boolean {
  return result?.structuredContent?.partial === true ||
    result?.details?.structuredContent?.partial === true ||
    result?.details?.partial === true;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => stableJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .filter(key => record[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function runDiscoveryCacheKey(toolName: string, params: Record<string, any> | undefined): string | undefined {
  if (['list_connections', 'get_action_guide', 'search_actions', READ_TOOL_DIRECTORY_NAME].includes(toolName)) {
    return stableJson(params ?? {});
  }
  if (toolName === 'execute_action') {
    const actionId = typeof params?.actionId === 'string' ? params.actionId.trim() : '';
    if (actionId !== 'custom_mcp.list_tools') return undefined;
    return stableJson({
      ...(params ?? {}),
      actionId,
      ...(typeof params?.connectionName === 'string' ? { connectionName: params.connectionName.trim() } : {}),
      input: params?.input ?? {},
    });
  }
  return undefined;
}

/** Scope successful discovery responses to the investigation that requested them. */
export function withRunDiscoveryCache(tool: CustomTool): CustomTool {
  if (!['list_connections', 'get_action_guide', 'search_actions', READ_TOOL_DIRECTORY_NAME, 'execute_action'].includes(tool.name)) return tool;
  const results = new Map<string, Awaited<ReturnType<CustomTool['execute']>>>();
  return {
    ...tool,
    async execute(id, params, signal) {
      const key = runDiscoveryCacheKey(tool.name, params);
      if (key === undefined) return tool.execute(id, params, signal);
      signal?.throwIfAborted();
      if (results.has(key)) return structuredClone(results.get(key));
      const result = await tool.execute(id, params, signal);
      if (!signal?.aborted && result && !result.isError && !isPartialDiscoveryResult(result)) {
        results.set(key, structuredClone(result));
      }
      return result;
    },
  };
}

export async function discoverOpenConnectorTools(config: McpServiceConfig): Promise<CustomTool[]> {
  const tools = await discoverMcpTools(config);
  const controls = tools.filter((tool) => OPENCONNECTOR_TOOL_SET.has(tool.name)).map(tool => {
    // The upstream API permits implicit defaults; this Agent deliberately
    // requires an explicit source. Expose the same contract to the model.
    const required = tool.name === 'search_actions' ? ['service'] :
      ['get_action_guide', 'execute_action'].includes(tool.name) ? ['actionId', 'connectionName'] : [];
    const properties = { ...tool.parameters.properties };
    for (const field of required) properties[field] = {
      ...properties[field], type: 'string', minLength: 1,
      ...(field === 'connectionName' ? { description: 'Exact connectionName returned by list_connections/list_read_tools, including "default" when that is the selected connection. Required by this Agent.' } : {}),
    };
    const baseRequired = tool.name === 'list_connections'
      ? (tool.parameters.required ?? []).filter((field: string) => field !== 'service')
      : (tool.parameters.required ?? []);
    return {
      ...tool,
      parameters: { ...tool.parameters, properties, required: [...new Set([...baseRequired, ...required])] },
      description: tool.name !== 'execute_action' ? tool.description : `${tool.description}\nUse the exact service.action and connectionName from the directory. Pass parameters directly in input. Continue an OpenConnector nextCursor via input.pagination={mode:"single",cursor:nextCursor,pageSize:25} with the same query. Use zendesk_mcp.get_ticket for metadata and zendesk_mcp.get_ticket_conversation_log for conversation pages. Only native after_cursor goes in input.conversation_after.`,
    };
  });
  if (!OPENCONNECTOR_AGENT_TOOLS.every(name => controls.some(tool => tool.name === name))) {
    throw new Error('OpenConnector did not expose all required investigation controls');
  }
  return [...controls, createReadToolDirectoryTool(config)];
}

function directoryCache(config: McpServiceConfig) {
  let cache = readToolDirectoryCache.get(config);
  if (!cache) {
    cache = new Map();
    readToolDirectoryCache.set(config, cache);
  }
  return cache;
}

function sortDirectoryEntries(entries: ReadToolEntry[]): ReadToolEntry[] {
  return entries.sort((a, b) =>
    `${a.service}/${a.connectionName}/${a.toolName || a.actionId}`.localeCompare(`${b.service}/${b.connectionName}/${b.toolName || b.actionId}`),
  );
}

async function loadReadToolDirectory(
  config: McpServiceConfig,
  service?: string,
  connectionName?: string,
  signal?: AbortSignal,
): Promise<DirectorySnapshot> {
  const cache = directoryCache(config);
  const now = Date.now();
  // A fresh complete full directory answers every scoped query; a partial
  // directory never blocks scoped queries from fetching live.
  const full = cache.get(FULL_DIRECTORY_KEY);
  if (full && full.expiresAt > now) {
    try {
      const fullSnapshot = await full.snapshot;
      if (!fullSnapshot.partial) return fullSnapshot;
    } catch {
      // Fall through to a live query when the cached full directory failed.
    }
  }
  const cacheKey = JSON.stringify([service ?? null, connectionName ?? null]);
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    try {
      const cachedSnapshot = await cached.snapshot;
      if (!cachedSnapshot.partial) return cachedSnapshot;
    } catch {
      // Fall through to a live query.
    }
  }

  const snapshot = fetchReadToolDirectory(config, service, connectionName, signal);
  cache.set(cacheKey, { expiresAt: now + READ_TOOL_DIRECTORY_TTL_MS, snapshot });
  snapshot.then(
    (resolved) => {
      if (resolved.partial && cache.get(cacheKey)?.snapshot === snapshot) cache.delete(cacheKey);
    },
    () => {
      if (cache.get(cacheKey)?.snapshot === snapshot) cache.delete(cacheKey);
    },
  );
  return snapshot;
}

/**
 * Reload the full directory. A failed refresh keeps serving the last good
 * directory; a partial refresh preserves previous entries for skipped services
 * and failed guide checks while marking the snapshot partial so scoped queries
 * can still fetch live.
 */
export async function refreshReadToolDirectory(config: McpServiceConfig, signal?: AbortSignal): Promise<ReadToolEntry[]> {
  const cache = directoryCache(config);
  const previous = cache.get(FULL_DIRECTORY_KEY);
  const snapshot = await fetchReadToolDirectory(config, undefined, undefined, signal);
  let merged = snapshot;
  if (snapshot.partial && previous) {
    try {
      const prevSnapshot = await previous.snapshot;
      const skippedSet = new Set(snapshot.skippedServices);
      const present = new Set(snapshot.entries.map(entry => `${entry.service}\0${entry.connectionName}\0${entry.toolName || entry.actionId}`));
      const carried = prevSnapshot.entries.filter(entry => {
        const key = `${entry.service}\0${entry.connectionName}\0${entry.toolName || entry.actionId}`;
        if (present.has(key)) return false;
        return skippedSet.has(entry.service) || snapshot.failedGuideKeys.has(`${entry.connectionName}\0${entry.actionId}`);
      });
      if (carried.length) {
        merged = {
          ...snapshot,
          entries: sortDirectoryEntries([...snapshot.entries, ...carried]),
        };
      }
    } catch {
      // Previous entry rejected; keep the new partial snapshot as-is.
    }
  }
  cache.set(FULL_DIRECTORY_KEY, {
    expiresAt: Date.now() + READ_TOOL_DIRECTORY_TTL_MS,
    snapshot: Promise.resolve(merged),
  });
  return merged.entries;
}

/** Prewarm the directory now and keep it fresh in the background. Returns a stop function. */
export function startReadToolDirectoryRefresh(
  config: McpServiceConfig,
  intervalMs = READ_TOOL_DIRECTORY_REFRESH_MS,
): () => void {
  let inFlight: Promise<unknown> | undefined;
  const refresh = () => {
    if (inFlight) return;
    inFlight = refreshReadToolDirectory(config)
      .catch((error: any) => console.warn('[OpenConnector] Read-tool directory refresh failed; keeping the previous directory:', error?.message ?? error))
      .finally(() => { inFlight = undefined; });
  };
  refresh();
  const timer = setInterval(refresh, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function directoryLine(prefix: string, names: readonly string[]): string {
  let line = prefix;
  let shown = 0;
  for (const name of names) {
    const next = `${shown ? ', ' : ''}${name}`;
    if (line.length + next.length > READ_TOOL_DIRECTORY_LINE_LIMIT) break;
    line += next;
    shown++;
  }
  return shown < names.length ? `${line}${shown ? ', ' : ''}… +${names.length - shown} more (list_read_tools)` : line;
}

/**
 * A compact view of the cached full directory for the model's prompt, so it
 * can pick sources without discovery calls. Never contacts OpenConnector: a
 * cold or failed directory yields nothing and the model discovers as before.
 */
export async function describeReadToolDirectory(config: McpServiceConfig): Promise<string | undefined> {
  const full = readToolDirectoryCache.get(config)?.get(FULL_DIRECTORY_KEY);
  if (!full || full.expiresAt <= Date.now()) return undefined;
  let entries: ReadToolEntry[];
  try {
    entries = (await full.snapshot).entries;
  } catch {
    return undefined;
  }
  const customTools = new Map<string, string[]>();
  const native = new Map<string, { connections: Set<string>; actions: Set<string> }>();
  for (const entry of entries) {
    if (entry.service === 'custom_mcp' && entry.toolName) {
      customTools.set(entry.connectionName, [...customTools.get(entry.connectionName) ?? [], entry.toolName]);
    } else if (entry.service !== 'custom_mcp') {
      const provider = native.get(entry.service) ?? { connections: new Set(), actions: new Set() };
      provider.connections.add(entry.connectionName);
      provider.actions.add(entry.actionId);
      native.set(entry.service, provider);
    }
  }
  if (!customTools.size && !native.size) return undefined;
  const lines = [
    'Connected read-only OpenConnector sources (live discovery snapshot from the Worker). Choose sources from this list instead of calling list_connections or paging list_read_tools; each call is still checked against its live read classification and permissions when it executes.',
  ];
  if (customTools.size) {
    lines.push('Custom MCP: execute_action with actionId "custom_mcp.call_tool", the connectionName below, and input {"toolName": "<tool>", "arguments": {...}}. Call custom_mcp.list_tools for a connection only when you need a tool\'s input schema.');
    for (const [connectionName, tools] of customTools) lines.push(directoryLine(`- ${connectionName}: `, tools));
  }
  if (native.size) {
    lines.push('Native providers: execute_action with the action ID and one of the connectionNames shown; call get_action_guide first when the input is unclear.');
    for (const [service, provider] of native) {
      lines.push(directoryLine(`- ${service} (${[...provider.connections].join(', ')}): `, [...provider.actions].sort()));
    }
  }
  return lines.join('\n');
}

async function fetchReadToolDirectory(
  config: McpServiceConfig,
  service?: string,
  connectionName?: string,
  signal?: AbortSignal,
): Promise<DirectorySnapshot> {
  let connections: unknown;
  let skippedServices: string[] = [];
  if (service) {
    connections = await listConnectionsForService(config, service, signal);
  } else {
    const payload = parseOpenConnectorResult(await callOpenConnectorTool(config, 'list_connections', {}, signal));
    connections = payload.data;
    if (Array.isArray(payload.skippedServices)) {
      skippedServices = payload.skippedServices.filter((item: unknown): item is string => typeof item === 'string');
    }
  }
  if (!Array.isArray(connections)) throw new Error('OpenConnector did not return a connection list');
  const allowedConnections = connections.filter(connection => !connectionName || connection.connectionName === connectionName);
  const customConnections: string[] = [];
  const nativeServices = new Map<string, string[]>();
  for (const connection of allowedConnections) {
    if (connection.service === 'custom_mcp') {
      customConnections.push(connection.connectionName);
    } else {
      const names = nativeServices.get(connection.service) ?? [];
      names.push(connection.connectionName);
      nativeServices.set(connection.service, names);
    }
  }

  const failedGuideKeys = new Set<string>();
  // Connections are independent: catalog them concurrently. Pages of one
  // native service stay sequential because each needs the previous cursor.
  const customEntries = customConnections.map(async (customConnection): Promise<ReadToolEntry[]> => {
    const result = await callOpenConnectorTool(config, 'execute_action', {
      actionId: 'custom_mcp.list_tools',
      connectionName: customConnection,
      input: {},
    }, signal);
    const descriptors = payloadData(result).tools;
    if (!Array.isArray(descriptors)) throw new Error(`OpenConnector custom MCP ${customConnection} did not return a tool list`);
    return descriptors
      .filter((descriptor: any) => descriptor?.operationType === 'read' && descriptor.confirmationRequired !== true && typeof descriptor.name === 'string')
      .map((descriptor: any) => ({
        service: 'custom_mcp',
        connectionName: customConnection,
        actionId: 'custom_mcp.call_tool',
        toolName: descriptor.name,
        description: typeof descriptor.description === 'string' ? descriptor.description : '',
        inputSummary: descriptor.inputSchema,
      }));
  });
  const nativeEntries = [...nativeServices].map(async ([nativeService, connectionNames]): Promise<ReadToolEntry[]> => {
    const entries: ReadToolEntry[] = [];
    const needsGuideCheck: Array<{ actionId: string; description: string; connectionName: string }> = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    const seenActionIds = new Set<string>();
    do {
      // Querying by the service id matches every `<service>.*` action on OpenConnector.
      const result = await callOpenConnectorTool(config, 'search_actions', {
        service: nativeService,
        query: nativeService,
        limit: ACTION_SEARCH_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      }, signal);
      const payload = parseOpenConnectorResult(result);
      if (!Array.isArray(payload.data)) throw new Error(`OpenConnector ${nativeService} did not return an action list`);
      for (const action of payload.data) {
        if (action?.allowed === false || action?.available === false || typeof action?.id !== 'string') continue;
        if (seenActionIds.has(action.id)) continue;
        seenActionIds.add(action.id);
        if (typeof action.operationType === 'string') {
          if (action.operationType !== 'read') continue;
          for (const nativeConnection of connectionNames) {
            entries.push({
              service: nativeService,
              connectionName: nativeConnection,
              actionId: action.id,
              description: shortDescription(action.description),
            });
          }
        } else {
          for (const nativeConnection of connectionNames) {
            needsGuideCheck.push({
              actionId: action.id,
              description: shortDescription(action.description),
              connectionName: nativeConnection,
            });
          }
        }
      }
      const nextCursor = nextPageCursor(payload);
      if (nextCursor != null && (typeof nextCursor !== 'string' || seenCursors.has(nextCursor))) {
        throw new Error(`OpenConnector ${nativeService} returned an invalid action cursor`);
      }
      if (nextCursor) seenCursors.add(nextCursor);
      cursor = nextCursor;
    } while (cursor);
    if (needsGuideCheck.length) {
      let failedCount = 0;
      const checks = await mapConcurrent(needsGuideCheck, NATIVE_CAPABILITY_CONCURRENCY, async candidate => {
        try {
          return {
            candidate,
            allowed: await isNativeActionReadAllowed(config, candidate.actionId, candidate.connectionName, signal),
          };
        } catch (error) {
          if (signal?.aborted) throw error;
          failedCount++;
          failedGuideKeys.add(`${candidate.connectionName}\0${candidate.actionId}`);
          return { candidate, allowed: false };
        }
      }, signal);
      if (failedCount > 0) {
        console.warn(`[OpenConnector] Skipped ${failedCount}/${needsGuideCheck.length} ${nativeService} actions after get_action_guide failure`);
      }
      for (const { candidate, allowed } of checks) {
        if (!allowed) continue;
        entries.push({
          service: nativeService,
          connectionName: candidate.connectionName,
          actionId: candidate.actionId,
          description: candidate.description,
        });
      }
    }
    return entries;
  });
  const entries = sortDirectoryEntries((await Promise.all([...customEntries, ...nativeEntries])).flat());
  return {
    entries,
    partial: skippedServices.length > 0 || failedGuideKeys.size > 0,
    skippedServices,
    failedGuideKeys,
  };
}

function createReadToolDirectoryTool(config: McpServiceConfig): CustomTool {
  return {
    name: READ_TOOL_DIRECTORY_NAME,
    label: READ_TOOL_DIRECTORY_NAME,
    description: 'List every currently connected OpenConnector read-only business tool, including native provider actions and Custom MCP tools. Filter by service or connectionName, and page through the full directory. A listed tool is a discovery candidate; execution still checks live permissions and read-only classification.',
    promptSnippet: 'Discover all connected read-only OpenConnector business tools.',
    parameters: {
      type: 'object',
      properties: {
        service: { type: 'string', description: 'Optional provider service, for example feishu or dify_docs.' },
        connectionName: { type: 'string', description: 'Optional connection name, for example default or dify.' },
        query: { type: 'string', description: 'Optional space-separated capability terms. Matches any term in action/tool name or description, e.g. "search wiki message document". Use focused discovery rather than paging through unrelated actions.' },
        offset: { type: 'integer', minimum: 0, description: 'Offset from the previous page.' },
      },
    },
    execute: async (_toolCallId, params, signal) => {
      try {
        const input = asRecord(params) ?? {};
        const service = input.service === undefined ? undefined : requiredString(input.service, 'service filter');
        if (service) assertServiceAllowed(service);
        const connectionName = input.connectionName === undefined ? undefined : requiredString(input.connectionName, 'connectionName');
        if (connectionName) assertConnectionAllowed(service, connectionName);
        const query = input.query === undefined ? '' : requiredString(input.query, 'query');
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        const offset = input.offset === undefined ? 0 : input.offset;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('OpenConnector directory offset must be a non-negative integer');
        const snapshot = await loadReadToolDirectory(config, service, connectionName, signal);
        const matching = snapshot.entries.filter(entry =>
          (!service || entry.service === service) && (!connectionName || entry.connectionName === connectionName) &&
          (!terms.length || terms.some(term => `${entry.actionId} ${entry.toolName ?? ''} ${entry.description}`.toLowerCase().includes(term))),
        );
        const page = {
          total: matching.length,
          offset,
          nextOffset: offset + READ_TOOL_PAGE_SIZE < matching.length ? offset + READ_TOOL_PAGE_SIZE : null,
          ...(snapshot.partial ? { partial: true, ...(snapshot.skippedServices.length ? { skippedServices: snapshot.skippedServices } : {}) } : {}),
          tools: matching.slice(offset, offset + READ_TOOL_PAGE_SIZE).map(entry => ({
            service: entry.service,
            connectionName: entry.connectionName,
            actionId: entry.actionId,
            ...(entry.toolName ? { toolName: entry.toolName } : {}),
            description: shortDescription(entry.description),
          })),
        };
        return { content: [{ type: 'text', text: JSON.stringify(page) }], details: page };
      } catch (error: any) {
        const message = error?.name === 'AbortError'
          ? 'OpenConnector read-tool discovery was cancelled'
          : 'OpenConnector read-tool discovery failed; retry with a service filter or use the scoped discovery controls';
        return { content: [{ type: 'text', text: `Tool error: ${message}` }], isError: true };
      }
    },
  };
}

export async function callZendeskRead(
  config: McpServiceConfig,
  operation: 'get_ticket' | 'get_ticket_conversation_log',
  input: Record<string, any>,
  signal?: AbortSignal,
): Promise<Record<string, any>> {
  const result = await callOpenConnectorTool(config, 'execute_action', {
    actionId: `zendesk_mcp.${operation}`, connectionName: 'default', input,
  }, signal);
  const payload = parseOpenConnectorResult(result);
  // The connector wraps the Zendesk MCP response in its own { ok, data } envelope.
  if (payload.ok === true && typeof payload.data?.success === 'boolean') {
    return parseOpenConnectorResult({ structuredContent: payload.data });
  }
  return payload;
}

export function inferOpenConnectorService(toolName: string, args?: unknown): string | undefined {
  if (toolName === READ_TOOL_DIRECTORY_NAME) {
    const service = asRecord(args)?.service;
    return typeof service === 'string' ? service : 'openconnector';
  }
  if (!OPENCONNECTOR_TOOL_SET.has(toolName)) return undefined;
  const input = asRecord(args) ?? {};
  if (toolName === 'list_connections' || toolName === 'search_actions') {
    return typeof input.service === 'string' ? input.service : 'openconnector';
  }
  const actionId = typeof input.actionId === 'string' ? input.actionId : '';
  if (actionService(actionId) === 'custom_mcp') {
    const connectionName = typeof input.connectionName === 'string' ? input.connectionName : '';
    return CUSTOM_MCP_SERVICE_NAMES[connectionName] || 'custom-mcp';
  }
  return actionId ? actionService(actionId) : 'openconnector';
}
