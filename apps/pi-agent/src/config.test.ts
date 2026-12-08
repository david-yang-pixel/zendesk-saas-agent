import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadWorkerEnvironment, MissingSettingsError, readWorkerConfig, REQUIRED_SETTINGS } from './config.js';

const completeEnv = {
  DATABASE_URL: 'postgresql://u:p@h:5432/db',
  CASEWORK_OPENCONNECTOR_MCP_URL: 'https://connector.example/mcp',
  CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME: 'token',
  CASEWORK_BROWSER_RELAY_URL: 'https://relay.example',
  CASEWORK_BROWSER_RELAY_API_KEY: 'relay-key',
  ZENDESK_BASE_URL: 'https://example.zendesk.com',
  ZENDESK_EMAIL: 'agent@example.test',
  ZENDESK_API_TOKEN: 'test-token',
};

it('strips surrounding quotes and the SQLAlchemy driver prefix from DATABASE_URL', () => {
  expect(readWorkerConfig({ ...completeEnv, DATABASE_URL: '"postgresql+asyncpg://u:p@h:5432/db"' }).databaseUrl)
    .toBe('postgresql://u:p@h:5432/db');
});
it('reports every missing required setting at once', () => {
  expect(() => readWorkerConfig({})).toThrow(MissingSettingsError);
  try {
    readWorkerConfig({});
  } catch (error) {
    expect((error as MissingSettingsError).missing).toEqual([...REQUIRED_SETTINGS]);
  }
});
it('accepts a complete environment and keeps the optional defaults', () => {
  const config = readWorkerConfig(completeEnv);
  expect(config.servicePort).toBe(8102);
  expect(config.workerConcurrency).toBe(2);
  expect(config.browserRelay.prewarmEnabled).toBe(true);
  expect(config.humanHandoffTag).toBe('human_requested');
  expect(config.feishuWebhookUrl).toBe('');
});
it.each(['0', 'false', 'no', 'OFF'])('treats %s as prewarm disabled', value => {
  expect(readWorkerConfig({ ...completeEnv, CASEWORK_BROWSER_RELAY_PREWARM_ENABLED: value }).browserRelay.prewarmEnabled).toBe(false);
});
it('parses comma-separated automation author ids', () => {
  expect([...readWorkerConfig({ ...completeEnv, CASEWORK_AUTOMATION_AUTHOR_IDS: ' 12, 34 ,,' }).automationAuthorIds]).toEqual(['12', '34']);
});
it('no longer reads legacy OpenConnector token names', () => {
  const { CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME: _omit, ...rest } = completeEnv;
  const legacyTokens = Object.fromEntries(['OPENCONNECTOR', 'OOMOL_CONNECT'].map(prefix => [`${prefix}_RUNTIME_TOKEN`, 'legacy']));
  expect(() => readWorkerConfig({ ...rest, ...legacyTokens })).toThrow(/CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME/);
});
it('loads the credential file over the environment, without quotes or carriage returns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-env-'));
  try {
    vi.stubEnv('ZENDESK_API_TOKEN', 'from-env');
    vi.stubEnv('CASEWORK_BROWSER_RELAY_API_KEY', 'from-env');
    vi.stubEnv('CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME', 'from-env');
    const path = join(dir, 'credentials.env');
    // deploy/prepare_runtime.py always double-quotes values, so '#' inside them is kept.
    writeFileSync(path, `ZENDESK_API_TOKEN="from-file"\r\nCASEWORK_BROWSER_RELAY_API_KEY='key'\r\n`
      + `CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME="tok#en"\r\n`);
    loadWorkerEnvironment(path);
    expect(process.env.ZENDESK_API_TOKEN).toBe('from-file');
    expect(process.env.CASEWORK_BROWSER_RELAY_API_KEY).toBe('key');
    expect(process.env.CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME).toBe('tok#en');
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
it('warns when the credential file cannot be read, but not when it is absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-env-'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    loadWorkerEnvironment(join(dir, 'missing.env'));
    expect(warn).not.toHaveBeenCalled();
    loadWorkerEnvironment(dir);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`[Worker] Failed to read ${dir}: EISDIR`));
  } finally {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
