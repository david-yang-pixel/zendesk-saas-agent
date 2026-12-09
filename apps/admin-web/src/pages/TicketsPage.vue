<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import EmptyState from '../components/EmptyState.vue'
import Notice from '../components/Notice.vue'
import StepDetail from './tickets/StepDetail.vue'
import StepTree from './tickets/StepTree.vue'
import TicketHeader from './tickets/TicketHeader.vue'
import TicketList from './tickets/TicketList.vue'
import { ADMIN_API_KEY } from '../api/client'
import type { TraceDetail, TraceListItem, TraceStatusFilter } from '../api/contracts'
import { useI18n } from '../composables/useI18n'
import { useViewport } from '../composables/useViewport'
import { fill } from '../lib/interpolate'
import { buildStepTree } from '../lib/step-tree'

const api = inject(ADMIN_API_KEY)
if (!api) throw new Error('The admin API client is not provided')
const client = api

const { t } = useI18n()
const { below1024 } = useViewport()

const SEARCH_DELAY_MS = 300
const STATUS_KEY = 'zd_tickets_status'
const DAYS_KEY = 'zd_tickets_days'
const STATUSES: TraceStatusFilter[] = ['all', 'queued', 'running', 'completed', 'failed', 'cancelled']
const DAYS: number[] = [1, 7, 30]

function remembered(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // The choice just is not kept.
  }
}
function savedStatus(): TraceStatusFilter {
  const saved = remembered(STATUS_KEY)
  return STATUSES.find((status) => status === saved) ?? 'all'
}
// `null` is "all time"; anything unrecognised means the default of 7 days.
function savedDays(): number | null {
  const saved = remembered(DAYS_KEY)
  if (saved === 'all') return null
  return DAYS.find((days) => String(days) === saved) ?? 7
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

// ---- list ----
const query = ref('')
const status = ref<TraceStatusFilter>(savedStatus())
const days = ref<number | null>(savedDays())
const items = ref<TraceListItem[]>([])
const listLoading = ref(false)
const listError = ref('')
// The query that was actually sent: typing only counts once the user pauses.
let appliedQuery = ''
let searchTimer: ReturnType<typeof setTimeout> | undefined
// Each stream counts its requests; an answer that is not for the latest one is dropped.
let listRequest = 0

/**
 * `follow` is true when the list was asked for different rows (search, filter, retry), so the
 * selection has to follow the new rows. A plain refresh never moves the selection.
 */
async function loadList(follow: boolean) {
  const request = ++listRequest
  listLoading.value = true
  listError.value = ''
  try {
    const result = await client.getTraces({
      query: appliedQuery,
      status: status.value,
      ...(days.value === null ? {} : { days: days.value }),
    })
    if (request !== listRequest) return
    items.value = result.items
    reconcileSelection(follow)
  } catch (error) {
    if (request !== listRequest) return
    // Rows of an earlier filter would be misleading next to the failure.
    if (follow) items.value = []
    listError.value = errorText(error)
  } finally {
    if (request === listRequest) listLoading.value = false
  }
}

function reconcileSelection(follow: boolean) {
  const current = selected.value
  const fresh = current ? items.value.find((item) => item.job_id === current.job_id) : undefined
  if (fresh) {
    selected.value = fresh
    // The row moved on (another admin or the agent changed the run): the open detail is stale.
    const open = detail.value
    if (open && open.job_id === fresh.job_id && detailState.value === 'ready' && !detailLoading && open.status !== fresh.status) {
      void loadDetail(fresh, true)
    }
    return
  }
  if (current !== null && !follow) return
  if (items.value.length > 0) selectItem(items.value[0], false)
  else clearSelection()
}

function onQuery(value: string) {
  query.value = value
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    appliedQuery = value
    void loadList(true)
  }, SEARCH_DELAY_MS)
}
function onStatus(value: TraceStatusFilter) {
  status.value = value
  remember(STATUS_KEY, value)
  void loadList(true)
}
function onDays(value: number | null) {
  days.value = value
  remember(DAYS_KEY, value === null ? 'all' : String(value))
  void loadList(true)
}

// ---- selection and detail ----
const selected = ref<TraceListItem | null>(null)
const selectedKey = ref('overview')
// The last run that loaded. It is kept (hidden) while another loads, so the header and its
// pending action requests survive a quick switch.
const detail = ref<TraceDetail | null>(null)
const detailState = ref<'idle' | 'loading' | 'error' | 'ready'>('idle')
const detailError = ref('')
let detailRequest = 0
// True while the latest detail request is still out, so a list reload does not start a second one.
let detailLoading = false
// Below 1024px the list and the run take turns.
const showDetail = ref(false)

async function loadDetail(item: TraceListItem, reload: boolean) {
  const request = ++detailRequest
  detailLoading = true
  // A reload after an action swaps the run in place instead of flashing the loading state.
  if (!reload || detailState.value !== 'ready') detailState.value = 'loading'
  try {
    const result = await client.getTrace(item.ticket_id, item.job_id)
    if (request !== detailRequest) return
    detail.value = result
    detailState.value = 'ready'
  } catch (error) {
    if (request !== detailRequest) return
    detailError.value = errorText(error)
    detailState.value = 'error'
  } finally {
    if (request === detailRequest) detailLoading = false
  }
}

function selectItem(item: TraceListItem, byUser: boolean) {
  if (byUser) showDetail.value = true
  const same = selected.value?.job_id === item.job_id
  selected.value = item
  if (same) return
  selectedKey.value = 'overview'
  void loadDetail(item, false)
}

function clearSelection() {
  detailRequest++
  detailLoading = false
  selected.value = null
  detail.value = null
  detailState.value = 'idle'
  showDetail.value = false
}

// The refresh button and every action: refresh the list and the run that is open now, which is
// not necessarily the one an action was for. The run always reloads, because another admin can
// change it without changing its status (an escalation only changes the takeover).
function refreshBoth() {
  void loadList(false)
  if (selected.value) void loadDetail(selected.value, true)
}

const nodes = computed(() => (detail.value ? buildStepTree(detail.value) : []))
const leaves = computed(() => nodes.value.flatMap((node) => (node.kind === 'round' ? node.children : [node])))
// A step that no longer exists after a reload falls back to the overview.
const currentNode = computed(() => leaves.value.find((node) => node.key === selectedKey.value) ?? leaves.value[0])

// ---- keyboard ----
const MOVES: Record<string, 1 | -1> = { j: 1, J: 1, ArrowDown: 1, k: -1, K: -1, ArrowUp: -1 }
const TYPING = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

function onKeydown(event: KeyboardEvent) {
  const step = MOVES[event.key]
  if (!step || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
  const target = event.target
  if (target instanceof HTMLElement && (TYPING.has(target.tagName) || target.isContentEditable)) return
  if (document.querySelector('[role="dialog"]')) return
  const current = items.value.findIndex((item) => item.job_id === selected.value?.job_id)
  const next = items.value[current === -1 && step === 1 ? 0 : current + step]
  if (!next) return
  event.preventDefault()
  selectItem(next, false)
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  void loadList(true)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  clearTimeout(searchTimer)
})

const showList = computed(() => !below1024.value || !showDetail.value)
const showMain = computed(() => !below1024.value || showDetail.value)
</script>

<template>
  <div :class="['tickets', { narrow: below1024 }]" data-page="tickets">
    <TicketList
      v-show="showList"
      :items="items"
      :selected-job-id="selected?.job_id ?? null"
      :loading="listLoading"
      :error="listError"
      :query="query"
      :status="status"
      :days="days"
      @update:query="onQuery"
      @update:status="onStatus"
      @update:days="onDays"
      @select="selectItem($event, true)"
      @refresh="refreshBoth"
      @retry="loadList(true)"
    />

    <main v-show="showMain" class="main">
      <div v-if="below1024" class="back-bar">
        <button type="button" class="btn ghost" data-back @click="showDetail = false">
          <AppIcon name="left" :size="14" />{{ t('tickets.page.back') }}
        </button>
      </div>

      <TicketHeader v-if="detail" v-show="detailState === 'ready'" :detail="detail" @changed="refreshBoth" />

      <EmptyState v-if="!selected" :title="t('tickets.page.empty')" />
      <Notice v-else-if="detailState === 'error'" tone="error" class="state">
        {{ fill(t('tickets.page.failed'), { reason: detailError }) }}
        <template #action>
          <button type="button" class="link-btn" @click="loadDetail(selected, false)">{{ t('tickets.page.retry') }}</button>
        </template>
      </Notice>
      <div v-else-if="detailState === 'ready' && detail" class="split">
        <div class="treecol">
          <StepTree :nodes="nodes" :detail="detail" :selected-key="currentNode.key" @select="selectedKey = $event" />
        </div>
        <div class="detail">
          <StepDetail :detail="detail" :node="currentNode" @changed="refreshBoth" />
        </div>
      </div>
      <p v-else class="muted state">{{ t('tickets.page.loading') }}</p>
    </main>
  </div>
</template>

<style scoped>
.tickets { flex: 1; min-width: 0; min-height: 0; display: flex; }
.main { min-height: 0; }
.main > .empty { flex: 1; }
.treecol { overflow-y: auto; }
.state { margin: 16px 20px; }
.back-bar { flex: none; padding: 8px 12px; border-bottom: 1px solid var(--line-soft); }
.narrow .list { width: auto; flex: 1; border-right: 0; }
</style>
