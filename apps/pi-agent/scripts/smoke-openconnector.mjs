// Read-only Pi tool-path smoke test. Prints only tool names, counts, and status.
// It never starts a Worker, posts to Zendesk, or outputs tool payloads/secrets.
import { existsSync } from 'node:fs';
import dotenv from 'dotenv';
import { createOpenConnectorServiceConfig, discoverOpenConnectorTools } from '../dist/openconnector.js';
import { normalizeToolResult } from '../dist/tool-result.js';

const ticketId = Number(process.argv[2]);
if (!Number.isSafeInteger(ticketId) || ticketId <= 0) {
  throw new Error('Usage: node scripts/smoke-openconnector.mjs <approved-test-ticket-id>');
}
const credentialsPath = process.env.CASEWORK_CREDENTIALS_FILE || '/app/credentials.env';
if (existsSync(credentialsPath)) dotenv.config({ path: credentialsPath });
const mcpUrl = process.env.CASEWORK_OPENCONNECTOR_MCP_URL;
if (!mcpUrl) throw new Error('CASEWORK_OPENCONNECTOR_MCP_URL is required');
const token = process.env.CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME;
if (!token) throw new Error('OpenConnector runtime token is not configured');

const config = createOpenConnectorServiceConfig(mcpUrl, token);
const tools = await discoverOpenConnectorTools(config);
const byName = (name) => {
  const tool = tools.find(item => item.name === name);
  if (!tool) throw new Error(`Pi Agent control ${name} is missing`);
  return tool;
};
const connectionsTool = byName('list_connections');
const directoryTool = byName('list_read_tools');
const executeTool = byName('execute_action');
const payloadOf = (result) => result.details?.structuredContent ||
  JSON.parse(result.details?.content?.find(block => block.type === 'text')?.text || '{}');
const connectionResult = await connectionsTool.execute('smoke-connections', {});
if (connectionResult.isError) throw new Error('Pi Agent cannot list OpenConnector connections');
const connections = payloadOf(connectionResult).data;
if (!Array.isArray(connections) || connections.some(item =>
  ['gmail', 'feishu_custom_bot', 'binance_mcp', 'flux_mcp', 'helm_watchdog', 'zendesk_kg_mcp'].includes(item.service) ||
  item.connectionName?.toLowerCase().includes('gmail'))) {
  throw new Error('OpenConnector returned an invalid or excluded connection');
}

let directoryFailures = 0;
for (const { service, connectionName } of connections) {
  const entries = [];
  let failed = false;
  let offset = 0;
  do {
    const page = await directoryTool.execute('smoke-directory', { service, connectionName, offset }, AbortSignal.timeout(150_000));
    if (page.isError) { failed = true; break; }
    entries.push(...page.details.tools);
    offset = page.details.nextOffset;
  } while (offset !== null);
  console.log(JSON.stringify({ phase: 'directory', service, connectionName,
    readTools: entries.length, status: !failed && entries.length > 0 ? 'passed' : 'failed' }));
  if (failed || entries.length === 0) directoryFailures++;
}

let executionFailures = 0;
async function executeRead(service, connectionName, actionId, input) {
  const started = Date.now();
  try {
    const result = await executeTool.execute('smoke-read', {
      actionId, connectionName, input,
    }, AbortSignal.timeout(150_000));
    const { status, data } = normalizeToolResult(result, result.isError === true);
    console.log(JSON.stringify({ phase: 'execute', service, connectionName,
      tool: actionId, status, elapsedMs: Date.now() - started }));
    if (status !== 'succeeded') executionFailures++;
    return status === 'succeeded' ? data : undefined;
  } catch (error) {
    executionFailures++;
    console.log(JSON.stringify({ phase: 'execute', service, connectionName,
      tool: actionId, status: 'failed', errorName: error?.name || 'Error' }));
    return undefined;
  }
}
const read = (actionId, input) => executeRead(actionId.split('.')[0], 'default', actionId, input);

await read('dify_db.db_gateway_query', { database: 'prod', sql: 'SELECT 1 AS healthcheck' });
await read('dify_db.db_gateway_query', { database: 'billing', sql: 'SELECT 1 AS healthcheck' });
await read('dify_docs.official_docs_search', { source: 'official_docs_community', edition: 'cloud', query: 'education credits', limit: 1 });
await read('dify_signoz.signoz_list_services', { limit: 1 });
await read('dify_source.repo_status', {});
const repo = 'langgenius/dify';
await read('github_mcp.github_code_search', { query: `repo:${repo} Workflow`, limit: 1 });
const prs = await read('github_mcp.github_search_prs', { repo, query: 'fix', limit: 1 });
if (prs?.items?.[0]?.number) await read('github_mcp.github_get_pr', { repo, pr_number: prs.items[0].number });
else { executionFailures++; console.log(JSON.stringify({ phase: 'execute', service: 'github_mcp', connectionName: 'default', tool: 'github_get_pr', status: 'not-tested-no-search-result' })); }
const issues = await read('github_mcp.github_search_issues', { repo, query: 'bug', limit: 1 });
if (issues?.items?.[0]?.number) await read('github_mcp.github_get_issue', { repo, issue_number: issues.items[0].number });
else { executionFailures++; console.log(JSON.stringify({ phase: 'execute', service: 'github_mcp', connectionName: 'default', tool: 'github_get_issue', status: 'not-tested-no-search-result' })); }
const metadata = await read('zendesk_mcp.get_ticket', { ticket_id: ticketId, force_refresh: true });
if (metadata && Number(metadata.ticket?.id) !== ticketId) executionFailures++;
const conversation = await read('zendesk_mcp.get_ticket_conversation_log', { ticket_id: ticketId, conversation_page_size: 1 });
if (conversation && (!Array.isArray(conversation.events) || typeof conversation.meta?.has_more !== 'boolean')) executionFailures++;
await executeRead('feishu', 'dify', 'feishu.search_documents', { query: 'education credits', pageSize: 1 });
await executeRead('linear', 'default', 'linear.list_linear_teams', {});
await executeRead('notion', 'default', 'notion.search', { query: 'Dify', pageSize: 1 });
await executeRead('cloudflare_mcp', 'dify', 'cloudflare_mcp.docs', { query: 'Workers 1102 resource limits' });

console.log(JSON.stringify({ phase: 'summary', connections: connections.length,
  directoryFailures, executionFailures, noDelivery: true }));
if (directoryFailures || executionFailures) process.exitCode = 1;
