import type { AdminApiClient } from './api/client'
import type {
  SkillItem,
  TicketCoverage,
  TraceDelivery,
  TraceDetail,
  TraceListItem,
  TraceRound,
  TraceStep,
  TraceStatusFilter,
} from './api/contracts'
import type { AdminConfigSnapshot } from './types'

let snapshot: AdminConfigSnapshot = {
  revision: 'cfg-2026.09.02',
  createdAt: '2026-09-02T05:05:00Z',
  actor: 'production-cutover',
  config: {
    desiredState: 'running',
    rootModel: {
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-5.6-terra',
      credentialRef: 'openai-primary',
    },
    subagentSlots: [{
      slotId: 'subagent-1',
      enabled: false,
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-5.6-luna',
      credentialRef: 'subagent-primary',
      contextWindowTokens: 32_000,
      maxToolRounds: 12,
      maxParallel: 1,
    }],
    rules: {
      saasTag: 'saas',
      assignee: '40685275477140',
      statuses: ['new', 'open'],
      humanAliases: ['human', '人工', '真人'],
      replyEnabled: true,
      footerLocale: 'zh',
      footers: { zh: '此回复由 Dify AI Agent 发送。' },
    },
    enabledSkills: ['core-casework', 'app-run-investigation'],
    enabledTools: ['get_ticket', 'db_gateway_query', 'signoz_search_logs'],
    contextWindowTokens: 272_000,
    softCompactionPercent: 60,
    hardCheckpointPercent: 80,
    maxToolRounds: 24,
  },
}

let revisionCounter = 0

function coverage(input: Partial<TicketCoverage>): TicketCoverage {
  return {
    status: 'unknown',
    latest_customer_seq: null,
    latest_customer_at: null,
    answered_customer_seq: null,
    answered_by_job_id: null,
    pending_age_seconds: null,
    human_takeover: null,
    human_cancelled_at: null,
    ...input,
  }
}

// Run times are relative to when the preview loads, so the list shows today's
// "hh:mm", "昨天" and older "mm-dd" rows whatever day it is opened.
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const loadedAt = Date.now()
const ago = (ms: number) => new Date(loadedAt - ms).toISOString()

interface PreviewRun {
  ticketId: number
  jobId: string
  status: string
  startedAgoMs: number
  durationMs: number | null
  customerMessage: string
  email: string
  model?: string
  coverage: TicketCoverage
  endReason?: string | null
  steps?: TraceStep[]
  rounds?: TraceRound[] | null
  finalReply?: string
  replyKind?: 'public' | 'internal_draft'
  delivery?: TraceDelivery | null
  error?: string | null
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? ''
}

function listItemOf(run: PreviewRun): TraceListItem {
  const steps = run.steps ?? []
  return {
    ticket_id: run.ticketId,
    job_id: run.jobId,
    status: run.status,
    created_at: ago(run.startedAgoMs),
    finished_at: run.durationMs === null ? null : ago(run.startedAgoMs - run.durationMs),
    duration_ms: run.durationMs,
    customer_message: run.customerMessage,
    requester_email: run.email,
    model: run.model ?? '',
    tool_calls_count: steps.filter((step) => step.type === 'tool_call').length,
    reply_preview: firstLine(run.finalReply ?? ''),
    delivery_status: run.delivery?.status ?? null,
    end_reason: run.endReason ?? null,
    ticket_coverage: run.coverage,
  }
}

function detailOf(run: PreviewRun): TraceDetail {
  const item = listItemOf(run)
  return {
    ticket_id: item.ticket_id,
    job_id: item.job_id,
    status: item.status,
    created_at: item.created_at,
    finished_at: item.finished_at,
    duration_ms: item.duration_ms,
    customer_message: item.customer_message,
    requester_email: item.requester_email,
    model: item.model,
    steps: run.steps ?? [],
    rounds: run.rounds ?? null,
    final_reply: run.finalReply ?? '',
    reply_kind: run.replyKind ?? 'public',
    delivery: run.delivery ?? null,
    error: run.error ?? null,
    ticket_coverage: run.coverage,
  }
}

const MODEL = 'gpt-5.6-terra'

// 300 characters with no space or break, the way a pasted token or URL arrives.
const UNBROKEN = 'a1B2c3D4e5'.repeat(30)

const signozRows = Array.from({ length: 14 }, (_, index) => ({
  timestamp: `2026-12-09T09:59:${String(40 + index).padStart(2, '0')}Z`,
  node: index % 2 === 0 ? 'http_request_2' : 'workflow_runner',
  status: index % 2 === 0 ? 504 : 500,
  message: index % 2 === 0 ? 'Connection timeout to external webhook' : 'Unhandled upstream timeout',
}))

const previewRuns: PreviewRun[] = [
  // Queued: nothing but the overview and the raw log, and no customer text yet.
  {
    ticketId: 4502,
    jobId: 'job-preview-queued',
    status: 'queued',
    startedAgoMs: 2 * MINUTE,
    durationMs: null,
    customerMessage: '',
    email: 'dev@lumen.app',
    coverage: coverage({ status: 'pending', latest_customer_seq: 1, pending_age_seconds: 120, human_takeover: false }),
  },
  // Running: the run record is only written when the run ends, so no steps yet.
  {
    ticketId: 4501,
    jobId: 'job-preview-running',
    status: 'running',
    startedAgoMs: 4 * MINUTE,
    durationMs: null,
    customerMessage: 'Our knowledge base retrieval node returns an empty list since this morning, even for documents that were indexed last week.',
    email: 'search@orbit.dev',
    model: MODEL,
    coverage: coverage({ status: 'pending', latest_customer_seq: 3, answered_customer_seq: 2, pending_age_seconds: 240, human_takeover: false }),
  },
  // Failed, with an error that has a translation.
  {
    ticketId: 4455,
    jobId: 'job-preview-failed',
    status: 'failed',
    startedAgoMs: 35 * MINUTE,
    durationMs: 61_000,
    customerMessage: 'The plugin daemon keeps restarting after we upgraded the self-hosted tools plugin. Logs attached.',
    email: 'platform@helix.io',
    model: MODEL,
    coverage: coverage({ status: 'pending', latest_customer_seq: 2, pending_age_seconds: 2_100, human_takeover: false }),
    endReason: 'lease_expired_max_attempts_exceeded',
    error: 'lease_expired_max_attempts_exceeded',
    steps: [
      { type: 'thinking', thinking: 'Look up the plugin daemon logs for the reported tenant first.', round: 1 },
      {
        type: 'tool_call',
        toolName: 'signoz_search_logs',
        display_name: 'signoz.search_logs',
        service: 'signoz',
        arguments: { query: 'service_name = "plugin-daemon"', limit: 50 },
        result: { error: 'upstream request timed out after 30s' },
        status: 'failed',
        duration_ms: 30_000,
        evidence_ids: [],
        call_id: 'call-failed-1',
        round: 1,
      },
    ],
    rounds: [{
      round: 1,
      duration_ms: 31_400,
      tool_call_count: 1,
      tool_calls: [{ call_id: 'call-failed-1', tool_name: 'signoz.search_logs', status: 'failed', duration_ms: 30_000 }],
    }],
  },
  // Cancelled because the customer asked for a person; the ticket is not (yet) taken over.
  {
    ticketId: 4308,
    jobId: 'job-preview-cancelled',
    status: 'cancelled',
    startedAgoMs: 50 * MINUTE,
    durationMs: 2_000,
    customerMessage: 'Please transfer to human agent immediately regarding enterprise refund.',
    email: 'billing@kestrel.co',
    model: MODEL,
    coverage: coverage({ status: 'unknown', latest_customer_seq: 2, human_takeover: false }),
    endReason: 'human_request',
    error: 'human_request',
  },
  // Answered by the agent, then a person took the ticket over; the customer's newest message waits.
  {
    ticketId: 4390,
    jobId: 'job-preview-takeover',
    status: 'completed',
    startedAgoMs: 1 * HOUR + 10 * MINUTE,
    durationMs: 18_000,
    customerMessage: 'The invoice shows two seats but we only bought one. Can you fix it?',
    email: 'finance@vantage.co',
    model: MODEL,
    coverage: coverage({
      status: 'pending',
      latest_customer_seq: 5,
      answered_customer_seq: 4,
      answered_by_job_id: 'job-preview-takeover',
      pending_age_seconds: 540,
      human_takeover: true,
      human_cancelled_at: ago(30 * MINUTE),
    }),
    steps: [{ type: 'text', text: 'I checked the invoice and will explain the seat count.', round: 1 }],
    rounds: [{ round: 1, duration_ms: 17_200, tool_call_count: 0, tool_calls: [] }],
    finalReply: 'Hi,\n\nThe second seat was added by a workspace admin on the 3rd. Removing the member will correct the next invoice.',
    delivery: { channel: 'browser-relay', status: 'sent' },
  },
  // Delivery uncertain: the page offers to record the result by hand.
  {
    ticketId: 4217,
    jobId: 'job-preview-uncertain',
    status: 'completed',
    startedAgoMs: 3 * HOUR,
    durationMs: 31_000,
    customerMessage: 'We upgraded to Professional plan 2 hours ago, but the workspace message credits have not refreshed yet.',
    email: 'ops@northstar.io',
    model: MODEL,
    coverage: coverage({ status: 'pending', latest_customer_seq: 6, answered_customer_seq: 5, answered_by_job_id: 'job-preview-uncertain', pending_age_seconds: 3_600, human_takeover: false }),
    steps: [
      { type: 'thinking', thinking: 'Check tenant subscription quota in the DB gateway before replying to the customer.', round: 1 },
      {
        type: 'tool_call',
        toolName: 'db_gateway_query',
        display_name: 'db_gateway.query',
        service: 'db-gateway',
        arguments: { query: "SELECT tenant_id, plan, message_credits, updated_at FROM tenant_billing WHERE email = 'ops@northstar.io' LIMIT 5" },
        result: [{ tenant_id: 'tnt_98a1', plan: 'professional', message_credits: 5000, updated_at: '2026-12-09T09:40:12Z' }],
        status: 'succeeded',
        duration_ms: 420,
        evidence_ids: ['ev_db_17'],
        call_id: 'call-uncertain-1',
        round: 1,
      },
    ],
    rounds: [{
      round: 1,
      duration_ms: 6_800,
      tool_call_count: 1,
      tool_calls: [{ call_id: 'call-uncertain-1', tool_name: 'db_gateway.query', status: 'succeeded', duration_ms: 420 }],
    }],
    finalReply: 'Hi team,\n\nWe verified that your workspace is now on the Professional tier and the credit refresh job has completed. Please refresh your browser tab to see the updated balance.',
    delivery: { channel: 'browser-relay', status: 'uncertain', delivery_id: 'dlv_90184a' },
  },
  // Internal draft: not sent to the customer, so the delivery status is not shown.
  {
    ticketId: 4266,
    jobId: 'job-preview-draft',
    status: 'completed',
    startedAgoMs: 5 * HOUR,
    durationMs: 22_000,
    customerMessage: 'Can you confirm whether our SSO certificate rotation will cause downtime?',
    email: 'it@meridian.org',
    model: MODEL,
    coverage: coverage({ status: 'answered', latest_customer_seq: 2, answered_customer_seq: 2, answered_by_job_id: 'job-preview-draft', human_takeover: false }),
    steps: [{ type: 'text', text: 'This needs a person to confirm, so I will leave a draft note.', round: 1 }],
    rounds: [{ round: 1, duration_ms: 20_900, tool_call_count: 0, tool_calls: [] }],
    finalReply: 'Draft for the agent on duty:\n\nRotating the SAML certificate does not interrupt existing sessions. Please confirm with engineering before telling the customer.',
    replyKind: 'internal_draft',
    delivery: { channel: 'zendesk-internal-note', status: 'sent' },
  },
  // The full case: two rounds with thinking and text, a table result of 14 rows, a failed
  // tool, and a tool step that fits no round.
  {
    ticketId: 3726,
    jobId: 'job-preview-rounds',
    status: 'completed',
    startedAgoMs: 26 * HOUR,
    durationMs: 25_000,
    customerMessage: 'Why is my workflow returning 500 internal server error when calling our webhook node?',
    email: 'customer@acme.com',
    model: MODEL,
    coverage: coverage({ status: 'answered', latest_customer_seq: 4, answered_customer_seq: 4, answered_by_job_id: 'job-preview-rounds', human_takeover: false }),
    steps: [
      { type: 'thinking', thinking: 'The customer is reporting a 500 error on workflow execution. I will query SigNoz for logs around 10:00 UTC.', round: 1 },
      { type: 'text', text: 'Searching the API logs for 5xx responses, then checking the billing tables.', round: 1 },
      {
        type: 'tool_call',
        toolName: 'signoz_search_logs',
        display_name: 'signoz.search_logs',
        service: 'signoz',
        arguments: { query: 'service_name = "dify-api" AND status >= 500', limit: 50 },
        result: signozRows,
        status: 'succeeded',
        duration_ms: 640,
        evidence_ids: ['ev_signoz_01', 'ev_run_993'],
        call_id: 'call-rounds-1',
        round: 1,
      },
      {
        type: 'tool_call',
        toolName: 'db_gateway_query',
        display_name: 'db_gateway.query',
        service: 'db-gateway',
        arguments: { query: 'SELECT * FROM workflow_runs WHERE id = 9931' },
        result: { error: 'permission denied for relation workflow_runs' },
        status: 'failed',
        duration_ms: 1_900,
        evidence_ids: [],
        call_id: 'call-rounds-2',
        round: 1,
      },
      { type: 'thinking', thinking: 'The timeout comes from the customer’s own webhook endpoint. I can answer from the logs alone.', round: 2 },
      { type: 'text', text: 'The logs are enough to answer. Confirming the ticket details once more.', round: 2 },
      {
        type: 'tool_call',
        toolName: 'zendesk_get_ticket',
        display_name: 'zendesk.get_ticket',
        service: 'zendesk',
        arguments: { ticket_id: 3726 },
        result: { id: 3726, status: 'open', subject: 'Workflow returns 500' },
        status: 'succeeded',
        duration_ms: 310,
        evidence_ids: [],
        call_id: 'call-rounds-3',
        round: 2,
      },
      {
        type: 'tool_call',
        toolName: 'openconnector_list_connections',
        display_name: null,
        service: 'openconnector',
        arguments: {},
        result: 'unknown outcome',
        status: 'unknown',
        duration_ms: null,
        evidence_ids: [],
        call_id: null,
        round: null,
      },
    ],
    rounds: [
      {
        round: 1,
        duration_ms: 9_200,
        tool_call_count: 2,
        tool_calls: [
          { call_id: 'call-rounds-1', tool_name: 'signoz.search_logs', status: 'succeeded', duration_ms: 640 },
          { call_id: 'call-rounds-2', tool_name: 'db_gateway.query', status: 'failed', duration_ms: 1_900 },
        ],
      },
      {
        round: 2,
        duration_ms: 7_400,
        tool_call_count: 1,
        tool_calls: [{ call_id: 'call-rounds-3', tool_name: 'zendesk.get_ticket', status: 'succeeded', duration_ms: 310 }],
      },
    ],
    finalReply: 'Hello!\n\nWe checked the server telemetry for your workflow run. The 500 error was caused by an upstream timeout from the third-party HTTP webhook node (http_request_2) after 30s.\n\nPlease increase the node timeout or verify that your webhook endpoint responds within 30 seconds.\n\n---\nThis reply was sent by Dify AI Agent. If this does not resolve your issue, reply “human”.',
    delivery: { channel: 'browser-relay', status: 'sent' },
  },
  // A run from before round data existed: `rounds` is null and no step has a round. Its
  // customer message also holds 300 characters with no break, to check wrapping.
  {
    ticketId: 3688,
    jobId: 'job-preview-legacy',
    status: 'completed',
    startedAgoMs: 3 * 24 * HOUR,
    durationMs: 14_000,
    customerMessage: `Our API calls fail with 401 since yesterday. This is the key we are using:\n${UNBROKEN}\nWhat should we change?`,
    email: 'dev@pinecone.dev',
    model: MODEL,
    coverage: coverage({ status: 'answered', latest_customer_seq: 1, answered_customer_seq: 1, answered_by_job_id: 'job-preview-legacy', human_takeover: false }),
    steps: [
      {
        type: 'tool_call',
        toolName: 'zendesk_get_ticket',
        display_name: null,
        service: 'zendesk',
        arguments: { ticket_id: 3688 },
        result: { id: 3688, status: 'open' },
        status: null,
        duration_ms: null,
        evidence_ids: [],
        call_id: null,
        round: null,
      },
    ],
    rounds: null,
    finalReply: 'Hello,\n\nThat key looks like it was revoked when the workspace owner rotated credentials. Please create a new API key in Settings and use it instead.',
    delivery: { channel: 'browser-relay', status: 'confirmed' },
  },
]

function logLine(minutesAgo: number, level: string, text: string): string {
  const stamp = new Date(loadedAt - minutesAgo * MINUTE).toISOString().replace('T', ' ').slice(0, 19)
  return `${stamp} ${level.padEnd(5)} ${text}`
}

const previewLogLines = [
  logLine(60, 'INFO', 'worker started, polling for jobs'),
  logLine(58, 'INFO', 'ticket #3726 job job-preview-rounds claimed'),
  logLine(58, 'INFO', 'ticket #3726 sandbox created'),
  logLine(57, 'WARN', 'ticket #3726 tool db_gateway.query returned permission denied'),
  logLine(57, 'INFO', 'ticket #3726 reply delivered through browser-relay'),
  logLine(40, 'INFO', 'ticket #4217 job job-preview-uncertain claimed'),
  logLine(40, 'INFO', 'ticket #4217 reply dispatched to browser-relay'),
  logLine(39, 'ERROR', 'ticket #4217 delivery confirmation missing after dispatch'),
  logLine(30, 'INFO', 'ticket #4455 job job-preview-failed claimed'),
  logLine(29, 'ERROR', 'ticket #4455 Failed to search logs: upstream request timed out after 30s'),
  logLine(20, 'WARN', 'ticket #9001 retry scheduled in 30s'),
  logLine(12, 'INFO', 'ticket #4501 job job-preview-running claimed'),
  logLine(11, 'INFO', 'ticket #4501 reading conversation snapshot'),
  logLine(4, 'INFO', 'worker idle, polling for jobs'),
]

function daysOf(value: number | undefined): number | undefined {
  return value === undefined || !Number.isFinite(value) ? undefined : value
}

function matchesQuery(run: PreviewRun, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [String(run.ticketId), run.jobId, run.customerMessage, run.email].some((field) => field.toLowerCase().includes(needle))
}

function matchesStatus(run: PreviewRun, status: TraceStatusFilter | undefined): boolean {
  if (!status || status === 'all') return true
  return status === 'running' ? ['claimed', 'sandbox_creating', 'running', 'finalizing'].includes(run.status) : run.status === status
}

const skillSources: SkillItem[] = [
  {
    id: 'core-casework',
    name: 'core-casework',
    description: 'Core casework investigation standards & evidence rules',
    content: '---\nname: core-casework\ndescription: Core casework investigation standards & evidence rules\n---\n\n# Core Casework Standards\n\n1. Verify customer tenant and workspace ID before inspecting telemetry.\n2. Always cite verified read-only evidence from OpenConnector.\n3. Never promise billing refunds or SLA credits; escalate to human specialist.\n4. Keep public replies concise, clear, and strictly in English.',
    revision: 'preview-1',
    edited: false,
    repo_changed_since_edit: false,
  },
  {
    id: 'app-run-investigation',
    name: 'app-run-investigation',
    description: 'Workflow 500 / timeout triage & SigNoz log queries',
    content: '---\nname: app-run-investigation\ndescription: Workflow 500 / timeout triage & SigNoz log queries\n---\n\n# App Run Investigation SOP\n\n- Query `signoz_search_logs` using `service_name = "dify-api"` and the reported timestamp window.\n- Identify upstream HTTP node timeouts vs internal platform errors.\n- Summarize actionable mitigation steps without exposing internal stack traces.',
    revision: 'preview-1',
    edited: true,
    repo_changed_since_edit: false,
  },
  {
    id: 'billing-quota-check',
    name: 'billing-quota-check',
    description: 'Plan upgrade and message credit checks',
    content: '---\nname: billing-quota-check\ndescription: Plan upgrade and message credit checks\n---\n\n# Billing Quota Check\n\n- Confirm the paid invoice before reading the tenant quota.\n- Credits refresh within an hour of an upgrade; report anything older as a sync delay.',
    revision: 'preview-1',
    edited: true,
    repo_changed_since_edit: true,
  },
]
// What each skill looked like in the repository, for "restore".
const skillOriginals: Record<string, string> = Object.fromEntries(skillSources.map((skill) => [skill.id, skill.content]))
const previewSkills: SkillItem[] = skillSources.map((skill) => ({ ...skill }))
let skillRevisionCounter = 1

export const previewAdminApi: AdminApiClient = {
  async getSession() { return { username: 'admin', csrfToken: 'preview', forcePasswordChange: false } },
  async login() { return this.getSession() },
  async logout() { return undefined },
  async changePassword() { return undefined },
  async getConfig() { return snapshot },
  // Takes the config as given, so run / pause (`desiredState`) toggles, and bumps the revision.
  async saveConfig(input) {
    revisionCounter += 1
    snapshot = {
      ...snapshot,
      revision: `cfg-preview-${revisionCounter}`,
      createdAt: new Date().toISOString(),
      actor: 'preview-admin',
      config: input.config,
    }
    return snapshot
  },
  async getTraces(input = {}) {
    const days = daysOf(input.days)
    const items = previewRuns
      .filter((run) => matchesStatus(run, input.status))
      .filter((run) => matchesQuery(run, input.query ?? ''))
      .filter((run) => days === undefined || run.startedAgoMs <= days * 24 * HOUR)
      .map(listItemOf)
    return { items, total: items.length }
  },
  async getTrace(ticketId, jobId) {
    const run = previewRuns.find((entry) => entry.jobId === jobId) ?? previewRuns.find((entry) => entry.ticketId === ticketId) ?? previewRuns[0]!
    return detailOf(run)
  },
  async resolveDeliveryByStaff() {
    return { status: 'resolved_by_staff' }
  },
  async retryJob(jobId) {
    return { ok: true, message: `Job ${jobId} requeued` }
  },
  async getModelSettings() {
    return {
      provider: 'openai',
      base_url: 'https://api.tokener.dev/v1',
      model: 'gpt-5.6-terra',
      api_key_masked: 'sk-hIey...GlqfZ',
      has_key: true,
      reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
      reasoning_effort: 'medium',
      refusal_fallback: false,
    }
  },
  async saveModelSettings(data) {
    return { ok: true, message: 'Settings saved' }
  },
  async testModelConnection(data) {
    return {
      ok: true,
      status_code: 200,
      latency_ms: 142,
      message: 'Connection successful',
      sample_text: 'pong',
    }
  },
  async detectReasoningLevels(data) {
    if (data.provider === 'anthropic') {
      return { ok: true, levels: ['low', 'medium', 'high', 'xhigh', 'max'], refusal_fallback: true, message: '检测到 5 档思考程度' }
    }
    return { ok: true, levels: ['low', 'medium', 'high', 'xhigh'], message: '检测到 4 档思考程度' }
  },
  async getMcpMesh() {
    return {
      services: [
        {
          id: 'openconnector',
          name: 'openconnector',
          label: 'OpenConnector Read-only Investigation Gateway',
          service_type: 'query',
          endpoint: 'https://open-connector.yyg066340.workers.dev/mcp',
          online: true,
          latency_ms: 45,
          tool_count: 4,
          error: null,
          tools: [
            { name: 'list_connections', description: 'List scoped connections' },
            {
              name: 'search_actions',
              description: 'Search scoped actions',
              inputSchema: {
                properties: {
                  query: { type: 'string', description: 'What the action should do' },
                  limit: { type: 'integer', description: 'Largest number of results' },
                },
                required: ['query'],
              },
            },
            { name: 'get_action_guide', description: 'Inspect live action schema and risk' },
            { name: 'execute_action', description: 'Execute verified read-only actions' },
          ],
        },
        {
          id: 'zendesk-browser-relay',
          name: 'zendesk-browser-relay',
          label: 'Zendesk Browser Relay (Delivery)',
          service_type: 'action',
          endpoint: 'https://zendesk.smlershou.top/zendesk-browser-relay',
          online: true,
          latency_ms: 68,
          tool_count: 1,
          error: null,
          tools: [{ name: 'send_zendesk_native_message', description: 'Send browser native messaging reply' }],
        },
        {
          id: 'signoz',
          name: 'signoz',
          label: 'SigNoz Log Search',
          service_type: 'query',
          endpoint: 'https://signoz.internal.example.com/mcp',
          online: false,
          latency_ms: 0,
          tool_count: 1,
          error: 'connect ETIMEDOUT 10.0.4.17:443',
          tools: [{ name: 'search_logs', description: 'Search application logs' }],
        },
      ],
      total_tools: 6,
    }
  },
  async getSkills() {
    return previewSkills.map((skill) => ({ ...skill }))
  },
  async saveSkill(id, content) {
    const skill = previewSkills.find((entry) => entry.id === id)
    if (!skill) throw new Error(`Unknown skill ${id}`)
    skillRevisionCounter += 1
    skill.content = content
    skill.edited = content !== skillOriginals[id]
    skill.repo_changed_since_edit = false
    skill.revision = `preview-${skillRevisionCounter}`
    return { ...skill }
  },
  async restoreSkill(id) {
    const skill = previewSkills.find((entry) => entry.id === id)
    if (!skill) throw new Error(`Unknown skill ${id}`)
    skillRevisionCounter += 1
    skill.content = skillOriginals[id] ?? skill.content
    skill.edited = false
    skill.repo_changed_since_edit = false
    skill.revision = `preview-${skillRevisionCounter}`
    return { ...skill }
  },
  async skipJob(jobId) {
    return { ok: true, job_id: jobId, message: `Job ${jobId} skipped` }
  },
  async escalateJob(jobId) {
    return { ok: true, ticket_id: 1234, message: `Job ${jobId} escalated` }
  },
  async getControlMode() {
    return { mode: 'live' }
  },
  async setControlMode(mode) {
    return { ok: true, mode }
  },
  async getSafetySettings() {
    return {
      escalation_keywords: ['退款', '投诉', '人工'],
      auto_escalate_on_fail: true,
      max_retries: 2,
      ticket_blacklist: [4308],
      requester_blacklist: [],
      feishu_webhook_url: '',
    }
  },
  async saveSafetySettings(_data) {
    return { ok: true, message: 'Saved safety settings' }
  },
  async testFeishuWebhook(_data) {
    return { ok: true, status_code: 200, latency_ms: 120, message: 'Test message sent' }
  },
  async getLiveLogs(tail = 150) {
    return { lines: previewLogLines.slice(-tail), total: previewLogLines.length, available: true }
  },
}
