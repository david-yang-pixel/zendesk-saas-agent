import { vi } from 'vitest'
import type { AdminApiClient } from '../api/client'
import type { AdminConfigSnapshot } from '../types'

function pausedSnapshot(): AdminConfigSnapshot {
  return {
    revision: 'rev-1',
    createdAt: '2026-01-01T00:00:00Z',
    actor: 'test',
    config: {
      desiredState: 'paused',
      rootModel: { provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'test-model', credentialRef: 'test-credential' },
      subagentSlots: [],
      rules: {
        saasTag: 'saas',
        assignee: 'saas-support',
        statuses: ['new', 'open'],
        humanAliases: ['human'],
        replyEnabled: false,
        footerLocale: 'en',
        footers: {},
      },
      enabledSkills: [],
      enabledTools: [],
      contextWindowTokens: 128_000,
      softCompactionPercent: 60,
      hardCheckpointPercent: 80,
      maxToolRounds: 24,
    },
  }
}

const session = { username: 'admin', csrfToken: 'csrf', forcePasswordChange: false }

/** An AdminApiClient whose every method is a vi.fn() resolving neutral data. */
export function fakeApi(overrides: Partial<AdminApiClient> = {}): AdminApiClient {
  const api: AdminApiClient = {
    getSession: vi.fn(async () => session),
    login: vi.fn(async () => session),
    logout: vi.fn(async () => undefined),
    changePassword: vi.fn(async () => undefined),
    getConfig: vi.fn(async () => pausedSnapshot()),
    saveConfig: vi.fn(async ({ config }) => ({ ...pausedSnapshot(), config })),
    getTraces: vi.fn(async () => ({ items: [], total: 0 })),
    getTrace: vi.fn(async (ticketId: number) => ({
      ticket_id: ticketId,
      job_id: '',
      status: 'completed',
      created_at: '2026-01-01T00:00:00Z',
      finished_at: null,
      duration_ms: null,
      customer_message: '',
      requester_email: '',
      model: '',
      steps: [],
      rounds: null,
      final_reply: '',
      reply_kind: 'public' as const,
      delivery: null,
      error: null,
      ticket_coverage: {
        status: 'unknown' as const,
        latest_customer_seq: null,
        latest_customer_at: null,
        answered_customer_seq: null,
        answered_by_job_id: null,
        pending_age_seconds: null,
        human_takeover: null,
        human_cancelled_at: null,
      },
    })),
    resolveDeliveryByStaff: vi.fn(async () => ({ status: 'resolved' })),
    retryJob: vi.fn(async () => ({ ok: true, message: '' })),
    skipJob: vi.fn(async (jobId: string) => ({ ok: true, job_id: jobId, message: '' })),
    escalateJob: vi.fn(async () => ({ ok: true, ticket_id: 0, message: '' })),
    getControlMode: vi.fn(async () => ({ mode: 'paused' as const })),
    setControlMode: vi.fn(async (mode) => ({ ok: true, mode })),
    getSafetySettings: vi.fn(async () => ({
      escalation_keywords: [],
      auto_escalate_on_fail: false,
      max_retries: 0,
      ticket_blacklist: [],
      requester_blacklist: [],
      feishu_webhook_url: '',
    })),
    saveSafetySettings: vi.fn(async () => ({ ok: true, message: '' })),
    testFeishuWebhook: vi.fn(async () => ({ ok: true, status_code: 200, latency_ms: 0, message: '' })),
    getModelSettings: vi.fn(async () => ({})),
    saveModelSettings: vi.fn(async () => ({ ok: true, message: '' })),
    testModelConnection: vi.fn(async () => ({ ok: true, status_code: 200, latency_ms: 0, message: '', sample_text: '' })),
    detectReasoningLevels: vi.fn(async () => ({ ok: true, levels: [], message: '' })),
    getMcpMesh: vi.fn(async () => ({ services: [], total_tools: 0 })),
    getSkills: vi.fn(async () => []),
    saveSkill: vi.fn(async (id: string, content: string) => ({
      id,
      name: id,
      description: '',
      content,
      revision: 'rev-2',
      edited: true,
      repo_changed_since_edit: false,
    })),
    restoreSkill: vi.fn(async (id: string) => ({
      id,
      name: id,
      description: '',
      content: '',
      revision: 'rev-1',
      edited: false,
      repo_changed_since_edit: false,
    })),
    getLiveLogs: vi.fn(async () => ({ lines: [], total: 0, available: true })),
  }
  return { ...api, ...overrides }
}
