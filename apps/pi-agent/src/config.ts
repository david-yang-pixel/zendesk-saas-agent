import dotenv from 'dotenv';
import { DEFAULT_HANDOFF_TAG } from './human-handoff.js';

export interface WorkerConfig {
  servicePort: number;
  databaseUrl: string;
  openConnector: { mcpUrl: string; runtimeToken: string };
  browserRelay: { url: string; apiKey: string; prewarmEnabled: boolean };
  zendesk: { baseUrl: string; email: string; apiToken: string };
  feishuWebhookUrl: string;
  humanHandoffTag: string;
  workerConcurrency: number;
  automationAuthorIds: ReadonlySet<string>;
}

export const REQUIRED_SETTINGS = [
  'DATABASE_URL', 'CASEWORK_OPENCONNECTOR_MCP_URL', 'CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME',
  'CASEWORK_BROWSER_RELAY_URL', 'CASEWORK_BROWSER_RELAY_API_KEY',
  'ZENDESK_BASE_URL', 'ZENDESK_EMAIL', 'ZENDESK_API_TOKEN',
] as const;

export class MissingSettingsError extends Error {
  constructor(readonly missing: string[]) {
    super(`missing required settings: ${missing.join(', ')}`);
    this.name = 'MissingSettingsError';
  }
}

export function loadWorkerEnvironment(credentialFile = '/app/credentials.env'): void {
  dotenv.config();
  // The credential file is optional; any other read failure must be visible.
  const { error } = dotenv.config({ path: credentialFile, override: true });
  if (error && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
    console.warn(`[Worker] Failed to read ${credentialFile}: ${error.message}`);
  }
}

function cleanEnv(val?: string): string {
  if (!val) return '';
  let s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  return s.trim();
}

export function readWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const missing = REQUIRED_SETTINGS.filter(key => !cleanEnv(env[key]));
  if (missing.length) throw new MissingSettingsError(missing);

  return {
    servicePort: parseInt(cleanEnv(env.SERVICE_PORT) || '8102', 10),
    databaseUrl: cleanEnv(env.DATABASE_URL).replace(/^postgresql\+[a-zA-Z0-9_]+:\/\//, 'postgresql://'),
    openConnector: {
      mcpUrl: cleanEnv(env.CASEWORK_OPENCONNECTOR_MCP_URL),
      runtimeToken: cleanEnv(env.CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME),
    },
    browserRelay: {
      url: cleanEnv(env.CASEWORK_BROWSER_RELAY_URL),
      apiKey: cleanEnv(env.CASEWORK_BROWSER_RELAY_API_KEY),
      prewarmEnabled: !/^(?:0|false|no|off)$/i.test(cleanEnv(env.CASEWORK_BROWSER_RELAY_PREWARM_ENABLED) || 'true'),
    },
    zendesk: {
      baseUrl: cleanEnv(env.ZENDESK_BASE_URL),
      email: cleanEnv(env.ZENDESK_EMAIL),
      apiToken: cleanEnv(env.ZENDESK_API_TOKEN),
    },
    feishuWebhookUrl: cleanEnv(env.FEISHU_WEBHOOK_URL),
    humanHandoffTag: cleanEnv(env.CASEWORK_HUMAN_HANDOFF_TAG) || DEFAULT_HANDOFF_TAG,
    workerConcurrency: parseInt(cleanEnv(env.CASEWORK_WORKER_CONCURRENCY) || '2', 10),
    automationAuthorIds: new Set((env.CASEWORK_AUTOMATION_AUTHOR_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean)),
  };
}
