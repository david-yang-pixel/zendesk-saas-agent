export type AgentDesiredState = 'running' | 'paused'
export type StatusTone = 'success' | 'warning' | 'danger' | 'neutral' | 'info'
export type IconName =
  | 'inbox'
  | 'cpu'
  | 'book'
  | 'shield'
  | 'plug'
  | 'search'
  | 'refresh'
  | 'down'
  | 'right'
  | 'left'
  | 'msg'
  | 'bulb'
  | 'wrench'
  | 'send'
  | 'layout'
  | 'ext'
  | 'term'
  | 'server'
  | 'file'
  | 'eye'
  | 'eye-off'
  | 'x'
  | 'check'
  | 'copy'
  | 'menu'
  | 'logout'
  | 'sun'
  | 'moon'
  | 'globe'

export interface HarnessConfig {
  rootModel: string
  rootProvider: string
  rootBaseUrl: string
  rootCredentialRef: string
  subagents: Array<{
    id: string
    name: string
    purpose: string
    model: string
    provider: string
    baseUrl: string
    credentialRef: string
    contextWindowTokens: number
    maxToolRounds: number
    maxParallel: number
    enabled: boolean
  }>
  contextWindow: string
  softCompaction: number
  hardCheckpoint: number
  sandboxCpu: string
  sandboxMemory: string
  timeoutMinutes: number
  maxRetries: number
  maxToolRounds: number
}

export interface ModelRoutingConfig {
  provider: string
  baseUrl: string
  model: string
  credentialRef: string
}

export interface SubagentSlotConfig extends ModelRoutingConfig {
  slotId: string
  enabled: boolean
  maxParallel: number
  contextWindowTokens: number
  maxToolRounds: number
}

export interface AdminConfig {
  desiredState: AgentDesiredState
  rootModel: ModelRoutingConfig
  subagentSlots: SubagentSlotConfig[]
  rules: ProcessingRules
  enabledSkills: string[]
  enabledTools: string[]
  contextWindowTokens: number
  softCompactionPercent: number
  hardCheckpointPercent: number
  maxToolRounds: number
}

export interface AdminConfigSnapshot {
  revision: string
  config: AdminConfig
  createdAt: string
  actor: string
}

export interface ProcessingRules {
  saasTag: string
  assignee: string
  statuses: string[]
  humanAliases: string[]
  replyEnabled: boolean
  footerLocale: string
  footers: Record<string, string>
}

export type ControlMode = 'live' | 'dry_run' | 'paused'

export interface SafetySettings {
  escalation_keywords: string[]
  auto_escalate_on_fail: boolean
  max_retries: number
  ticket_blacklist: number[]
  requester_blacklist: string[]
  feishu_webhook_url: string
}
