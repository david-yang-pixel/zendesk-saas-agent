<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import EmptyState from '../components/EmptyState.vue'
import { ADMIN_API_KEY } from '../api/client'
import type { AdminApiClient } from '../api/client'
import { useI18n } from '../composables/useI18n'
import { reasonLabel } from '../reason-labels'

const injectedApi = inject(ADMIN_API_KEY)
if (!injectedApi) throw new Error('Admin API client is not provided')
const api: AdminApiClient = injectedApi
const { t, locale } = useI18n()

interface TicketCoverage {
  status: 'unknown' | 'pending' | 'answered'
  latest_customer_seq: number | null
  answered_customer_seq: number | null
  answered_by_job_id: string | null
  pending_age_seconds: number | null
  human_takeover: boolean | null
}

interface TraceItem {
  ticket_id: number
  job_id: string
  session_id?: string
  status: string
  created_at: string
  finished_at?: string
  duration: string
  customer_message: string
  requester_email: string
  model: string
  tool_calls_count: number
  reply_preview: string
  delivery_status?: string
  has_trace: boolean
  ticket_coverage?: TicketCoverage
}

interface TraceDetail {
  ticket_id: number
  job_id: string
  status: string
  created_at: string
  finished_at?: string
  duration: string
  customer_message: string
  requester_email: string
  model: string
  steps: Array<{
    type: 'thinking' | 'tool_call' | 'answer'
    thinking?: string
    toolCallId?: string
    call_id?: string
    toolName?: string
    service?: string
    arguments?: any
    result?: any
    status?: string
    evidence_ids?: string[]
    text?: string
  }>
  final_reply: string
  reply_kind?: 'public' | 'internal_draft'
  delivery?: {
    channel: string
    status: string
    delivery_id?: string
    total_duration_ms?: number
    timings?: Record<string, number>
  }
  error?: string
  ticket_coverage?: TicketCoverage
}

const query = ref('')
const statusFilter = ref<'all' | 'completed' | 'running' | 'failed'>('all')
const traceList = ref<TraceItem[]>([])
const selectedTicketId = ref<number | null>(null)
const selectedJobId = ref<string | null>(null)
const selectedDetail = ref<TraceDetail | null>(null)
const loadingList = ref(false)
const loadingDetail = ref(false)
const errorMessage = ref('')
const actionMessage = ref('')
const actionTone = ref<'info' | 'success' | 'danger'>('info')
const thinkingExpanded = ref(true)
const isProcessingLogExpanded = ref(false)
const queueDrawerOpen = ref(false)
const selectedCoverage = computed(() => selectedDetail.value?.ticket_coverage)
let detailRequest = 0

const currentIndex = computed(() => traceList.value.findIndex((i) => i.job_id === selectedJobId.value))
const canGoPrev = computed(() => currentIndex.value > 0)
const canGoNext = computed(() => currentIndex.value >= 0 && currentIndex.value < traceList.value.length - 1)

function goPrevTicket() {
  if (!canGoPrev.value) return
  const item = traceList.value[currentIndex.value - 1]
  if (item) selectTicket(item.ticket_id, item.job_id, false)
}

function goNextTicket() {
  if (!canGoNext.value) return
  const item = traceList.value[currentIndex.value + 1]
  if (item) selectTicket(item.ticket_id, item.job_id, false)
}

// Modal dialog state
type DialogAction = 'skip' | 'escalate' | 'staff-resolution' | null
const dialogAction = ref<DialogAction>(null)
const dialogTargetJobId = ref<string | undefined>(undefined)

const dialogConfig = computed(() => {
  if (dialogAction.value === 'skip') {
    return {
      title: t('runs.confirm.skip_title'),
      description: t('runs.confirm.skip_desc'),
      confirmLabel: t('runs.confirm.skip_ok'),
      tone: 'danger' as const,
      inputLabel: '',
      inputPlaceholder: '',
    }
  }
  if (dialogAction.value === 'escalate') {
    return {
      title: t('runs.confirm.escalate_title'),
      description: t('runs.confirm.escalate_desc'),
      confirmLabel: t('runs.confirm.escalate_ok'),
      tone: 'danger' as const,
      inputLabel: '',
      inputPlaceholder: '',
    }
  }
  if (dialogAction.value === 'staff-resolution') {
    return {
      title: t('runs.delivery.staff_title'),
      description: t('runs.delivery.staff_prompt'),
      confirmLabel: t('common.confirm'),
      tone: 'primary' as const,
      inputLabel: locale.value === 'zh-CN' ? 'Zendesk 公开消息 ID' : 'Zendesk Public Message ID',
      inputPlaceholder: t('runs.delivery.staff_placeholder'),
    }
  }
  return {
    title: '',
    description: '',
    confirmLabel: t('common.confirm'),
    tone: 'primary' as const,
    inputLabel: '',
    inputPlaceholder: '',
  }
})

function showActionNotice(msg: string, tone: 'info' | 'success' | 'danger' = 'info', autoClear = true) {
  actionMessage.value = msg
  actionTone.value = tone
  if (autoClear) {
    setTimeout(() => {
      if (actionMessage.value === msg) actionMessage.value = ''
    }, 4500)
  }
}

function formatPendingAge(seconds?: number | null): string {
  if (seconds == null) return t('runs.coverage.unknown')
  const units = [['day', 86400], ['hour', 3600], ['minute', 60]] as const
  const [unit, divisor] = units.find(([, size]) => seconds >= size) ?? ['second', 1]
  return new Intl.NumberFormat(locale.value, { style: 'unit', unit, unitDisplay: 'short' })
    .format(Math.floor(seconds / divisor))
}

const activeTab = ref<'tickets' | 'console'>('tickets')
const liveLogs = ref<string[]>([])
const loadingLogs = ref(false)
const logFilter = ref('')
const logLevel = ref<'all' | 'error' | 'warn'>('all')
const autoRefreshLogs = ref(false)
let logTimer: ReturnType<typeof setInterval> | null = null

async function loadLiveLogs() {
  loadingLogs.value = true
  try {
    const res = await api.getLiveLogs(200)
    liveLogs.value = res.lines || []
  } catch (err: any) {
    liveLogs.value = [`[ERROR] 获取实时日志失败: ${err.message}`]
  } finally {
    loadingLogs.value = false
  }
}

watch(autoRefreshLogs, (enabled) => {
  if (enabled) {
    if (activeTab.value === 'console' && liveLogs.value.length === 0) {
      loadLiveLogs()
    }
    logTimer = setInterval(() => {
      if (activeTab.value === 'console') {
        loadLiveLogs()
      }
    }, 3000)
  } else if (logTimer) {
    clearInterval(logTimer)
    logTimer = null
  }
})

watch(activeTab, (tab) => {
  if (tab === 'console') {
    queueDrawerOpen.value = false
    if (liveLogs.value.length === 0) loadLiveLogs()
  }
})

onUnmounted(() => {
  if (logTimer) {
    clearInterval(logTimer)
    logTimer = null
  }
})

function getLineClass(line: string): string {
  if (line.includes('ERROR') || line.includes('error') || line.includes('Exception') || line.includes('Traceback') || line.includes('Failed')) return 'line-error'
  if (line.includes('WARN') || line.includes('warn')) return 'line-warn'
  if (line.includes('POST') || line.includes('GET') || line.includes('HTTP')) return 'line-http'
  if (line.includes('Worker') || line.includes('pi_worker') || line.includes('job_id')) return 'line-worker'
  return 'line-default'
}

const filteredLogs = computed(() => {
  let list = liveLogs.value
  if (logLevel.value === 'error') {
    list = list.filter((l) => l.includes('ERROR') || l.includes('error') || l.includes('Exception') || l.includes('Failed'))
  } else if (logLevel.value === 'warn') {
    list = list.filter((l) => l.includes('WARN') || l.includes('warn') || l.includes('ERROR') || l.includes('error'))
  }
  if (logFilter.value.trim()) {
    const kw = logFilter.value.trim().toLowerCase()
    list = list.filter((l) => l.toLowerCase().includes(kw))
  }
  return list
})

async function loadTraces() {
  loadingList.value = true
  errorMessage.value = ''
  try {
    const res = await api.getTraces({
      query: query.value,
      status: statusFilter.value,
    })
    traceList.value = res.items || []
    if (traceList.value.length > 0 && selectedTicketId.value === null) {
      selectTicket(traceList.value[0].ticket_id, traceList.value[0].job_id, false)
    }
  } catch (err: any) {
    errorMessage.value = err.message || '获取工单推演流水失败'
  } finally {
    loadingList.value = false
  }
}

async function refreshTraces() {
  const ticketId = selectedTicketId.value
  const jobId = selectedJobId.value
  await loadTraces()
  if (ticketId !== null && ticketId === selectedTicketId.value && jobId === selectedJobId.value) {
    await selectTicket(ticketId, jobId ?? undefined, false)
  }
}

async function selectTicket(ticketId: number, jobId?: string, closeDrawer = true) {
  const request = ++detailRequest
  selectedTicketId.value = ticketId
  selectedJobId.value = jobId ?? null
  if (closeDrawer) queueDrawerOpen.value = false
  loadingDetail.value = true
  selectedDetail.value = null
  isProcessingLogExpanded.value = false
  try {
    const detail = await api.getTrace(ticketId, jobId)
    if (request === detailRequest) selectedDetail.value = detail
  } catch (err: any) {
    console.error('Failed to load trace detail:', err)
  } finally {
    if (request === detailRequest) loadingDetail.value = false
  }
}

function openStaffResolutionDialog() {
  const delivery = selectedDetail.value?.delivery
  if (delivery?.status !== 'uncertain' || !delivery.delivery_id || !api.resolveDeliveryByStaff) return
  dialogAction.value = 'staff-resolution'
}

function requestSkipJob(jobId?: string) {
  dialogTargetJobId.value = jobId || selectedDetail.value?.job_id
  if (!dialogTargetJobId.value) return
  dialogAction.value = 'skip'
}

function requestEscalateJob(jobId?: string) {
  dialogTargetJobId.value = jobId || selectedDetail.value?.job_id
  if (!dialogTargetJobId.value) return
  dialogAction.value = 'escalate'
}

async function handleDialogConfirm(value: string) {
  const action = dialogAction.value
  const targetId = dialogTargetJobId.value
  dialogAction.value = null
  dialogTargetJobId.value = undefined

  if (action === 'staff-resolution') {
    const delivery = selectedDetail.value?.delivery
    if (!delivery?.delivery_id || !api.resolveDeliveryByStaff || !value) return
    try {
      await api.resolveDeliveryByStaff(delivery.delivery_id, value)
      showActionNotice(locale.value === 'zh-CN' ? '已登记人工处理结果。' : 'Staff resolution recorded.', 'success')
      await refreshTraces()
    } catch (error: any) {
      showActionNotice(error.message || '登记失败', 'danger', false)
    }
    return
  }

  if (action === 'skip' && targetId) {
    showActionNotice('正在标记跳过…', 'info', false)
    try {
      await api.skipJob(targetId)
      showActionNotice('已终止并跳过该工单。', 'success')
      await loadTraces()
      if (selectedTicketId.value) {
        await selectTicket(selectedTicketId.value, selectedJobId.value ?? undefined, false)
      }
    } catch (err: any) {
      showActionNotice(`跳过失败：${err.message}`, 'danger', false)
    }
    return
  }

  if (action === 'escalate' && targetId) {
    showActionNotice('正在转交人工…', 'info', false)
    try {
      await api.escalateJob(targetId)
      showActionNotice('已转交人工并触发飞书告警。', 'success')
      await loadTraces()
      if (selectedTicketId.value) {
        await selectTicket(selectedTicketId.value, selectedJobId.value ?? undefined, false)
      }
    } catch (err: any) {
      showActionNotice(`转交人工失败：${err.message}`, 'danger', false)
    }
  }
}

async function retryCurrentJob() {
  if (!selectedDetail.value) return
  const jobId = selectedDetail.value.job_id
  showActionNotice('正在重新入队…', 'info', false)
  try {
    await api.retryJob(jobId)
    showActionNotice('已重新入队，Pi Agent 即将重新推理。', 'success')
    await loadTraces()
    if (selectedTicketId.value) {
      await selectTicket(selectedTicketId.value, selectedJobId.value ?? undefined, false)
    }
  } catch (err: any) {
    showActionNotice(`重试失败：${err.message}`, 'danger', false)
  }
}

const expandedTools = ref<Record<number, boolean>>({})
const expandedTables = ref<Record<number, boolean>>({})
const copiedKey = ref('')

const toolCallSteps = computed(() => {
  if (!selectedDetail.value?.steps) return []
  return selectedDetail.value.steps.filter((s) => s.type === 'tool_call' || s.toolName)
})

const thinkingSteps = computed(() => {
  if (!selectedDetail.value?.steps) return []
  return selectedDetail.value.steps.filter((s) => s.type === 'thinking')
})

function isToolExpanded(idx: number): boolean {
  return expandedTools.value[idx] !== false
}

function toggleToolExpand(idx: number) {
  expandedTools.value[idx] = !isToolExpanded(idx)
}

function isTableExpanded(idx: number): boolean {
  return !!expandedTables.value[idx]
}

function toggleTableExpand(idx: number) {
  expandedTables.value[idx] = !isTableExpanded(idx)
}

function copyText(text: string, key: string) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => {})
  }
  copiedKey.value = key
  setTimeout(() => {
    if (copiedKey.value === key) copiedKey.value = ''
  }, 2000)
}

function serviceBadgeClass(service?: string): string {
  if (service === 'db-gateway' || service === 'db') return 'svc--db'
  if (service === 'signoz') return 'svc--signoz'
  if (service === 'docs') return 'svc--docs'
  if (service === 'zendesk') return 'svc--zd'
  if (service === 'source') return 'svc--source'
  if (service === 'github') return 'svc--github'
  if (service === 'feishu') return 'svc--feishu'
  if (service?.includes('relay')) return 'svc--relay'
  return 'svc--default'
}

function isTabular(val: any): boolean {
  if (!Array.isArray(val) || val.length === 0) return false
  return typeof val[0] === 'object' && val[0] !== null
}

function getTableHeaders(rows: any[]): string[] {
  if (!Array.isArray(rows) || rows.length === 0) return []
  return Object.keys(rows[0])
}

onMounted(() => {
  loadTraces()
})
</script>

<template>
  <div class="runs-stage-root">
    <!-- Integrated Command Bar -->
    <header class="stage-bar">
      <div class="stage-bar__left">
        <button
          v-if="activeTab === 'tickets'"
          type="button"
          :class="['queue-trigger', { active: queueDrawerOpen }]"
          :aria-expanded="queueDrawerOpen"
          @click="queueDrawerOpen = !queueDrawerOpen"
        >
          <AppIcon name="inbox" :size="14" />
          <span>{{ t('runs.sidebar.title') }}</span>
          <span v-if="traceList.length > 0" class="queue-trigger__count tabular">{{ traceList.length }}</span>
          <AppIcon name="chevron" :size="13" :class="['queue-trigger__caret', { open: queueDrawerOpen }]" />
        </button>

        <div v-if="activeTab === 'tickets' && selectedDetail" class="ticket-nav-pill hero-title-line">
          <button type="button" class="stepper-btn" :disabled="!canGoPrev" aria-label="上一条工单" @click="goPrevTicket">
            <AppIcon name="arrow-up" :size="13" />
          </button>
          <span class="ticket-nav-id mono tabular">#{{ selectedDetail.ticket_id }}</span>
          <span :class="['status-pill', selectedDetail.status]">{{ selectedDetail.status }}</span>
          <button type="button" class="stepper-btn" :disabled="!canGoNext" aria-label="下一条工单" @click="goNextTicket">
            <AppIcon name="arrow-down" :size="13" />
          </button>
        </div>
      </div>

      <div class="stage-bar__right">
        <div class="segmented-pill" role="tablist">
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'tickets'"
            :class="['segmented-pill__btn', 'mode-tab', { active: activeTab === 'tickets' }]"
            @click="activeTab = 'tickets'"
          >
            <AppIcon name="message" :size="13" />
            <span>{{ t('runs.tab.tickets') }}</span>
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'console'"
            :class="['segmented-pill__btn', 'mode-tab', { active: activeTab === 'console' }]"
            @click="activeTab = 'console'"
          >
            <AppIcon name="terminal" :size="13" />
            <span>{{ t('runs.tab.console') }}</span>
            <span v-if="autoRefreshLogs" class="live-dot" aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>

    <!-- Tab 1: Full-Canvas Ticket Stage + Floating Queue Drawer -->
    <div v-show="activeTab === 'tickets'" class="stage-body">
      <!-- Backdrop for Floating Queue Drawer -->
      <div
        v-if="queueDrawerOpen"
        class="queue-backdrop"
        aria-hidden="true"
        @click="queueDrawerOpen = false"
      />

      <!-- Floating Collapsible Queue Drawer (Always mounted for instant open & test access) -->
      <aside :class="['floating-queue', { open: queueDrawerOpen }]" :aria-hidden="!queueDrawerOpen">
        <div class="trace-sidebar__header">
          <div class="queue-head-row">
            <div class="queue-head-title">
              <h2>{{ t('runs.sidebar.title') }}</h2>
              <span class="queue-total-tag tabular">{{ traceList.length }}</span>
            </div>
            <div class="queue-head-actions">
              <button
                type="button"
                class="btn-icon icon-btn"
                :title="t('runs.console.refresh_btn')"
                :aria-label="t('runs.console.refresh_btn')"
                :disabled="loadingList"
                @click="refreshTraces"
              >
                <AppIcon name="refresh" :size="14" :class="{ spinning: loadingList }" />
              </button>
              <button
                type="button"
                class="icon-btn"
                aria-label="收起工单队列"
                @click="queueDrawerOpen = false"
              >
                <AppIcon name="x" :size="15" />
              </button>
            </div>
          </div>

          <div class="search-field">
            <AppIcon name="search" :size="14" class="search-field__icon" />
            <input
              v-model="query"
              type="text"
              class="search-field__input"
              :placeholder="t('runs.search.placeholder')"
              @input="loadTraces"
            />
            <button
              v-if="query"
              type="button"
              class="search-field__clear"
              aria-label="清除搜索"
              @click="query = ''; loadTraces()"
            >
              <AppIcon name="x" :size="12" />
            </button>
          </div>

          <div class="filter-strip" role="group" aria-label="状态筛选">
            <button
              type="button"
              :class="['filter-chip', { active: statusFilter === 'all' }]"
              @click="statusFilter = 'all'; loadTraces()"
            >
              {{ t('runs.filter.all') }}
            </button>
            <button
              type="button"
              :class="['filter-chip', { active: statusFilter === 'completed' }]"
              @click="statusFilter = 'completed'; loadTraces()"
            >
              {{ t('runs.filter.completed') }}
            </button>
            <button
              type="button"
              :class="['filter-chip', { active: statusFilter === 'running' }]"
              @click="statusFilter = 'running'; loadTraces()"
            >
              {{ t('runs.filter.running') }}
            </button>
            <button
              type="button"
              :class="['filter-chip', { active: statusFilter === 'failed' }]"
              @click="statusFilter = 'failed'; loadTraces()"
            >
              {{ t('runs.filter.failed') }}
            </button>
          </div>
        </div>

        <div v-if="errorMessage" class="queue-error" role="alert">
          <AppIcon name="alert" :size="14" />
          <span>{{ errorMessage }}</span>
        </div>

        <div v-if="!loadingList && traceList.length > 0" class="ticket-list">
          <button
            v-for="item in traceList"
            :key="item.job_id"
            type="button"
            :class="['ticket-item', { active: selectedJobId === item.job_id }]"
            @click="selectTicket(item.ticket_id, item.job_id)"
          >
            <div class="ticket-item__top">
              <span class="ticket-id mono tabular">#{{ item.ticket_id }}</span>
              <span :class="['run-state-tag', `state-${item.status}`]">
                <span class="run-state-tag__dot" aria-hidden="true" />
                {{ item.status }}
              </span>
              <span class="ticket-duration mono tabular">{{ item.duration }}</span>
            </div>

            <div class="ticket-preview">
              {{ item.customer_message || item.reply_preview || ('工单 #' + item.ticket_id) }}
            </div>

            <div class="ticket-subline">
              <span v-if="item.requester_email" class="ticket-email">{{ item.requester_email }}</span>
              <span class="ticket-time mono tabular">{{ item.created_at.slice(11, 19) }}</span>
            </div>

            <div v-if="item.tool_calls_count > 0 || item.delivery_status" class="ticket-chips">
              <span v-if="item.tool_calls_count > 0" class="mini-chip">
                <AppIcon name="wrench" :size="11" />
                <span class="tabular">{{ item.tool_calls_count }} {{ locale === 'zh-CN' ? '工具' : 'tools' }}</span>
              </span>
              <span v-if="item.delivery_status" class="mini-chip" :class="{ 'mini-chip--accent': item.delivery_status === 'sent' }">
                <AppIcon name="send" :size="11" />
                <span>{{ item.delivery_status }}</span>
              </span>
            </div>

            <div class="ticket-coverage-summary">
              <span>
                {{ t('runs.coverage.list_latest') }}
                <template v-if="item.ticket_coverage?.latest_customer_seq != null">#{{ item.ticket_coverage.latest_customer_seq }}</template>
              </span>
              <strong :class="{ 'coverage-pending': item.ticket_coverage?.status === 'pending', 'coverage-answered': item.ticket_coverage?.status === 'answered' }">
                {{ t('runs.coverage.' + (item.ticket_coverage?.status ?? 'unknown')) }}
              </strong>
              <span v-if="item.ticket_coverage?.status === 'pending' && item.ticket_coverage.pending_age_seconds != null" class="tabular">
                {{ formatPendingAge(item.ticket_coverage.pending_age_seconds) }}
              </span>
              <span v-if="item.ticket_coverage?.human_takeover" class="cov-takeover">
                {{ t('runs.coverage.takeover') }}
              </span>
            </div>
          </button>
        </div>

        <EmptyState
          v-else-if="!loadingList"
          compact
          icon="inbox"
          :title="t('runs.empty.tickets')"
          :description="t('runs.empty.tickets_hint')"
        />

        <div v-else class="pane-loading">
          <AppIcon name="refresh" :size="16" class="spinning" />
          <span>{{ t('runs.loading.tickets') }}</span>
        </div>
      </aside>

      <!-- Full-Canvas 2-Column Intercom-Style Stage -->
      <div v-if="selectedDetail" class="conversation-grid">
        <!-- Left Main Canvas: Asymmetric Customer ↔ Agent Conversation & Reasoning -->
        <main class="transcript-pane">
          <div class="transcript-inner">
            <div v-if="actionMessage" :class="['alert-strip', `alert-strip--${actionTone}`, 'stage-toast']" role="status">
              <AppIcon :name="actionTone === 'danger' ? 'alert' : actionTone === 'success' ? 'check-circle' : 'activity'" :size="15" class="alert-strip__icon" />
              <span>{{ actionMessage }}</span>
            </div>

            <!-- Bubble 1: Customer Inquiry (Left-Aligned) -->
            <article class="chat-turn chat-turn--customer">
              <div class="chat-avatar chat-avatar--customer" aria-hidden="true">
                {{ (selectedDetail.requester_email || 'C').slice(0, 1).toUpperCase() }}
              </div>
              <div class="chat-bubble chat-bubble--customer">
                <header class="bubble-head">
                  <div class="bubble-who">
                    <strong>{{ t('runs.step.customer') }}</strong>
                    <span class="bubble-sub">{{ selectedDetail.requester_email || '未知客户' }}</span>
                  </div>
                  <div class="bubble-tools">
                    <time class="mono tabular">{{ selectedDetail.created_at }}</time>
                    <button
                      v-if="selectedDetail.customer_message"
                      type="button"
                      class="copy-btn"
                      @click="copyText(selectedDetail.customer_message, 'customer-msg')"
                    >
                      <AppIcon :name="copiedKey === 'customer-msg' ? 'check' : 'copy'" :size="12" />
                      <span>{{ copiedKey === 'customer-msg' ? t('common.copied') : t('common.copy') }}</span>
                    </button>
                  </div>
                </header>
                <div class="bubble-body">
                  {{ selectedDetail.customer_message || '未获取到客户原始消息' }}
                </div>
              </div>
            </article>

            <!-- System Notice / Mode B Interception -->
            <div v-if="selectedDetail.error" :class="['system-event-card', `event-${selectedDetail.status}`]">
              <div class="system-event-card__head">
                <div class="system-event-card__title">
                  <AppIcon :name="selectedDetail.status === 'cancelled' ? 'shield' : 'alert'" :size="15" />
                  <strong>{{ selectedDetail.status === 'cancelled' ? '模式 B：人工优先保护拦截' : '系统排障与执行状态提示' }}</strong>
                </div>
                <span :class="['status-pill', selectedDetail.status]">{{ selectedDetail.status }}</span>
              </div>
              <p class="system-event-card__body">{{ reasonLabel(selectedDetail.error, locale) }}</p>
            </div>

            <!-- Centered Interactive Agent Reasoning & Tools Accordion -->
            <section
              v-if="(selectedDetail.steps && selectedDetail.steps.length > 0) || !selectedDetail.error"
              class="process-capsule"
            >
              <div
                class="process-capsule__bar"
                role="button"
                tabindex="0"
                :aria-expanded="isProcessingLogExpanded"
                @click="isProcessingLogExpanded = !isProcessingLogExpanded"
                @keydown.enter.prevent="isProcessingLogExpanded = !isProcessingLogExpanded"
                @keydown.space.prevent="isProcessingLogExpanded = !isProcessingLogExpanded"
              >
                <div class="process-capsule__meta">
                  <span class="capsule-icon"><AppIcon name="zap" :size="13" /></span>
                  <strong>{{ t('runs.step.processing') }}</strong>
                  <span v-if="toolCallSteps.length > 0" class="capsule-pill capsule-pill--accent tabular">
                    {{ toolCallSteps.length }} {{ t('runs.step.tools_count') }}
                  </span>
                  <span v-else class="capsule-pill capsule-pill--success">
                    {{ t('runs.step.direct_resolve') }}
                  </span>
                  <span v-if="thinkingSteps.length > 0" class="capsule-pill">
                    {{ locale === 'zh-CN' ? '含思考链' : 'Reasoning' }}
                  </span>
                  <span v-if="selectedDetail.duration" class="capsule-pill mono tabular">
                    {{ selectedDetail.duration }}
                  </span>
                </div>
                <button
                  type="button"
                  class="btn-toggle-processing-log"
                  @click.stop="isProcessingLogExpanded = !isProcessingLogExpanded"
                >
                  {{ isProcessingLogExpanded ? t('runs.step.processing_collapse') : t('runs.step.processing_expand') }}
                </button>
              </div>

              <div v-show="isProcessingLogExpanded" class="processing-log-body">
                <!-- Thinking Chain -->
                <div
                  v-for="(step, idx) in thinkingSteps"
                  :key="'th-' + idx"
                  class="span-card span-card--thinking"
                >
                  <div class="span-card__head" @click="thinkingExpanded = !thinkingExpanded">
                    <div class="span-card__title">
                      <AppIcon name="cpu" :size="13" />
                      <strong>{{ t('runs.step.thinking') }}</strong>
                    </div>
                    <button type="button" class="link-toggle-btn" @click.stop="thinkingExpanded = !thinkingExpanded">
                      {{ thinkingExpanded ? (locale === 'zh-CN' ? '折叠' : 'Collapse') : (locale === 'zh-CN' ? '展开' : 'Expand') }}
                    </button>
                  </div>
                  <div v-if="thinkingExpanded" class="thinking-content">
                    <pre>{{ step.thinking }}</pre>
                  </div>
                </div>

                <!-- Tool Call Spans -->
                <div
                  v-for="(step, idx) in toolCallSteps"
                  :key="'tc-' + idx"
                  class="span-card"
                >
                  <div class="span-card__head" @click="toggleToolExpand(idx)">
                    <div class="tool-meta">
                      <span :class="['service-badge', serviceBadgeClass(step.service)]">{{ step.service || 'MCP' }}</span>
                      <strong class="tool-name mono">{{ step.toolName }}</strong>
                      <span :class="['span-status', step.status === 'failed' ? 'span-status--fail' : 'span-status--ok']">
                        {{ step.status === 'failed' ? 'Failed' : 'Succeeded' }}
                      </span>
                      <span v-if="step.call_id || step.toolCallId" class="call-id-tag mono">
                        #{{ step.call_id || step.toolCallId }}
                      </span>
                    </div>
                    <div class="header-right">
                      <span class="step-index tabular">{{ t('runs.step.tools') }} #{{ idx + 1 }}</span>
                      <button type="button" class="link-toggle-btn tool-toggle-btn" @click.stop="toggleToolExpand(idx)">
                        {{ isToolExpanded(idx) ? (locale === 'zh-CN' ? '折叠' : 'Collapse') : (locale === 'zh-CN' ? '展开' : 'Expand') }}
                      </button>
                    </div>
                  </div>

                  <div v-show="isToolExpanded(idx)" class="tool-io-grid">
                    <!-- Arguments -->
                    <div class="io-col">
                      <div class="io-header">
                        <span class="io-label">
                          <AppIcon name="sliders" :size="12" />
                          <span>{{ locale === 'zh-CN' ? '输入参数 (Arguments)' : 'Input Arguments' }}</span>
                        </span>
                        <button
                          v-if="step.arguments && (typeof step.arguments === 'string' || Object.keys(step.arguments).length > 0)"
                          type="button"
                          class="copy-btn"
                          @click="copyText(typeof step.arguments === 'string' ? step.arguments : (step.arguments?.query || JSON.stringify(step.arguments, null, 2)), 'arg-' + idx)"
                        >
                          <AppIcon :name="copiedKey === 'arg-' + idx ? 'check' : 'copy'" :size="11" />
                          <span>{{ copiedKey === 'arg-' + idx ? (locale === 'zh-CN' ? '已复制' : 'Copied') : (locale === 'zh-CN' ? '复制' : 'Copy') }}</span>
                        </button>
                      </div>
                      <pre v-if="typeof step.arguments?.query === 'string'" class="code-well code-well--sql">{{ step.arguments.query }}</pre>
                      <pre v-else-if="step.arguments && (typeof step.arguments === 'string' || Object.keys(step.arguments).length > 0)" class="code-well">{{ typeof step.arguments === 'string' ? step.arguments : JSON.stringify(step.arguments, null, 2) }}</pre>
                      <div v-else class="empty-io-hint">
                        {{ locale === 'zh-CN' ? '无输入参数（无参调用）' : 'No input arguments' }}
                      </div>
                    </div>

                    <!-- Execution Output -->
                    <div class="io-col">
                      <div class="io-header">
                        <span class="io-label">
                          <AppIcon name="database" :size="12" />
                          <span>{{ locale === 'zh-CN' ? '执行结果 (Output)' : 'Execution Output' }}</span>
                          <span v-if="isTabular(step.result)" class="io-count tabular">
                            {{ step.result.length }} {{ locale === 'zh-CN' ? '条记录' : 'rows' }}
                          </span>
                        </span>
                        <button
                          v-if="step.result"
                          type="button"
                          class="copy-btn"
                          @click="copyText(typeof step.result === 'string' ? step.result : JSON.stringify(step.result, null, 2), 'res-' + idx)"
                        >
                          <AppIcon :name="copiedKey === 'res-' + idx ? 'check' : 'copy'" :size="11" />
                          <span>{{ copiedKey === 'res-' + idx ? (locale === 'zh-CN' ? '已复制' : 'Copied') : (locale === 'zh-CN' ? '复制' : 'Copy') }}</span>
                        </button>
                      </div>

                      <div v-if="isTabular(step.result)" class="result-table-wrap">
                        <table class="result-table">
                          <thead>
                            <tr>
                              <th v-for="h in getTableHeaders(step.result)" :key="h">{{ h }}</th>
                            </tr>
                          </thead>
                          <tbody>
                            <tr v-for="(row, rIdx) in (isTableExpanded(idx) ? step.result : step.result.slice(0, 10))" :key="rIdx">
                              <td v-for="h in getTableHeaders(step.result)" :key="h">{{ row[h] }}</td>
                            </tr>
                          </tbody>
                        </table>
                        <div v-if="step.result.length > 10" class="table-more">
                          <button type="button" class="link-toggle-btn" @click="toggleTableExpand(idx)">
                            {{ isTableExpanded(idx) ? (locale === 'zh-CN' ? '收起多余记录' : 'Show less') : (locale === 'zh-CN' ? `展开全部 ${step.result.length} 条记录` : `Show all ${step.result.length} rows`) }}
                          </button>
                        </div>
                      </div>

                      <pre v-else-if="step.result" class="code-well">{{ typeof step.result === 'string' ? step.result : JSON.stringify(step.result, null, 2) }}</pre>

                      <div v-else class="empty-io-hint">
                        {{ locale === 'zh-CN' ? '执行完成，无返回数据' : 'Execution succeeded with empty output' }}
                      </div>
                    </div>

                    <!-- Evidence Tags -->
                    <div v-if="step.evidence_ids && step.evidence_ids.length > 0" class="evidence-row">
                      <span class="evidence-label">{{ locale === 'zh-CN' ? '关联证据' : 'Evidence' }}</span>
                      <span v-for="ev in step.evidence_ids" :key="ev" class="evidence-chip mono">{{ ev }}</span>
                    </div>
                  </div>
                </div>

                <!-- Direct Reasoning Fallback (0 tools called) -->
                <div v-if="toolCallSteps.length === 0" class="span-card span-card--direct">
                  <div class="span-card__head">
                    <div class="tool-meta">
                      <span :class="['service-badge', selectedDetail.status === 'failed' ? 'svc--signoz' : 'svc--zd']">
                        {{ selectedDetail.status === 'failed' ? (locale === 'zh-CN' ? '未记录工具流水' : 'No Trace Recorded') : (locale === 'zh-CN' ? '端到端直接推理' : 'Direct Reasoning') }}
                      </span>
                      <strong class="direct-title">
                        {{ selectedDetail.status === 'failed'
                          ? (locale === 'zh-CN' ? '任务异常终止（未持久化调用明细）' : 'Run Interrupted before Trace Persisted')
                          : (selectedDetail.status === 'cancelled'
                            ? (locale === 'zh-CN' ? '任务已打断（未持久化完整流水）' : 'Run Cancelled before Finalization')
                            : (locale === 'zh-CN' ? '基于知识库与规则解答' : 'Knowledge-Grounded Resolution'))
                        }}
                      </strong>
                    </div>
                    <span class="capsule-pill">
                      {{ selectedDetail.status === 'failed'
                        ? (locale === 'zh-CN' ? '异常退出' : 'Interrupted')
                        : (locale === 'zh-CN' ? '未触发外部 MCP 工具' : 'No External MCP')
                      }}
                    </span>
                  </div>
                  <p class="direct-desc">
                    {{ selectedDetail.status === 'failed'
                      ? (locale === 'zh-CN'
                        ? '该工单任务在终态持久化前发生异常中断或打断，历史推理中途执行的工具调用未完整落盘至流水记录表。'
                        : 'The job failed or was interrupted before trace telemetry could be fully committed.')
                      : (selectedDetail.status === 'cancelled'
                        ? (locale === 'zh-CN'
                          ? '该工单在推理途中收到新事件或被人工优先保护接管打断，未持久化完整工具调用记录。'
                          : 'The job was cancelled or intercepted before completing tool telemetry.')
                        : (locale === 'zh-CN'
                          ? '本工单诉求明确，AI 经推理后已直接在内置客服知识库与业务规则中命中解决方案，未触发额外的外部工具调用。'
                          : 'The inquiry was resolved directly via internal guidelines without requiring external tool invocations.'))
                    }}
                  </p>
                </div>
              </div>
            </section>

            <!-- Bubble 2: Agent Final Reply / Internal Draft (Right-Aligned) -->
            <article v-if="selectedDetail.final_reply" class="chat-turn chat-turn--agent">
              <div
                :class="[
                  'chat-bubble',
                  selectedDetail.reply_kind === 'internal_draft' ? 'chat-bubble--draft' : 'chat-bubble--agent',
                ]"
              >
                <header class="bubble-head">
                  <div class="bubble-who">
                    <strong>{{ t(selectedDetail.reply_kind === 'internal_draft' ? 'runs.step.internal_draft' : 'runs.step.reply') }}</strong>
                    <span v-if="selectedDetail.reply_kind === 'internal_draft'" class="draft-tag">
                      {{ t('runs.step.internal_draft_tag') }}
                    </span>
                  </div>
                  <button type="button" class="copy-btn" @click="copyText(selectedDetail.final_reply, 'final-reply')">
                    <AppIcon :name="copiedKey === 'final-reply' ? 'check' : 'copy'" :size="12" />
                    <span>{{ copiedKey === 'final-reply' ? t('common.copied') : t('common.copy') }}</span>
                  </button>
                </header>

                <pre class="reply-pre">{{ selectedDetail.final_reply }}</pre>

                <!-- Attached Delivery Receipt Strip -->
                <footer v-if="selectedDetail.delivery" class="delivery-footer">
                  <div class="delivery-footer__head">
                    <span class="delivery-footer__title">
                      <AppIcon name="send" :size="12" />
                      <span>{{ t('runs.step.delivery') }}</span>
                    </span>
                    <span
                      :class="[
                        'delivery-state',
                        selectedDetail.delivery.status === 'sent' ? 'delivery-state--sent' : '',
                        selectedDetail.delivery.status === 'uncertain' ? 'delivery-state--uncertain' : '',
                      ]"
                    >
                      {{ selectedDetail.delivery.status }}
                    </span>
                  </div>

                  <div class="delivery-kv-row">
                    <span>{{ selectedDetail.delivery.channel }}</span>
                    <span class="mono tabular">{{ selectedDetail.delivery.total_duration_ms ?? '—' }}ms</span>
                    <span v-if="selectedDetail.delivery.timings?.channel_ms" class="mono tabular">
                      渠道切换 {{ selectedDetail.delivery.timings.channel_ms }}ms
                    </span>
                    <code v-if="selectedDetail.delivery.delivery_id" class="mono">
                      {{ t('runs.delivery.id') }} {{ selectedDetail.delivery.delivery_id }}
                    </code>
                  </div>

                  <button
                    v-if="selectedDetail.delivery.status === 'uncertain' && selectedDetail.delivery.delivery_id && api.resolveDeliveryByStaff"
                    type="button"
                    class="btn btn--secondary btn--sm delivery-staff-btn"
                    @click="openStaffResolutionDialog"
                  >
                    <AppIcon name="user-check" :size="13" />
                    <span>{{ t('runs.delivery.staff_action') }}</span>
                  </button>
                </footer>
              </div>

              <div class="chat-avatar chat-avatar--agent" aria-hidden="true">
                <AppIcon name="cpu" :size="14" />
              </div>
            </article>

            <!-- Standalone Delivery Card if no final_reply text was rendered -->
            <div v-else-if="selectedDetail.delivery" class="standalone-delivery">
              <div class="delivery-footer__head">
                <span class="delivery-footer__title">
                  <AppIcon name="send" :size="12" />
                  <span>{{ t('runs.step.delivery') }}</span>
                </span>
                <span class="delivery-state">{{ selectedDetail.delivery.status }}</span>
              </div>
              <div class="delivery-kv-row">
                <span>{{ selectedDetail.delivery.channel }}</span>
                <span class="mono tabular">{{ selectedDetail.delivery.total_duration_ms ?? '—' }}ms</span>
                <code v-if="selectedDetail.delivery.delivery_id" class="mono">{{ selectedDetail.delivery.delivery_id }}</code>
              </div>
            </div>
          </div>
        </main>

        <!-- Right Sticky Audit & Operator Dossier -->
        <aside class="dossier-rail">
          <div class="dossier-section">
            <div class="dossier-head">
              <h3>工单 #{{ selectedDetail.ticket_id }} {{ t('runs.hero.audit') }}</h3>
              <a
                :href="'https://langgenius.zendesk.com/agent/tickets/' + selectedDetail.ticket_id"
                target="_blank"
                rel="noopener noreferrer"
                class="zd-ext-link"
              >
                <span>{{ t('runs.btn.zd_origin') }}</span>
                <AppIcon name="external" :size="12" />
              </a>
            </div>

            <div class="dossier-actions">
              <button type="button" class="btn btn--primary btn--sm" :title="t('runs.btn.retry')" @click="retryCurrentJob">
                <AppIcon name="refresh" :size="13" />
                <span>{{ t('runs.btn.retry') }}</span>
              </button>
              <button type="button" class="btn btn--secondary btn--sm" :title="t('runs.btn.skip')" @click="requestSkipJob()">
                <AppIcon name="stop-circle" :size="13" />
                <span>{{ t('runs.btn.skip') }}</span>
              </button>
              <button type="button" class="btn btn--danger btn--sm dossier-actions__wide" :title="t('runs.btn.escalate')" @click="requestEscalateJob()">
                <AppIcon name="shield-alert" :size="13" />
                <span>{{ t('runs.btn.escalate') }}</span>
              </button>
            </div>
          </div>

          <!-- Ticket Coverage Dossier Block -->
          <section
            :class="[
              'dossier-section',
              'ticket-coverage',
              selectedCoverage?.status === 'pending' ? 'ticket-coverage--pending' : '',
              selectedCoverage?.status === 'answered' ? 'ticket-coverage--answered' : '',
            ]"
            aria-labelledby="ticket-coverage-title"
          >
            <div class="ticket-coverage-heading">
              <h3 id="ticket-coverage-title">{{ t('runs.coverage.title') }}</h3>
              <strong :class="{ 'coverage-pending': selectedCoverage?.status === 'pending', 'coverage-answered': selectedCoverage?.status === 'answered' }">
                {{ t('runs.coverage.' + (selectedCoverage?.status ?? 'unknown')) }}
              </strong>
            </div>

            <dl class="dossier-dl">
              <div class="dossier-dl__row">
                <dt>{{ t('runs.coverage.latest') }}</dt>
                <dd class="mono tabular">{{ selectedCoverage?.latest_customer_seq == null ? t('runs.coverage.unknown') : `#${selectedCoverage.latest_customer_seq}` }}</dd>
              </div>
              <div v-if="selectedCoverage?.status === 'pending'" class="dossier-dl__row">
                <dt>{{ t('runs.coverage.pending_age') }}</dt>
                <dd class="tabular">{{ formatPendingAge(selectedCoverage.pending_age_seconds) }}</dd>
              </div>
              <div v-if="selectedCoverage?.answered_customer_seq != null" class="dossier-dl__row">
                <dt>{{ t('runs.coverage.answered_message') }}</dt>
                <dd class="mono tabular">#{{ selectedCoverage.answered_customer_seq }}</dd>
              </div>
              <div class="dossier-dl__row">
                <dt>{{ t('runs.coverage.answered_job') }}</dt>
                <dd class="mono">{{ selectedCoverage?.answered_by_job_id ?? t('runs.coverage.unknown') }}</dd>
              </div>
              <div class="dossier-dl__row">
                <dt>{{ t('runs.coverage.takeover') }}</dt>
                <dd>{{ t(selectedCoverage?.human_takeover == null ? 'runs.coverage.unknown' : selectedCoverage.human_takeover ? 'runs.coverage.takeover_active' : 'runs.coverage.takeover_inactive') }}</dd>
              </div>
            </dl>
          </section>

          <!-- Run Metadata Block -->
          <div class="dossier-section">
            <h3 class="dossier-subhead">{{ locale === 'zh-CN' ? '执行摘要' : 'Run Summary' }}</h3>
            <dl class="dossier-dl">
              <div class="dossier-dl__row">
                <dt>{{ t('runs.hero.customer') }}</dt>
                <dd>{{ selectedDetail.requester_email || '未知客户' }}</dd>
              </div>
              <div class="dossier-dl__row">
                <dt>{{ t('runs.hero.model') }}</dt>
                <dd class="mono">{{ selectedDetail.model || '—' }}</dd>
              </div>
              <div class="dossier-dl__row">
                <dt>{{ t('runs.hero.duration') }}</dt>
                <dd class="mono tabular">{{ selectedDetail.duration }}</dd>
              </div>
              <div class="dossier-dl__row">
                <dt>Job ID</dt>
                <dd class="mono">{{ selectedDetail.job_id }}</dd>
              </div>
            </dl>
          </div>
        </aside>
      </div>

      <div v-else-if="!loadingDetail" class="empty-stage">
        <EmptyState
          icon="runs"
          :title="t('runs.empty.player.title')"
          :description="t('runs.empty.player.desc')"
        >
          <template #action>
            <button type="button" class="btn btn--secondary btn--sm" @click="queueDrawerOpen = true">
              <AppIcon name="inbox" :size="13" />
              <span>打开工单推演流水</span>
            </button>
          </template>
        </EmptyState>
      </div>

      <div v-else class="pane-loading">
        <AppIcon name="refresh" :size="18" class="spinning" />
        <span>{{ t('runs.loading.detail') }}</span>
      </div>
    </div>

    <!-- Tab 2: Container Live Logs Console -->
    <div v-show="activeTab === 'console'" class="console-workspace">
      <div class="console-toolbar">
        <div class="toolbar-group">
          <div class="level-tabs" role="group" aria-label="日志级别">
            <button type="button" :class="['level-tab', { active: logLevel === 'all' }]" @click="logLevel = 'all'">
              {{ t('runs.console.level.all') }}
            </button>
            <button type="button" :class="['level-tab level-tab--warn', { active: logLevel === 'warn' }]" @click="logLevel = 'warn'">
              {{ t('runs.console.level.warn') }}
            </button>
            <button type="button" :class="['level-tab level-tab--error', { active: logLevel === 'error' }]" @click="logLevel = 'error'">
              {{ t('runs.console.level.error') }}
            </button>
          </div>
          <div class="console-search">
            <AppIcon name="search" :size="13" class="console-search__icon" />
            <input v-model="logFilter" type="text" :placeholder="t('runs.console.search')" />
          </div>
        </div>

        <div class="toolbar-group">
          <label class="console-check">
            <input v-model="autoRefreshLogs" type="checkbox" />
            <span>{{ t('runs.console.auto_refresh') }}</span>
          </label>
          <button type="button" class="console-btn" :disabled="loadingLogs" @click="loadLiveLogs">
            <AppIcon name="refresh" :size="13" :class="{ spinning: loadingLogs }" />
            <span>{{ loadingLogs ? t('runs.console.reading') : t('runs.console.refresh_btn') }}</span>
          </button>
          <span class="log-count mono tabular">{{ filteredLogs.length }} / {{ liveLogs.length }}</span>
        </div>
      </div>

      <div class="terminal-view">
        <div v-if="filteredLogs.length === 0" class="terminal-empty">
          <AppIcon name="terminal" :size="20" />
          <span>{{ t('runs.console.empty') }}</span>
        </div>
        <div v-for="(line, idx) in filteredLogs" :key="idx" :class="['log-row', getLineClass(line)]">
          <span class="row-num mono tabular">{{ idx + 1 }}</span>
          <span class="row-text mono">{{ line }}</span>
        </div>
      </div>
    </div>

    <ConfirmDialog
      :open="dialogAction !== null"
      :title="dialogConfig.title"
      :description="dialogConfig.description"
      :confirm-label="dialogConfig.confirmLabel"
      :cancel-label="t('common.cancel')"
      :tone="dialogConfig.tone"
      :input-label="dialogConfig.inputLabel"
      :input-placeholder="dialogConfig.inputPlaceholder"
      @confirm="handleDialogConfirm"
      @cancel="dialogAction = null"
    />
  </div>
</template>

<style scoped>
.runs-stage-root {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--bg-surface);
}

/* Integrated Stage Command Bar */
.stage-bar {
  height: 52px;
  flex: 0 0 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 18px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  z-index: 20;
}

.stage-bar__left,
.stage-bar__right {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.queue-trigger {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--ink-primary);
  font-size: 13px;
  font-weight: 600;
  box-shadow: var(--shadow-xs);
  transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}

.queue-trigger:hover {
  border-color: var(--border-strong);
  background: var(--bg-canvas);
}

.queue-trigger.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.queue-trigger__count {
  padding: 1px 7px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: 600;
}

.queue-trigger.active .queue-trigger__count {
  background: var(--accent);
  color: #ffffff;
}

.queue-trigger__caret {
  color: var(--ink-muted);
  transition: transform 0.16s ease;
}

.queue-trigger__caret.open {
  transform: rotate(180deg);
}

.ticket-nav-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 6px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
}

.stepper-btn {
  width: 24px;
  height: 24px;
  display: inline-grid;
  place-items: center;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--ink-secondary);
}

.stepper-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--ink-primary);
}

.ticket-nav-id {
  font-size: 13px;
  font-weight: 700;
  color: var(--ink-primary);
  padding: 0 2px;
}

.mode-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-success);
}

/* Stage Body */
.stage-body {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

/* Floating Queue Drawer */
.queue-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(17, 19, 24, 0.18);
  backdrop-filter: blur(1px);
  z-index: 24;
}

.floating-queue {
  position: absolute;
  top: 12px;
  left: 14px;
  bottom: 14px;
  width: min(368px, calc(100% - 28px));
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  box-shadow: var(--shadow-float);
  z-index: 30;
  overflow: hidden;
  transform: translateX(calc(-100% - 24px));
  opacity: 0;
  pointer-events: none;
  transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease;
}

.floating-queue.open {
  transform: translateX(0);
  opacity: 1;
  pointer-events: auto;
}

.trace-sidebar__header {
  padding: 14px 14px 12px;
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--bg-canvas);
}

.queue-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.queue-head-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.queue-head-title h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
  color: var(--ink-primary);
}

.queue-total-tag {
  padding: 1px 7px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: 600;
}

.queue-head-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.search-field {
  position: relative;
  display: flex;
  align-items: center;
}

.search-field__icon {
  position: absolute;
  left: 10px;
  color: var(--ink-muted);
  pointer-events: none;
}

.search-field__input {
  width: 100%;
  height: 34px;
  padding: 0 28px 0 32px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--ink-primary);
  font-size: 12.5px;
  outline: none;
}

.search-field__input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.search-field__clear {
  position: absolute;
  right: 6px;
  width: 20px;
  height: 20px;
  display: grid;
  place-items: center;
  border: none;
  background: transparent;
  color: var(--ink-muted);
  border-radius: var(--radius-xs);
}

.filter-strip {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 4px;
  padding: 3px;
  background: var(--bg-subtle);
  border-radius: var(--radius-sm);
}

.filter-chip {
  height: 26px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: 500;
}

.filter-chip.active {
  background: var(--bg-surface);
  color: var(--ink-primary);
  font-weight: 600;
  box-shadow: var(--shadow-xs);
}

.queue-error {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 10px 12px 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--status-danger-soft);
  color: var(--status-danger);
  font-size: 12px;
}

.ticket-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ticket-item {
  width: 100%;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 13px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  transition: border-color 0.14s ease, background-color 0.14s ease, box-shadow 0.14s ease;
}

.ticket-item:hover {
  border-color: var(--border-strong);
  background: var(--bg-canvas);
}

.ticket-item.active {
  border-color: var(--accent);
  background: var(--accent-softer);
  box-shadow: 0 0 0 1px var(--accent-border);
}

.ticket-item__top {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ticket-id {
  font-size: 13px;
  font-weight: 700;
  color: var(--accent);
}

.run-state-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--ink-secondary);
}

.run-state-tag__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ink-muted);
}

.run-state-tag.state-completed .run-state-tag__dot { background: var(--status-success); }
.run-state-tag.state-running .run-state-tag__dot { background: var(--status-info); }
.run-state-tag.state-failed .run-state-tag__dot { background: var(--status-danger); }
.run-state-tag.state-queued .run-state-tag__dot,
.run-state-tag.state-awaiting_customer .run-state-tag__dot { background: var(--status-warning); }

.ticket-duration {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.ticket-preview {
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--ink-primary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.ticket-subline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.ticket-email {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ticket-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.mini-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: 500;
}

.mini-chip--accent {
  background: var(--accent-soft);
  color: var(--accent);
}

.ticket-coverage-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--border-subtle);
  font-size: 11.5px;
  color: var(--ink-muted);
}

.coverage-pending { color: var(--status-warning); }
.coverage-answered { color: var(--status-success); }

.cov-takeover {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--status-warning-soft);
  color: var(--status-warning);
  font-size: 11px;
  font-weight: 600;
}

/* Full-Canvas 2-Column Conversation Stage */
.conversation-grid {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 310px;
  height: 100%;
  overflow: hidden;
}

.transcript-pane {
  overflow-y: auto;
  background: var(--bg-canvas);
  padding: 26px 32px 56px;
}

.transcript-inner {
  max-width: 820px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.stage-toast {
  margin-bottom: -4px;
}

/* Chat Turn Bubbles (Intercom Style) */
.chat-turn {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.chat-turn--customer {
  justify-content: flex-start;
}

.chat-turn--agent {
  justify-content: flex-end;
}

.chat-avatar {
  width: 32px;
  height: 32px;
  flex: 0 0 32px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  font-size: 12.5px;
  font-weight: 700;
  margin-top: 2px;
}

.chat-avatar--customer {
  background: var(--bg-subtle);
  color: var(--ink-primary);
  border: 1px solid var(--border-default);
}

.chat-avatar--agent {
  background: var(--accent-solid);
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(67, 83, 255, 0.25);
}

.chat-bubble {
  flex: 1;
  min-width: 0;
  border: 1px solid var(--border-subtle);
  padding: 15px 18px;
  box-shadow: var(--shadow-xs);
}

.chat-bubble--customer {
  max-width: 88%;
  background: var(--bg-surface);
  border-radius: 4px 16px 16px 16px;
}

.chat-bubble--agent {
  max-width: 92%;
  background: var(--bg-surface);
  border-color: var(--accent-border);
  border-radius: 16px 4px 16px 16px;
  box-shadow: 0 2px 12px -4px rgba(67, 83, 255, 0.12);
}

.chat-bubble--draft {
  max-width: 92%;
  background: var(--bg-surface);
  border-color: var(--status-warning-border);
  border-radius: 16px 4px 16px 16px;
}

.bubble-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}

.bubble-who {
  display: flex;
  align-items: center;
  gap: 8px;
}

.bubble-who strong {
  font-size: 13px;
  font-weight: 650;
  color: var(--ink-primary);
}

.bubble-sub {
  font-size: 12px;
  color: var(--ink-muted);
}

.bubble-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.bubble-body {
  font-size: 14px;
  line-height: 1.65;
  color: var(--ink-primary);
  white-space: pre-wrap;
}

.draft-tag {
  padding: 2px 8px;
  border-radius: var(--radius-full);
  background: var(--status-warning-soft);
  color: var(--status-warning);
  font-size: 11.5px;
  font-weight: 600;
}

.reply-pre {
  margin: 0;
  white-space: pre-wrap;
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.68;
  color: var(--ink-primary);
}

/* Attached Delivery Receipt Footer */
.delivery-footer {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px dashed var(--border-default);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.standalone-delivery {
  padding: 14px 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.delivery-footer__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.delivery-footer__title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.delivery-state {
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
}

.delivery-state--sent {
  background: var(--status-success-soft);
  color: var(--status-success);
}

.delivery-state--uncertain {
  background: var(--status-warning-soft);
  color: var(--status-warning);
}

.delivery-kv-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  font-size: 12px;
  color: var(--ink-muted);
}

.delivery-staff-btn {
  align-self: flex-start;
  margin-top: 2px;
}

/* System Event Notice */
.system-event-card {
  padding: 14px 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.system-event-card.event-cancelled {
  border-color: var(--status-info-border);
  background: var(--status-info-soft);
}

.system-event-card.event-failed {
  border-color: var(--status-danger-border);
  background: var(--status-danger-soft);
}

.system-event-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 6px;
}

.system-event-card__title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  color: var(--ink-primary);
}

.system-event-card__body {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--ink-primary);
}

/* Centered Expandable Agent Processing Capsule */
.process-capsule {
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  overflow: hidden;
  box-shadow: var(--shadow-xs);
}

.process-capsule__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 16px;
  cursor: pointer;
  user-select: none;
  flex-wrap: wrap;
  transition: background-color 0.14s ease;
}

.process-capsule__bar:hover {
  background: var(--bg-canvas);
}

.process-capsule__meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
}

.capsule-icon {
  width: 24px;
  height: 24px;
  border-radius: var(--radius-xs);
  background: var(--accent-soft);
  color: var(--accent);
  display: grid;
  place-items: center;
}

.capsule-pill {
  padding: 2px 8px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 11.5px;
  font-weight: 500;
}

.capsule-pill--accent {
  background: var(--accent-soft);
  color: var(--accent);
}

.capsule-pill--success {
  background: var(--status-success-soft);
  color: var(--status-success);
}

.btn-toggle-processing-log {
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--ink-primary);
  font-size: 12px;
  font-weight: 500;
  padding: 5px 11px;
  border-radius: var(--radius-sm);
  white-space: nowrap;
}

.btn-toggle-processing-log:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.processing-log-body {
  padding: 14px 16px 16px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.span-card {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  padding: 12px 14px;
}

.span-card--thinking {
  border-left: 3px solid var(--accent);
}

.span-card--direct {
  border-style: dashed;
}

.span-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  cursor: pointer;
  user-select: none;
}

.span-card__title {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--accent);
  font-size: 12.5px;
}

.thinking-content {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border-subtle);
}

.thinking-content pre {
  margin: 0;
  white-space: pre-wrap;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.65;
  color: var(--ink-secondary);
}

.tool-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 10px;
}

.service-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
}

.svc--db { background: var(--status-info-soft); color: var(--status-info); }
.svc--signoz { background: var(--status-warning-soft); color: var(--status-warning); }
.svc--docs, .svc--zd, .svc--feishu { background: var(--status-success-soft); color: var(--status-success); }
.svc--relay { background: var(--accent-soft); color: var(--accent); }

.tool-name,
.direct-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
}

.direct-desc {
  margin: 8px 0 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--ink-secondary);
}

.span-status {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: var(--radius-full);
}

.span-status--ok { background: var(--status-success-soft); color: var(--status-success); }
.span-status--fail { background: var(--status-danger-soft); color: var(--status-danger); }

.call-id-tag,
.step-index {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.link-toggle-btn {
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  font-weight: 500;
  padding: 2px 6px;
  border-radius: var(--radius-xs);
}

.link-toggle-btn:hover {
  background: var(--accent-soft);
}

.tool-io-grid {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.io-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.io-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.io-count {
  padding: 1px 6px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  color: var(--ink-muted);
  font-size: 11px;
}

.copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-surface);
  color: var(--ink-secondary);
  font-size: 11.5px;
  font-weight: 500;
}

.copy-btn:hover {
  border-color: var(--border-strong);
  color: var(--ink-primary);
}

.code-well {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
  color: var(--ink-primary);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
  overflow-x: auto;
  max-height: 320px;
}

.code-well--sql {
  border-left: 3px solid var(--accent);
}

.empty-io-hint {
  padding: 8px 12px;
  border: 1px dashed var(--border-default);
  border-radius: var(--radius-sm);
  font-size: 12px;
  color: var(--ink-muted);
}

.result-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  max-height: 320px;
}

.result-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  text-align: left;
}

.result-table th {
  position: sticky;
  top: 0;
  padding: 7px 10px;
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-weight: 600;
  border-bottom: 1px solid var(--border-subtle);
  white-space: nowrap;
}

.result-table td {
  padding: 7px 10px;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--ink-primary);
  font-family: var(--font-mono);
  white-space: nowrap;
}

.table-more {
  padding: 7px 10px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
  text-align: center;
}

.evidence-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.evidence-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-muted);
}

.evidence-chip {
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  font-size: 11px;
  color: var(--ink-secondary);
}

/* Right Sticky Dossier Rail */
.dossier-rail {
  border-left: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.dossier-section {
  padding: 18px 18px;
  border-bottom: 1px solid var(--border-subtle);
}

.dossier-section:last-child {
  border-bottom: none;
}

.dossier-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}

.dossier-head h3,
.dossier-subhead {
  margin: 0;
  font-size: 13.5px;
  font-weight: 650;
  color: var(--ink-primary);
}

.dossier-subhead {
  margin-bottom: 12px;
}

.zd-ext-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
  color: var(--accent);
  white-space: nowrap;
}

.zd-ext-link:hover {
  text-decoration: underline;
}

.dossier-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.dossier-actions__wide {
  grid-column: 1 / -1;
}

.ticket-coverage--pending {
  background: var(--status-warning-soft);
}

.ticket-coverage--answered {
  background: var(--status-success-soft);
}

.ticket-coverage-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}

.ticket-coverage-heading h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 650;
  color: var(--ink-primary);
}

.ticket-coverage-heading strong {
  font-size: 12px;
  font-weight: 650;
}

.dossier-dl {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dossier-dl__row {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.dossier-dl__row dt {
  font-size: 11.5px;
  color: var(--ink-muted);
}

.dossier-dl__row dd {
  margin: 0;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-primary);
  overflow-wrap: anywhere;
}

/* Status Pills */
.status-pill {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--radius-full);
  font-size: 11.5px;
  font-weight: 600;
  background: var(--bg-subtle);
  color: var(--ink-secondary);
}

.status-pill.completed { background: var(--status-success-soft); color: var(--status-success); }
.status-pill.running { background: var(--status-info-soft); color: var(--status-info); }
.status-pill.failed { background: var(--status-danger-soft); color: var(--status-danger); }
.status-pill.queued,
.status-pill.awaiting_customer { background: var(--status-warning-soft); color: var(--status-warning); }

.empty-stage,
.pane-loading {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--ink-muted);
  font-size: 13px;
  background: var(--bg-canvas);
}

/* Container Live Console */
.console-workspace {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  background: var(--term-bg);
  color: var(--term-ink);
}

.console-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding: 10px 18px;
  background: var(--term-bar);
  border-bottom: 1px solid var(--term-border);
  flex-shrink: 0;
}

.toolbar-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.level-tabs {
  display: inline-flex;
  padding: 2px;
  border-radius: var(--radius-sm);
  background: var(--term-surface);
  gap: 2px;
}

.level-tab {
  height: 26px;
  padding: 0 10px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--term-muted);
  font-size: 12px;
  font-weight: 500;
}

.level-tab.active { background: rgba(255, 255, 255, 0.1); color: #ffffff; }
.level-tab--warn.active { background: rgba(251, 191, 36, 0.2); color: #fbbf24; }
.level-tab--error.active { background: rgba(248, 113, 113, 0.2); color: #f87171; }

.console-search {
  position: relative;
  display: flex;
  align-items: center;
}

.console-search__icon {
  position: absolute;
  left: 9px;
  color: var(--term-muted);
}

.console-search input {
  width: 260px;
  height: 30px;
  padding: 0 10px 0 28px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--term-border);
  background: var(--term-surface);
  color: var(--term-ink);
  font-size: 12px;
  outline: none;
}

.console-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--term-muted);
  cursor: pointer;
}

.console-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--term-border);
  background: var(--term-surface);
  color: var(--term-ink);
  font-size: 12px;
}

.log-count {
  font-size: 11.5px;
  color: var(--term-muted);
}

.terminal-view {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 16px;
  font-size: 12px;
  line-height: 1.65;
}

.terminal-empty {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--term-muted);
}

.log-row {
  display: flex;
  gap: 14px;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  white-space: pre-wrap;
  word-break: break-all;
}

.log-row:hover { background: rgba(255, 255, 255, 0.04); }
.row-num { min-width: 36px; text-align: right; color: #5c637a; user-select: none; flex-shrink: 0; }
.row-text { flex: 1; }
.log-row.line-error { background: rgba(248, 113, 113, 0.12); color: #fca5a5; }
.log-row.line-warn { background: rgba(251, 191, 36, 0.11); color: #fcd34d; }
.log-row.line-http { color: #93c5fd; }
.log-row.line-worker { color: #6ee7b7; }

@media (max-width: 1024px) {
  .conversation-grid {
    grid-template-columns: 1fr;
    overflow-y: auto;
  }

  .transcript-pane {
    overflow: visible;
    padding: 20px 18px 24px;
  }

  .dossier-rail {
    border-left: none;
    border-top: 1px solid var(--border-subtle);
    overflow: visible;
  }
}
</style>
