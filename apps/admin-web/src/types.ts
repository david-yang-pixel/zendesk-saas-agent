export type AgentDesiredState = 'running' | 'paused'
export type StatusTone = 'success' | 'warning' | 'danger' | 'neutral' | 'info'
export type IconName =
  | 'overview'
  | 'harness'
  | 'rules'
  | 'skills'
  | 'runs'
  | 'chevron'
  | 'chevron-right'
  | 'external'
  | 'bell'
  | 'search'
  | 'refresh'
  | 'play'
  | 'pause'
  | 'check'
  | 'check-circle'
  | 'x-circle'
  | 'x'
  | 'plus'
  | 'alert'
  | 'clock'
  | 'sliders'
  | 'database'
  | 'box'
  | 'spark'
  | 'shield'
  | 'shield-alert'
  | 'more'
  | 'arrow-up'
  | 'arrow-down'
  | 'activity'
  | 'terminal'
  | 'download'
  | 'logout'
  | 'sun'
  | 'moon'
  | 'globe'
  | 'sidebar'
  | 'inbox'
  | 'cpu'
  | 'send'
  | 'copy'
  | 'eye'
  | 'eye-off'
  | 'key'
  | 'layers'
  | 'zap'
  | 'file-text'
  | 'server'
  | 'link'
  | 'user-check'
  | 'stop-circle'
  | 'menu'
  | 'wrench'
  | 'message'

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
