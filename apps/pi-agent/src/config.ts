import fs from 'node:fs';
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

function loadCredentialFile(filePath: string) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    let loadedCount = 0;
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key) {
        process.env[key] = val;
        loadedCount++;
      }
    }
    console.log(`[Worker] Loaded ${loadedCount} credentials from ${filePath}`);
    return true;
  } catch (err: any) {
    console.warn(`[Worker] Failed to read ${filePath}:`, err.message);
    return false;
  }
}

export function loadWorkerEnvironment(): void {
  dotenv.config();
  for (const credPath of ['/app/credentials.env', './credentials.env', '../credentials.env', '../../credentials.env']) {
    if (loadCredentialFile(credPath)) {
      break;
    }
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
  return {
    servicePort: parseInt(cleanEnv(env.SERVICE_PORT) || '8102', 10),
    databaseUrl: cleanEnv(env.DATABASE_URL).replace(/^postgresql\+[a-zA-Z0-9_]+:\/\//, 'postgresql://'),
    openConnector: {
      mcpUrl: cleanEnv(env.CASEWORK_OPENCONNECTOR_MCP_URL) || 'https://open-connector.yyg066340.workers.dev/mcp',
      runtimeToken: cleanEnv(env.CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME)
        || cleanEnv(env.OPENCONNECTOR_RUNTIME_TOKEN)
        || cleanEnv(env.OOMOL_CONNECT_RUNTIME_TOKEN),
    },
    browserRelay: {
      url: cleanEnv(env.CASEWORK_BROWSER_RELAY_URL) || 'https://zendesk.smlershou.top/zendesk-browser-relay',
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
