// Response shapes of the admin API. Field names match the API exactly.

export interface TicketCoverage {
  status: 'unknown' | 'pending' | 'answered'
  latest_customer_seq: number | null
  latest_customer_at: string | null
  answered_customer_seq: number | null
  answered_by_job_id: string | null
  pending_age_seconds: number | null
  human_takeover: boolean | null
  human_cancelled_at: string | null
}

export type TraceStatusFilter = 'all' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface TraceListItem {
  ticket_id: number
  job_id: string
  status: string
  created_at: string
  finished_at: string | null
  duration_ms: number | null
  customer_message: string
  requester_email: string
  model: string
  tool_calls_count: number
  reply_preview: string
  delivery_status: string | null
  end_reason: string | null
  ticket_coverage: TicketCoverage
}

export interface TraceRoundToolCall {
  call_id: string
  tool_name: string | null
  status: string | null
  duration_ms: number | null
}

export interface TraceRound {
  round: number
  duration_ms: number | null
  tool_call_count: number
  tool_calls: TraceRoundToolCall[]
}

export interface ThinkingStep {
  type: 'thinking'
  thinking: string
  round: number | null
}

export interface TextStep {
  type: 'text'
  text: string
  round: number | null
}

export interface ToolStep {
  type: 'tool_call'
  toolName: string | null
  display_name: string | null
  service: string
  arguments: unknown
  result: unknown
  status: string | null
  duration_ms: number | null
  evidence_ids: string[]
  call_id: string | null
  round: number | null
}

export type TraceStep = ThinkingStep | TextStep | ToolStep

export interface TraceDelivery {
  channel?: string
  status?: string
  delivery_id?: string
}

export interface TraceDetail {
  ticket_id: number
  job_id: string
  status: string
  created_at: string
  finished_at: string | null
  duration_ms: number | null
  customer_message: string
  requester_email: string
  model: string
  steps: TraceStep[]
  rounds: TraceRound[] | null
  final_reply: string
  reply_kind: 'public' | 'internal_draft'
  delivery: TraceDelivery | null
  error: string | null
  ticket_coverage: TicketCoverage
}

export interface SkillItem {
  id: string
  name: string
  description: string
  content: string
  revision: string
  edited: boolean
  repo_changed_since_edit: boolean
}

export interface LiveLogs {
  lines: string[]
  total: number
  available: boolean
}

export interface McpTool {
  name: string
  description?: string
  inputSchema?: {
    properties?: Record<string, { type?: string; description?: string }>
    required?: string[]
  }
}

export interface McpService {
  id: string
  name: string
  label: string
  service_type: 'query' | 'action'
  endpoint: string
  online: boolean
  latency_ms: number
  tool_count: number
  tools: McpTool[]
  error: string | null
}
