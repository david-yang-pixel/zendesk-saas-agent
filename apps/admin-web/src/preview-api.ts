import type { AdminApiClient } from './api/client'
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

export const previewAdminApi: AdminApiClient = {
  async getSession() { return { username: 'admin', csrfToken: 'preview', forcePasswordChange: false } },
  async login() { return this.getSession() },
  async logout() { return undefined },
  async changePassword() { return undefined },
  async getConfig() { return snapshot },
  async saveConfig(input) {
    snapshot = {
      ...snapshot,
      revision: 'cfg-preview-saved',
      createdAt: new Date().toISOString(),
      actor: 'preview-admin',
      config: input.config,
    }
    return snapshot
  },
  async getTraces() {
    return {
      items: [
        {
          ticket_id: 3726,
          job_id: 'job-preview-1',
          session_id: 'sess-preview-1',
          status: 'completed',
          created_at: '2026-09-02T10:00:00Z',
          finished_at: '2026-09-02T10:00:25Z',
          duration: '25s',
          customer_message: 'Why is my workflow returning 500 internal server error when calling our webhook node?',
          requester_email: 'customer@acme.com',
          model: 'gpt-5.6-terra',
          tool_calls_count: 2,
          reply_preview: 'Hello! After investigating your app workflow logs in SigNoz...',
          delivery_status: 'sent',
          has_trace: true,
          ticket_coverage: {
            status: 'answered',
            latest_customer_seq: 4,
            answered_customer_seq: 4,
            answered_by_job_id: 'job-preview-1',
            pending_age_seconds: null,
            human_takeover: false,
          },
        },
        {
          ticket_id: 4217,
          job_id: 'job-preview-2',
          session_id: 'sess-preview-2',
          status: 'awaiting_customer',
          created_at: '2026-09-02T09:42:18Z',
          finished_at: '2026-09-02T09:42:49Z',
          duration: '31s',
          customer_message: 'We upgraded to Professional plan 2 hours ago, but the workspace message credits have not refreshed yet.',
          requester_email: 'ops@northstar.io',
          model: 'gpt-5.6-terra',
          tool_calls_count: 1,
          reply_preview: 'Internal draft: verified Stripe invoice paid, quota sync lagging...',
          delivery_status: 'uncertain',
          has_trace: true,
          ticket_coverage: {
            status: 'pending',
            latest_customer_seq: 6,
            answered_customer_seq: 5,
            answered_by_job_id: 'job-preview-2',
            pending_age_seconds: 540,
            human_takeover: false,
          },
        },
        {
          ticket_id: 4308,
          job_id: 'job-preview-3',
          session_id: 'sess-preview-3',
          status: 'cancelled',
          created_at: '2026-09-02T09:15:04Z',
          finished_at: '2026-09-02T09:15:06Z',
          duration: '2s',
          customer_message: 'Please transfer to human agent immediately regarding enterprise refund.',
          requester_email: 'billing@kestrel.co',
          model: 'gpt-5.6-terra',
          tool_calls_count: 0,
          reply_preview: '',
          delivery_status: undefined,
          has_trace: false,
          ticket_coverage: {
            status: 'pending',
            latest_customer_seq: 2,
            answered_customer_seq: null,
            answered_by_job_id: null,
            pending_age_seconds: 1860,
            human_takeover: true,
          },
        },
      ],
      total: 3,
    }
  },
  async getTrace(ticketId, jobId) {
    if (ticketId === 4217 || jobId === 'job-preview-2') {
      return {
        ticket_id: 4217,
        job_id: 'job-preview-2',
        status: 'awaiting_customer',
        created_at: '2026-09-02T09:42:18Z',
        finished_at: '2026-09-02T09:42:49Z',
        duration: '31s',
        customer_message: 'We upgraded to Professional plan 2 hours ago, but the workspace message credits have not refreshed yet.',
        requester_email: 'ops@northstar.io',
        model: 'gpt-5.6-terra',
        steps: [
          {
            type: 'thinking',
            thinking: 'Check tenant subscription quota in DB gateway before replying to the customer.',
          },
          {
            type: 'tool_call',
            toolName: 'db_gateway_query',
            service: 'db-gateway',
            arguments: { query: "SELECT tenant_id, plan, message_credits, updated_at FROM tenant_billing WHERE email = 'ops@northstar.io' LIMIT 5" },
            result: [{ tenant_id: 'tnt_98a1', plan: 'professional', message_credits: 5000, updated_at: '2026-09-02T09:40:12Z' }],
          },
        ],
        final_reply: 'Hi team,\n\nWe verified that your workspace is now on the Professional tier and the credit refresh job has completed. Please refresh your browser tab to see the updated balance.',
        reply_kind: 'internal_draft',
        delivery: {
          channel: 'browser-relay',
          status: 'uncertain',
          delivery_id: 'dlv_90184a',
          total_duration_ms: 980,
        },
        ticket_coverage: {
          status: 'pending',
          latest_customer_seq: 6,
          answered_customer_seq: 5,
          answered_by_job_id: 'job-preview-2',
          pending_age_seconds: 540,
          human_takeover: false,
        },
      }
    }
    if (ticketId === 4308 || jobId === 'job-preview-3') {
      return {
        ticket_id: 4308,
        job_id: 'job-preview-3',
        status: 'cancelled',
        created_at: '2026-09-02T09:15:04Z',
        finished_at: '2026-09-02T09:15:06Z',
        duration: '2s',
        customer_message: 'Please transfer to human agent immediately regarding enterprise refund.',
        requester_email: 'billing@kestrel.co',
        model: 'gpt-5.6-terra',
        steps: [],
        final_reply: '',
        error: '客户消息命中人工转接关键词（transfer to human / refund），模式 B 保护已中止 AI 自动回复并推送飞书告警。',
        ticket_coverage: {
          status: 'pending',
          latest_customer_seq: 2,
          answered_customer_seq: null,
          answered_by_job_id: null,
          pending_age_seconds: 1860,
          human_takeover: true,
        },
      }
    }
    return {
      ticket_id: ticketId,
      job_id: 'job-preview-1',
      status: 'completed',
      created_at: '2026-09-02T10:00:00Z',
      finished_at: '2026-09-02T10:00:25Z',
      duration: '25s',
      customer_message: 'Why is my workflow returning 500 internal server error when calling our webhook node?',
      requester_email: 'customer@acme.com',
      model: 'gpt-5.6-terra',
      steps: [
        {
          type: 'thinking',
          thinking: 'The customer is reporting a 500 error on workflow execution. I will query SigNoz for logs around 10:00 UTC.',
        },
        {
          type: 'tool_call',
          toolName: 'signoz_search_logs',
          service: 'signoz',
          arguments: { query: 'service_name = "dify-api" AND status >= 500' },
          result: [
            { timestamp: '2026-09-02T09:59:58Z', node: 'http_request_2', status: 504, message: 'Connection timeout to external webhook' },
            { timestamp: '2026-09-02T09:59:59Z', node: 'workflow_runner', status: 500, message: 'Unhandled upstream timeout' },
          ],
          evidence_ids: ['ev_signoz_01', 'ev_run_993'],
        },
      ],
      final_reply: 'Hello!\n\nWe checked the server telemetry for your workflow run. The 500 error was caused by an upstream timeout from the third-party HTTP webhook node (http_request_2) after 30s.\n\nPlease increase the node timeout or verify that your webhook endpoint responds within 30 seconds.\n\n---\nThis reply was sent by Dify AI Agent. If this does not resolve your issue, reply “human”.',
      delivery: {
        channel: 'browser-relay',
        status: 'sent',
        total_duration_ms: 1250,
        timings: { channel_ms: 340 },
      },
      ticket_coverage: {
        status: 'answered',
        latest_customer_seq: 4,
        answered_customer_seq: 4,
        answered_by_job_id: 'job-preview-1',
        pending_age_seconds: null,
        human_takeover: false,
      },
    }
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
  async detectReasoningLevels() {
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
          tools: [
            { name: 'list_connections', description: 'List scoped connections' },
            { name: 'search_actions', description: 'Search scoped actions' },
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
          tools: [{ name: 'send_zendesk_native_message', description: 'Send browser native messaging reply' }],
        },
      ],
      total_tools: 5,
    }
  },
  async getSkills() {
    return [
      {
        name: 'core-casework',
        description: 'Core casework investigation standards & evidence rules',
        path: '/app/skills/core-casework/SKILL.md',
        content: '# Core Casework Standards\n\n1. Verify customer tenant and workspace ID before inspecting telemetry.\n2. Always cite verified read-only evidence from OpenConnector.\n3. Never promise billing refunds or SLA credits; escalate to human specialist.\n4. Keep public replies concise, clear, and strictly in English.',
      },
      {
        name: 'app-run-investigation',
        description: 'Workflow 500 / timeout triage & SigNoz log queries',
        path: '/app/skills/app-run-investigation/SKILL.md',
        content: '# App Run Investigation SOP\n\n- Query `signoz_search_logs` using `service_name = "dify-api"` and the reported timestamp window.\n- Identify upstream HTTP node timeouts vs internal platform errors.\n- Summarize actionable mitigation steps without exposing internal stack traces.',
      },
    ]
  },
  async saveSkill(skillName, content) {
    return { ok: true, message: `Saved skill ${skillName}` }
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
  async getLiveLogs(_tail) {
    return { lines: ['[INFO] Container running normally', '[INFO] Worker idle polling'], total: 2 }
  },
}
