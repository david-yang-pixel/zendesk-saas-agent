import type {
  AdminConfig,
  AdminConfigSnapshot,
  ControlMode,
  SafetySettings,
} from '../types'
import type { InjectionKey } from 'vue'
import type {
  LiveLogs,
  McpService,
  SkillItem,
  TraceDetail,
  TraceListItem,
  TraceStatusFilter,
} from './contracts'
import { adminApiBasePath, adminBasePath } from '../base-path'

export { adminApiBasePath, adminBasePath } from '../base-path'

export interface AdminApiTransport {
  request<T>(path: string, init?: RequestInit): Promise<T>
  setCsrfToken?(token: string | null): void
}

export class AdminApiHttpError extends Error {
  constructor(readonly status: number, readonly path: string, message: string) {
    super(message)
    this.name = 'AdminApiHttpError'
  }
}

/** FastAPI's `detail` is a string, or for a 422 a list of `{ loc, msg, type }` items. */
function errorDetail(detail: unknown): string {
  if (typeof detail === 'string') return detail
  if (!Array.isArray(detail)) return ''
  return detail
    .map((item) => (typeof item === 'object' && item !== null && typeof (item as { msg?: unknown }).msg === 'string' ? (item as { msg: string }).msg : ''))
    .filter(Boolean)
    .join('；')
}

class FetchAdminApiTransport implements AdminApiTransport {
  private csrfToken: string | null = null

  constructor(private readonly baseUrl = adminBasePath()) {}

  setCsrfToken(token: string | null) {
    this.csrfToken = token
  }

  async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(init?.method && !['GET', 'HEAD', 'OPTIONS'].includes(init.method.toUpperCase()) && this.csrfToken
          ? { 'X-CSRF-Token': this.csrfToken }
          : {}),
        ...init?.headers,
      },
    })
    if (!response.ok) {
      let message = response.statusText || 'Admin API request failed'
      try {
        const body = (await response.json()) as { detail?: unknown }
        message = errorDetail(body.detail) || message
      } catch {
        // Keep the HTTP status message when the error body is not JSON.
      }
      throw new AdminApiHttpError(response.status, path, message)
    }
    return (await response.json()) as T
  }
}

interface ApiModelConfig {
  provider: string
  base_url: string
  model: string
  credential_ref: string
}

interface ApiSubagentSlotConfig extends ApiModelConfig {
  slot_id: string
  enabled: boolean
  max_parallel: number
  context_window_tokens: number
  max_tool_rounds: number
}

interface ApiProcessingRules {
  saas_tag: string
  saas_assignee: string
  statuses: string[]
  human_aliases: string[]
  reply_enabled: boolean
  default_locale: string
  footers: Record<string, string>
}

interface ApiAdminConfig {
  desired_state: 'running' | 'paused'
  root_model: ApiModelConfig
  subagent_slots: ApiSubagentSlotConfig[]
  rules: ApiProcessingRules
  enabled_skills: string[]
  enabled_tools: string[]
  context_window_tokens: number
  soft_compaction_percent: number
  hard_checkpoint_percent: number
  max_tool_rounds: number
}

interface ApiConfigSnapshot {
  revision: string
  config: ApiAdminConfig
  created_at: string
  actor: string
}

export interface AdminSession {
  username: string
  csrfToken: string
  forcePasswordChange: boolean
}

interface ApiAdminSession {
  username: string
  csrf_token: string
  force_password_change: boolean
}

function toAdminSession(value: ApiAdminSession): AdminSession {
  return {
    username: value.username,
    csrfToken: value.csrf_token,
    forcePasswordChange: value.force_password_change,
  }
}

function toConfig(value: ApiAdminConfig): AdminConfig {
  return {
    desiredState: value.desired_state,
    rootModel: {
      provider: value.root_model.provider,
      baseUrl: value.root_model.base_url,
      model: value.root_model.model,
      credentialRef: value.root_model.credential_ref,
    },
    subagentSlots: value.subagent_slots.map((slot) => ({
      slotId: slot.slot_id,
      enabled: slot.enabled,
      provider: slot.provider,
      baseUrl: slot.base_url,
      model: slot.model,
      credentialRef: slot.credential_ref,
      maxParallel: slot.max_parallel,
      contextWindowTokens: slot.context_window_tokens,
      maxToolRounds: slot.max_tool_rounds,
    })),
    rules: {
      saasTag: value.rules.saas_tag,
      assignee: value.rules.saas_assignee,
      statuses: [...value.rules.statuses],
      humanAliases: [...value.rules.human_aliases],
      replyEnabled: value.rules.reply_enabled,
      footerLocale: value.rules.default_locale,
      footers: { ...value.rules.footers },
    },
    enabledSkills: [...value.enabled_skills],
    enabledTools: [...value.enabled_tools],
    contextWindowTokens: value.context_window_tokens,
    softCompactionPercent: value.soft_compaction_percent,
    hardCheckpointPercent: value.hard_checkpoint_percent,
    maxToolRounds: value.max_tool_rounds,
  }
}

function toApiConfig(value: AdminConfig): ApiAdminConfig {
  return {
    desired_state: value.desiredState,
    root_model: {
      provider: value.rootModel.provider,
      base_url: value.rootModel.baseUrl,
      model: value.rootModel.model,
      credential_ref: value.rootModel.credentialRef,
    },
    subagent_slots: value.subagentSlots.map((slot) => ({
      slot_id: slot.slotId,
      enabled: slot.enabled,
      provider: slot.provider,
      base_url: slot.baseUrl,
      model: slot.model,
      credential_ref: slot.credentialRef,
      max_parallel: slot.maxParallel,
      context_window_tokens: slot.contextWindowTokens,
      max_tool_rounds: slot.maxToolRounds,
    })),
    rules: {
      saas_tag: value.rules.saasTag,
      saas_assignee: value.rules.assignee,
      statuses: [...value.rules.statuses],
      human_aliases: [...value.rules.humanAliases],
      reply_enabled: value.rules.replyEnabled,
      default_locale: value.rules.footerLocale,
      footers: { ...value.rules.footers },
    },
    enabled_skills: [...value.enabledSkills],
    enabled_tools: [...value.enabledTools],
    context_window_tokens: value.contextWindowTokens,
    soft_compaction_percent: value.softCompactionPercent,
    hard_checkpoint_percent: value.hardCheckpointPercent,
    max_tool_rounds: value.maxToolRounds,
  }
}

function toSnapshot(value: ApiConfigSnapshot): AdminConfigSnapshot {
  return {
    revision: value.revision,
    config: toConfig(value.config),
    createdAt: value.created_at,
    actor: value.actor,
  }
}

export interface AdminApiClient {
  getSession(): Promise<AdminSession>
  login(input: { username: string; password: string }): Promise<AdminSession>
  logout(): Promise<void>
  changePassword(input: { currentPassword: string; newPassword: string }): Promise<void>
  getConfig(): Promise<AdminConfigSnapshot>
  saveConfig(input: { expectedRevision: string; config: AdminConfig }): Promise<AdminConfigSnapshot>
  getTraces(input?: { query?: string; status?: TraceStatusFilter; days?: number }): Promise<{ items: TraceListItem[]; total: number }>
  getTrace(ticketId: number, jobId?: string): Promise<TraceDetail>
  resolveDeliveryByStaff(id: string, messageId: string): Promise<{ status: string }>
  retryJob(jobId: string): Promise<{ ok: boolean; message: string }>
  skipJob(jobId: string): Promise<{ ok: boolean; job_id: string; message: string }>
  escalateJob(jobId: string): Promise<{ ok: boolean; ticket_id: number; message: string }>
  getControlMode(): Promise<{ mode: ControlMode }>
  setControlMode(mode: ControlMode): Promise<{ ok: boolean; mode: ControlMode }>
  getSafetySettings(): Promise<SafetySettings>
  saveSafetySettings(data: SafetySettings): Promise<{ ok: boolean; message: string }>
  testFeishuWebhook(data?: { webhook_url?: string }): Promise<{ ok: boolean; status_code: number; latency_ms: number; message: string }>
  getModelSettings(): Promise<any>
  saveModelSettings(data: any): Promise<{ ok: boolean; message: string }>
  testModelConnection(data: any): Promise<{ ok: boolean; status_code: number; latency_ms: number; message: string; sample_text: string }>
  detectReasoningLevels(data: { provider: string; base_url: string; model: string; api_key?: string }): Promise<{ ok: boolean; levels: string[]; message: string; refusal_fallback?: boolean }>
  getMcpMesh(): Promise<{ services: McpService[]; total_tools: number }>
  getSkills(): Promise<SkillItem[]>
  saveSkill(id: string, content: string, expectedRevision: string): Promise<SkillItem>
  restoreSkill(id: string): Promise<SkillItem>
  getLiveLogs(tail?: number): Promise<LiveLogs>
}

export function createAdminApiClient(transport: AdminApiTransport = new FetchAdminApiTransport()): AdminApiClient {
  return {
    async getSession() {
      const session = toAdminSession(await transport.request<ApiAdminSession>('/api/auth/session'))
      transport.setCsrfToken?.(session.csrfToken)
      return session
    },
    async login({ username, password }) {
      const session = toAdminSession(await transport.request<ApiAdminSession>('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      }))
      transport.setCsrfToken?.(session.csrfToken)
      return session
    },
    async logout() {
      await transport.request('/api/auth/logout', { method: 'POST' })
      transport.setCsrfToken?.(null)
    },
    async changePassword({ currentPassword, newPassword }) {
      await transport.request('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
      })
      transport.setCsrfToken?.(null)
    },
    async getConfig() {
      return toSnapshot(await transport.request<ApiConfigSnapshot>('/api/config'))
    },
    async saveConfig({ expectedRevision, config }) {
      return toSnapshot(
        await transport.request<ApiConfigSnapshot>('/api/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expected_revision: expectedRevision, config: toApiConfig(config) }),
        }),
      )
    },
    async getTraces(input = {}) {
      const params = new URLSearchParams()
      if (input.query?.trim()) params.set('query', input.query.trim())
      if (input.status && input.status !== 'all') params.set('status', input.status)
      if (input.days !== undefined) params.set('days', String(input.days))
      const suffix = params.toString() ? `?${params.toString()}` : ''
      return transport.request(`/api/traces${suffix}`)
    },
    async getTrace(ticketId, jobId) {
      const query = jobId ? `?job_id=${encodeURIComponent(jobId)}` : ''
      return transport.request(`/api/traces/${ticketId}${query}`)
    },
    async resolveDeliveryByStaff(id, messageId) {
      return transport.request(`/api/deliveries/${encodeURIComponent(id)}/staff-resolution`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message_id: messageId }),
      })
    },
    async retryJob(jobId) {
      return transport.request(`/api/traces/${jobId}/retry`, { method: 'POST' })
    },
    async skipJob(jobId) {
      return transport.request(`/api/traces/${jobId}/skip`, { method: 'POST' })
    },
    async escalateJob(jobId) {
      return transport.request(`/api/traces/${jobId}/escalate`, { method: 'POST' })
    },
    async getControlMode() {
      return transport.request('/api/control/mode')
    },
    async setControlMode(mode) {
      return transport.request('/api/control/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      })
    },
    async getSafetySettings() {
      return transport.request('/api/settings/safety')
    },
    async saveSafetySettings(data) {
      return transport.request('/api/settings/safety', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
    },
    async testFeishuWebhook(data = {}) {
      return transport.request('/api/settings/feishu/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
    },
    async getModelSettings() {
      return transport.request('/api/settings/model')
    },
    async saveModelSettings(data) {
      return transport.request('/api/settings/model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
    },
    async testModelConnection(data) {
      return transport.request('/api/settings/model/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
    },
    async detectReasoningLevels(data) {
      return transport.request('/api/settings/model/reasoning-levels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
    },
    async getMcpMesh() {
      return transport.request('/api/mcp/mesh')
    },
    async getSkills() {
      return transport.request('/api/skills')
    },
    async saveSkill(id, content, expectedRevision) {
      return transport.request(`/api/skills/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, expected_revision: expectedRevision }),
      })
    },
    async restoreSkill(id) {
      return transport.request(`/api/skills/${encodeURIComponent(id)}/edit`, { method: 'DELETE' })
    },
    async getLiveLogs(tail = 150) {
      return transport.request(`/api/logs/live?tail=${tail}`)
    },
  }
}

export const ADMIN_API_KEY: InjectionKey<AdminApiClient> = Symbol('casework-admin-api')
