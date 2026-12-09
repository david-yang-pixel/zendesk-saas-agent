<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import AppIcon from '../../components/AppIcon.vue'
import EmptyState from '../../components/EmptyState.vue'
import Notice from '../../components/Notice.vue'
import StatusMark from './StatusMark.vue'
import type { TraceListItem, TraceStatusFilter } from '../../api/contracts'
import { useI18n } from '../../composables/useI18n'
import { formatListTime, formatWait } from '../../lib/format'
import { fill } from '../../lib/interpolate'
import { isInProgress, jobStatusView } from '../../lib/status'

const props = defineProps<{
  items: TraceListItem[]
  selectedJobId: string | null
  loading: boolean
  error: string
  query: string
  status: TraceStatusFilter
  days: number | null
}>()
const emit = defineEmits<{
  'update:query': [value: string]
  'update:status': [value: TraceStatusFilter]
  'update:days': [value: number | null]
  select: [item: TraceListItem]
  refresh: []
  retry: []
}>()

const { t, locale } = useI18n()

const STATUS_OPTIONS: Array<{ value: TraceStatusFilter; label: string }> = [
  { value: 'all', label: 'tickets.list.status_all' },
  { value: 'queued', label: 'common.status.queued' },
  { value: 'running', label: 'common.status.in_progress' },
  { value: 'completed', label: 'common.status.completed' },
  { value: 'failed', label: 'common.status.failed' },
  { value: 'cancelled', label: 'common.status.cancelled' },
]
const DAYS_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '1', label: 'tickets.list.days_1' },
  { value: '7', label: 'tickets.list.days_7' },
  { value: '30', label: 'tickets.list.days_30' },
  { value: 'all', label: 'tickets.list.days_all' },
]

function onDays(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  emit('update:days', value === 'all' ? null : Number(value))
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? ''
}

/** Second line (spec 6.1.1): the customer's message, else the reply preview, else a grey note. */
function content(item: TraceListItem): { text: string; muted: boolean } {
  const text = firstLine(item.customer_message) || firstLine(item.reply_preview)
  if (text) return { text, muted: false }
  return { text: t(isInProgress(item.status) ? 'tickets.list.content_pending' : 'tickets.list.no_message'), muted: true }
}

/** Third line (spec 6.1.1), only when there is something to say. The wait wins over the end reason. */
function note(item: TraceListItem): { text: string; warn: boolean } | null {
  const coverage = item.ticket_coverage
  if (coverage?.status === 'pending') {
    if (coverage.human_takeover) return { text: t('tickets.list.human_took_over'), warn: false }
    const seconds = coverage.pending_age_seconds
    if (seconds === null || seconds === undefined) return { text: t('tickets.list.waiting_unknown'), warn: true }
    return { text: fill(t('tickets.list.waiting'), { wait: formatWait(seconds, locale.value) }), warn: true }
  }
  if (item.end_reason === 'human_request') return { text: t('tickets.list.human_request'), warn: false }
  return null
}

const rowsEl = ref<HTMLElement | null>(null)

// Keyboard moves the selection (J / K), so keep the chosen row in view.
watch(
  () => props.selectedJobId,
  async (jobId) => {
    if (!jobId) return
    await nextTick()
    const rows = Array.from(rowsEl.value?.querySelectorAll<HTMLElement>('[data-job-id]') ?? [])
    rows.find((row) => row.dataset.jobId === jobId)?.scrollIntoView?.({ block: 'nearest' })
  },
)
</script>

<template>
  <section class="list" :aria-label="t('tickets.list.label')">
    <div class="list-top">
      <div class="row">
        <label class="input">
          <AppIcon name="search" :size="14" />
          <input
            type="search"
            :value="query"
            :placeholder="t('tickets.list.search')"
            :aria-label="t('tickets.list.search')"
            @input="emit('update:query', ($event.target as HTMLInputElement).value)"
          />
        </label>
        <button type="button" class="btn icon" data-refresh :aria-label="t('tickets.list.refresh')" :title="t('tickets.list.refresh')" @click="emit('refresh')">
          <AppIcon name="refresh" :size="14" :class="{ spinning: loading }" />
        </button>
      </div>
      <div class="row">
        <label class="select">
          {{ t('tickets.list.status') }}
          <select data-filter="status" :value="status" @change="emit('update:status', ($event.target as HTMLSelectElement).value as TraceStatusFilter)">
            <option v-for="option in STATUS_OPTIONS" :key="option.value" :value="option.value">{{ t(option.label) }}</option>
          </select>
        </label>
        <label class="select">
          {{ t('tickets.list.days') }}
          <select data-filter="days" :value="days === null ? 'all' : String(days)" @change="onDays">
            <option v-for="option in DAYS_OPTIONS" :key="option.value" :value="option.value">{{ t(option.label) }}</option>
          </select>
        </label>
      </div>
    </div>

    <div ref="rowsEl" class="rows" :aria-busy="loading">
      <Notice v-if="error" tone="error" class="state">
        {{ fill(t('tickets.list.failed'), { reason: error }) }}
        <template #action>
          <button type="button" class="link-btn" @click="emit('retry')">{{ t('tickets.list.retry') }}</button>
        </template>
      </Notice>
      <p v-else-if="items.length === 0 && loading" class="muted state">{{ t('tickets.list.loading') }}</p>
      <EmptyState v-else-if="items.length === 0" compact :title="t('tickets.list.empty')" />

      <template v-if="items.length > 0">
        <button
          v-for="item in items"
          :key="item.job_id"
          type="button"
          :class="['r', { on: item.job_id === selectedJobId, dim: loading }]"
          :data-job-id="item.job_id"
          :aria-current="item.job_id === selectedJobId ? 'true' : undefined"
          @click="emit('select', item)"
        >
          <span class="l1">
            <span class="no">#{{ item.ticket_id }}</span>
            <StatusMark :view="jobStatusView(item.status, t)" />
            <span class="time">{{ formatListTime(item.created_at, new Date(), locale) }}</span>
          </span>
          <span :class="['l2', { muted: content(item).muted }]">{{ content(item).text }}</span>
          <span v-if="note(item)" :class="['l3', { warn: note(item)!.warn }]">{{ note(item)!.text }}</span>
        </button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.rows { flex: 1; min-height: 0; overflow-y: auto; }
.state { margin: 12px; }
p.state { color: var(--muted); }
button.r { display: block; width: 100%; text-align: left; }
button.r .l1 { display: flex; }
button.r .l2, button.r .l3 { display: block; }
.r.dim { opacity: 0.6; }
.r .l2.muted { color: var(--muted); }
.r .l3.warn { color: var(--amber); }
.list-top .input { flex: 1; min-width: 0; }
.list-top .input input[type="search"] { appearance: none; }
.select { gap: 4px; cursor: pointer; }
.select select { border: 0; outline: 0; background: transparent; color: var(--text); font-weight: 500; cursor: pointer; padding-right: 2px; }
.select:focus-within { border-color: var(--text-2); }
</style>
