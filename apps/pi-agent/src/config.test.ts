import { expect, it } from 'vitest';
import { readWorkerConfig } from './config.js';

it('strips surrounding quotes and the SQLAlchemy driver prefix from DATABASE_URL', () => {
  expect(readWorkerConfig({ DATABASE_URL: '"postgresql+asyncpg://u:p@h:5432/db"' }).databaseUrl)
    .toBe('postgresql://u:p@h:5432/db');
});
it("keeps today's defaults", () => {
  const config = readWorkerConfig({});
  expect(config.servicePort).toBe(8102);
  expect(config.workerConcurrency).toBe(2);
  expect(config.browserRelay.prewarmEnabled).toBe(true);
  expect(config.humanHandoffTag).toBe('human_requested');
  expect(config.browserRelay.url).toBe('https://zendesk.smlershou.top/zendesk-browser-relay');
  expect(config.openConnector.mcpUrl).toBe('https://open-connector.yyg066340.workers.dev/mcp');
});
it.each(['0', 'false', 'no', 'OFF'])('treats %s as prewarm disabled', value => {
  expect(readWorkerConfig({ CASEWORK_BROWSER_RELAY_PREWARM_ENABLED: value }).browserRelay.prewarmEnabled).toBe(false);
});
it('parses comma-separated automation author ids', () => {
  expect([...readWorkerConfig({ CASEWORK_AUTOMATION_AUTHOR_IDS: ' 12, 34 ,,' }).automationAuthorIds]).toEqual(['12', '34']);
});
it('falls back to legacy OpenConnector token names', () => {
  expect(readWorkerConfig({ OPENCONNECTOR_RUNTIME_TOKEN: 'a' }).openConnector.runtimeToken).toBe('a');
  expect(readWorkerConfig({ OOMOL_CONNECT_RUNTIME_TOKEN: 'b' }).openConnector.runtimeToken).toBe('b');
  expect(readWorkerConfig({ CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME: 'c', OPENCONNECTOR_RUNTIME_TOKEN: 'a' }).openConnector.runtimeToken).toBe('c');
});
