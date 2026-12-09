<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import AppIcon from '../../components/AppIcon.vue'
import ConfirmDialog from '../../components/ConfirmDialog.vue'
import StatusMark from './StatusMark.vue'
import { AdminApiHttpError, ADMIN_API_KEY } from '../../api/client'
import type { TraceDetail } from '../../api/contracts'
import { useI18n } from '../../composables/useI18n'
import { useToast } from '../../composables/useToast'
import { formatDateTime, formatDurationLong } from '../../lib/format'
import { fill } from '../../lib/interpolate'
import { isInProgress, jobStatusView } from '../../lib/status'
import { runCounts } from '../../lib/step-tree'
import { actionAvailability, type TicketAction } from '../../lib/ticket-actions'

const props = defineProps<{ detail: TraceDetail }>()
const emit = defineEmits<{ changed: [] }>()

const { t, locale } = useI18n()
const { show } = useToast()
const api = inject(ADMIN_API_KEY)
if (!api) throw new Error('The admin API client is not provided')
const client = api

const ZENDESK_URL = 'https://langgenius.zendesk.com/agent/tickets/'

const status = computed(() => jobStatusView(props.detail.status, t))
const availability = computed(() => actionAvailability(props.detail))
const zendeskUrl = computed(() => `${ZENDESK_URL}${props.detail.ticket_id}`)

// Items without data are left out, never shown as a dash (spec 6.1.2).
const meta = computed(() => {
  const detail = props.detail
  const items: string[] = []
  if (detail.requester_email) items.push(detail.requester_email)
  if (detail.created_at) {
    const started = formatDateTime(detail.created_at)
    if (started !== '—') items.push(started)
  }
  // A queued or running job has no steps yet, so its counts and duration would only mislead.
  if (!isInProgress(detail.status)) {
    const took = formatDurationLong(detail.duration_ms, locale.value)
    if (took) items.push(fill(t('tickets.detail.took'), { time: took }))
    const counts = runCounts(detail)
    const parts: string[] = []
    if (counts.rounds !== null) parts.push(fill(t('tickets.detail.rounds'), { count: counts.rounds }))
    if (counts.rounds !== null || counts.tools > 0) parts.push(fill(t('tickets.detail.tools'), { count: counts.tools }))
    if (parts.length) items.push(parts.join(' · '))
  }
  return items
})

// A button is busy while its own request is in flight. The request belongs to the run it was
// started for, because this header stays mounted while another ticket loads.
const inFlight = ref<string[]>([])
const confirming = ref<'skip' | 'escalate' | null>(null)

const requestKey = (action: TicketAction, jobId: string) => `${action}:${jobId}`
function isBusy(action: TicketAction): boolean {
  return inFlight.value.includes(requestKey(action, props.detail.job_id))
}
function disabled(action: TicketAction): boolean {
  return !availability.value[action].enabled || isBusy(action)
}
function reason(action: TicketAction): string {
  const key = availability.value[action].reasonKey
  return key ? t(key) : ''
}

const REQUESTS: Record<TicketAction, (jobId: string) => Promise<{ ok: boolean; message: string }>> = {
  retry: (jobId) => client.retryJob(jobId),
  skip: (jobId) => client.skipJob(jobId),
  escalate: (jobId) => client.escalateJob(jobId),
}
// The spec words a 409 itself; the backend's English text is never shown.
const CONFLICTS: Partial<Record<TicketAction, string>> = {
  retry: 'tickets.actions.retry_conflict',
  skip: 'tickets.actions.skip_conflict',
}

async function run(action: TicketAction) {
  const { job_id: jobId, ticket_id: ticketId } = props.detail
  const key = requestKey(action, jobId)
  if (inFlight.value.includes(key)) return
  inFlight.value = [...inFlight.value, key]
  try {
    const result = await REQUESTS[action](jobId)
    if (result.ok === false) throw new Error(result.message)
  } catch (error) {
    const refused = error instanceof AdminApiHttpError && error.status === 409
    const conflict = refused ? CONFLICTS[action] : undefined
    const reasonText = error instanceof Error ? error.message : String(error)
    show(conflict ? t(conflict) : fill(t(`tickets.actions.${action}_failed`), { reason: reasonText }), 'fail')
    // The run changed under the user: the advice to look again only works if the page does.
    if (refused) emit('changed')
    return
  } finally {
    inFlight.value = inFlight.value.filter((entry) => entry !== key)
    confirming.value = null
  }
  show(fill(t(`tickets.actions.${action}_done`), { id: ticketId }))
  emit('changed')
}

const dialog = computed(() => {
  const action = confirming.value
  if (!action) return null
  return {
    action,
    title: fill(t(`tickets.actions.${action}_title`), { id: props.detail.ticket_id }),
    message: t(`tickets.actions.${action}_message`),
    confirmLabel: t(`tickets.actions.${action}`),
  }
})
</script>

<template>
  <div class="head">
    <span class="t">#{{ detail.ticket_id }}</span>
    <StatusMark :view="status" />
    <span class="m">
      <span v-for="(item, index) in meta" :key="index">{{ item }}</span>
    </span>

    <div class="acts">
      <a class="btn ghost" :href="zendeskUrl" target="_blank" rel="noopener noreferrer">
        {{ t('tickets.header.zendesk') }}<AppIcon name="ext" :size="13" />
      </a>
      <span class="sep"></span>
      <span class="act" :title="reason('retry') || undefined">
        <button type="button" class="btn" data-action="retry" :disabled="disabled('retry')" @click="run('retry')">
          {{ t('tickets.actions.retry') }}
        </button>
      </span>
      <span class="act" :title="reason('skip') || undefined">
        <button type="button" class="btn" data-action="skip" :disabled="disabled('skip')" @click="confirming = 'skip'">
          {{ t('tickets.actions.skip') }}
        </button>
      </span>
      <span class="act" :title="reason('escalate') || undefined">
        <button type="button" class="btn danger" data-action="escalate" :disabled="disabled('escalate')" @click="confirming = 'escalate'">
          {{ t('tickets.actions.escalate') }}
        </button>
      </span>
    </div>

    <ConfirmDialog
      :open="dialog !== null"
      :title="dialog?.title ?? ''"
      :message="dialog?.message ?? ''"
      :confirm-label="dialog?.confirmLabel ?? ''"
      danger
      :busy="confirming !== null && isBusy(confirming)"
      @confirm="dialog && run(dialog.action)"
      @cancel="confirming = null"
    />
  </div>
</template>

<style scoped>
.head { flex-wrap: wrap; row-gap: 8px; }
.head .m { flex-wrap: wrap; }
.act { display: inline-flex; }
a.btn { text-decoration: none; }
</style>
