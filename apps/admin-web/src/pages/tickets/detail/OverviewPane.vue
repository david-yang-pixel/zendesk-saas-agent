<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from '../../../components/AppIcon.vue'
import Notice from '../../../components/Notice.vue'
import StatusMark from '../StatusMark.vue'
import ReplyBlock from './ReplyBlock.vue'
import type { TraceDetail } from '../../../api/contracts'
import { useI18n } from '../../../composables/useI18n'
import { reasonLabel } from '../../../reason-labels'
import { formatDateTime, formatDurationLong, formatWait } from '../../../lib/format'
import { fill } from '../../../lib/interpolate'
import { isInProgress, jobStatusView } from '../../../lib/status'
import { runCounts } from '../../../lib/step-tree'

const props = defineProps<{ detail: TraceDetail }>()
defineEmits<{ changed: [] }>()

const { t, locale } = useI18n()
const DASH = '—'

const inProgress = computed(() => isInProgress(props.detail.status))
const status = computed(() => jobStatusView(props.detail.status, t))

const subtitle = computed(() => {
  const parts: string[] = []
  if (!inProgress.value) {
    const counts = runCounts(props.detail)
    if (counts.rounds !== null) parts.push(fill(t('tickets.detail.rounds'), { count: counts.rounds }))
    if (counts.rounds !== null || counts.tools > 0) parts.push(fill(t('tickets.detail.tools'), { count: counts.tools }))
    const took = formatDurationLong(props.detail.duration_ms, locale.value)
    if (took) parts.push(fill(t('tickets.detail.took'), { time: took }))
  }
  return parts
})

// A queued or running job may still carry the run record of an earlier attempt (a retry):
// its end reason and reply are not this attempt's, so only the progress sentence is shown.
const reason = computed(() =>
  props.detail.error && !inProgress.value ? reasonLabel(props.detail.error, locale.value) : '',
)
const reasonTitle = computed(() => {
  if (props.detail.status === 'failed') return t('tickets.overview.reason_failed')
  if (props.detail.status === 'cancelled') return t('tickets.overview.reason_cancelled')
  return t('tickets.overview.reason_other')
})

const coverage = computed(() => props.detail.ticket_coverage)
const waitingNotice = computed(() => {
  if (inProgress.value || coverage.value.status !== 'pending') return null
  if (coverage.value.human_takeover) return { tone: 'neutral' as const, text: t('tickets.overview.human_took_over') }
  const seconds = coverage.value.pending_age_seconds
  const text = seconds === null
    ? t('tickets.overview.waiting_unknown')
    : fill(t('tickets.overview.waiting'), { wait: formatWait(seconds, locale.value) })
  return { tone: 'warn' as const, text }
})

const progressNotice = computed(() => {
  if (props.detail.status === 'queued') return t('tickets.overview.queued')
  return inProgress.value ? t('tickets.overview.running') : ''
})

const coverageText = computed(() => {
  if (coverage.value.status === 'answered') return t('tickets.overview.coverage_answered')
  if (coverage.value.status === 'pending') return t('tickets.overview.coverage_pending')
  return t('tickets.overview.unknown')
})
const humanText = computed(() => {
  const takeover = coverage.value.human_takeover
  if (takeover === null) return t('tickets.overview.unknown')
  return takeover ? t('tickets.overview.yes') : t('tickets.overview.no')
})

const rows = computed(() => {
  const detail = props.detail
  const value = (text: string | null | undefined) => text || DASH
  return [
    { label: t('tickets.overview.email'), value: value(detail.requester_email), mono: false },
    { label: t('tickets.overview.started'), value: formatDateTime(detail.created_at, true), mono: false },
    { label: t('tickets.overview.finished'), value: formatDateTime(detail.finished_at, true), mono: false },
    { label: t('tickets.overview.end_reason'), value: value(reason.value), mono: false },
    { label: t('tickets.overview.model'), value: value(detail.model), mono: false },
    { label: t('tickets.overview.coverage'), value: coverageText.value, mono: false },
    { label: t('tickets.overview.human'), value: humanText.value, mono: false },
    { label: t('tickets.overview.job_id'), value: value(detail.job_id), mono: true },
    { label: t('tickets.overview.delivery_id'), value: value(detail.delivery?.delivery_id), mono: true },
  ]
})
</script>

<template>
  <div class="dt-head">
    <div class="dt-title"><AppIcon name="layout" :size="16" />{{ t('tickets.tree.overview') }}</div>
    <div class="dt-sub">
      <StatusMark :view="status" />
      <template v-for="part in subtitle" :key="part"><span>·</span><span>{{ part }}</span></template>
    </div>
  </div>

  <div class="dt-body">
    <div v-if="reason" class="sec">
      <div :class="['sec-h', { fail: detail.status === 'failed' }]">{{ reasonTitle }}</div>
      <p class="reason">{{ reason }}</p>
    </div>

    <div v-if="waitingNotice" class="sec"><Notice :tone="waitingNotice.tone">{{ waitingNotice.text }}</Notice></div>
    <div v-if="progressNotice" class="sec"><Notice>{{ progressNotice }}</Notice></div>

    <div v-if="detail.customer_message.trim()" class="sec">
      <div class="sec-h">{{ t('tickets.tree.question') }}</div>
      <div class="quote">{{ detail.customer_message }}</div>
    </div>

    <ReplyBlock v-if="!inProgress" :detail="detail" @changed="$emit('changed')" />

    <div class="sec">
      <div class="sec-h">{{ t('tickets.overview.info') }}</div>
      <dl class="kv">
        <template v-for="row in rows" :key="row.label">
          <dt>{{ row.label }}</dt>
          <dd :class="[row.mono ? 'mono' : '', row.value === DASH ? 'muted' : '']">{{ row.value }}</dd>
        </template>
      </dl>
    </div>
  </div>
</template>

<style scoped>
.sec-h.fail { color: var(--red); }
.reason { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
