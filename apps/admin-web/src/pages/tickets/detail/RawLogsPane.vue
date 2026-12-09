<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue'
import AppIcon from '../../../components/AppIcon.vue'
import Notice from '../../../components/Notice.vue'
import { ADMIN_API_KEY } from '../../../api/client'
import type { LiveLogs, TraceDetail } from '../../../api/contracts'
import { useI18n } from '../../../composables/useI18n'
import { fill } from '../../../lib/interpolate'
import { filterLogLines, logLineLevel, type LevelFilter } from '../../../lib/log-filter'

const props = defineProps<{ detail: TraceDetail }>()

const TAIL_LINES = 200
const { t } = useI18n()
const api = inject(ADMIN_API_KEY)
if (!api) throw new Error('The admin API client is not provided')
const client = api

const logs = ref<LiveLogs | null>(null)
const loading = ref(false)
const failure = ref('')
const ticketOnly = ref(true)
const keyword = ref('')
const level = ref<LevelFilter>('all')

// Only the newest request may fill the pane; an older one finishing late is ignored.
let latest = 0

async function load() {
  const request = ++latest
  loading.value = true
  failure.value = ''
  try {
    const result = await client.getLiveLogs(TAIL_LINES)
    if (request !== latest) return
    logs.value = result
  } catch (error) {
    if (request !== latest) return
    failure.value = error instanceof Error ? error.message : String(error)
  } finally {
    if (request === latest) loading.value = false
  }
}

onMounted(load)
onBeforeUnmount(() => { latest++ })

const jobId = computed(() => props.detail.job_id || null)
const lines = computed(() => logs.value?.lines ?? [])
const ticketFilter = computed(() => (ticketOnly.value ? props.detail.ticket_id : null))
const shown = computed(() =>
  filterLogLines(lines.value, { ticketId: ticketFilter.value, jobId: jobId.value, keyword: keyword.value, level: level.value }),
)
const hasTicketLines = computed(
  () => filterLogLines(lines.value, { ticketId: props.detail.ticket_id, jobId: jobId.value, keyword: '', level: 'all' }).length > 0,
)
const readable = computed(() => logs.value !== null && logs.value.available)
const showEmpty = computed(() => readable.value && !failure.value && shown.value.length === 0)
const noneForTicket = computed(() => ticketOnly.value && !hasTicketLines.value)
</script>

<template>
  <div class="dt-head">
    <div class="dt-title"><AppIcon name="term" :size="16" />{{ t('tickets.logs.title') }}</div>
    <div class="dt-sub">{{ t('tickets.logs.subtitle') }}</div>
  </div>

  <div class="dt-body">
    <div class="bar">
      <button
        type="button"
        :class="['link-btn', 'ticket-chip', { on: ticketOnly }]"
        data-ticket-filter
        :aria-pressed="ticketOnly"
        @click="ticketOnly = !ticketOnly"
      >
        {{ fill(t('tickets.logs.ticket_only'), { id: detail.ticket_id }) }}
        <AppIcon v-if="ticketOnly" name="x" :size="12" />
      </button>
      <input
        v-model="keyword"
        type="search"
        class="input kw"
        :placeholder="t('tickets.logs.keyword')"
        :aria-label="t('tickets.logs.keyword')"
      />
      <select v-model="level" class="select" :aria-label="t('tickets.logs.level_label')">
        <option value="all">{{ t('tickets.logs.level_all') }}</option>
        <option value="warn">{{ t('tickets.logs.level_warn') }}</option>
        <option value="error">{{ t('tickets.logs.level_error') }}</option>
      </select>
      <button type="button" class="btn" :disabled="loading" @click="load">
        <AppIcon name="refresh" :size="13" :class="{ spinning: loading }" />{{ t('tickets.logs.refresh') }}
      </button>
      <span v-if="readable" class="count muted">{{ fill(t('tickets.logs.count'), { shown: shown.length, total: logs!.total }) }}</span>
    </div>

    <Notice v-if="failure" tone="error">
      {{ fill(t('tickets.logs.failed'), { reason: failure }) }}
      <template #action>
        <button type="button" class="link-btn" @click="load">{{ t('tickets.logs.retry') }}</button>
      </template>
    </Notice>
    <p v-else-if="logs === null" class="muted">{{ t('tickets.logs.loading') }}</p>
    <p v-else-if="!logs.available" class="muted">{{ t('tickets.logs.unavailable') }}</p>

    <div v-else-if="showEmpty" class="empty-logs">
      <template v-if="noneForTicket">
        <p class="muted">{{ t('tickets.logs.none_for_ticket') }}</p>
        <button type="button" class="btn" @click="ticketOnly = false">{{ t('tickets.logs.show_all') }}</button>
      </template>
      <p v-else class="muted">{{ t('tickets.logs.none_match') }}</p>
    </div>

    <div v-else-if="readable" class="lines">
      <div
        v-for="(line, index) in shown"
        :key="index"
        :class="['line', logLineLevel(line)]"
        data-log-line
      >{{ line }}</div>
    </div>
  </div>
</template>

<style scoped>
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 12px; }
.kw { width: 180px; }
.count { margin-left: auto; font-size: 12px; }
.ticket-chip { padding: 0 8px; height: 30px; border: 1px solid var(--line); border-radius: 6px; }
.ticket-chip.on { background: var(--sel); }
.empty-logs { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; }
.lines { border: 1px solid var(--line-soft); border-radius: 7px; background: var(--code); overflow: hidden; }
.line { padding: 1px 12px; font-family: var(--mono); font-size: 12px; line-height: 1.7; color: var(--code-text); white-space: pre-wrap; overflow-wrap: anywhere; }
.line.error { background: var(--red-soft); }
.line.warn { background: var(--amber-soft); }
</style>
