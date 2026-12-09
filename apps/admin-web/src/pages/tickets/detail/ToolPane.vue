<script setup lang="ts">
import { computed, ref } from 'vue'
import AppIcon from '../../../components/AppIcon.vue'
import CopyButton from '../../../components/CopyButton.vue'
import StatusMark from '../StatusMark.vue'
import type { ToolStep } from '../../../api/contracts'
import { useI18n } from '../../../composables/useI18n'
import { formatDurationLong } from '../../../lib/format'
import { fill } from '../../../lib/interpolate'
import { tableFromResult } from '../../../lib/result-table'
import { toolStatusView } from '../../../lib/status'

const props = defineProps<{ step: ToolStep; round: number | null }>()

const PREVIEW_ROWS = 10
const { t, locale } = useI18n()

/** Arguments and results come from tools, so they can be any JSON value. */
function stringify(value: unknown, pretty: boolean): string {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, pretty ? 2 : undefined) ?? String(value)
  } catch {
    return String(value)
  }
}

function cell(value: unknown): string {
  if (value === undefined || value === null) return ''
  return typeof value === 'string' ? value : stringify(value, false)
}

// null when the run did not record a name; the title then says so (not in monospace: it is not a name).
const name = computed(() => props.step.display_name || props.step.toolName || null)
const status = computed(() => toolStatusView(props.step.status ?? null, t))
const failed = computed(() => props.step.status === 'failed')

const pretty = ref(true)
const input = computed(() => stringify(props.step.arguments, pretty.value))

const result = computed(() => props.step.result)
const table = computed(() => tableFromResult(result.value))
const expanded = ref(false)
const shownRows = computed(() => (table.value && !expanded.value ? table.value.rows.slice(0, PREVIEW_ROWS) : table.value?.rows ?? []))
const resultCount = computed(() => (Array.isArray(result.value) ? result.value.length : null))
const resultText = computed(() => stringify(result.value, true))
const resultCopy = computed(() => stringify(result.value, false))

const subtitle = computed(() => {
  const parts: ({ text: string } | { status: ReturnType<typeof toolStatusView> })[] = []
  if (props.round !== null) parts.push({ text: fill(t('tickets.text.round'), { n: props.round }) })
  parts.push({ status: status.value })
  const took = formatDurationLong(props.step.duration_ms ?? null, locale.value)
  if (took) parts.push({ text: took })
  if (props.step.service) parts.push({ text: fill(t('tickets.tool.from_service'), { service: props.step.service }) })
  return parts
})

const evidence = computed(() => (Array.isArray(props.step.evidence_ids) ? props.step.evidence_ids.join(', ') : ''))
const others = computed(() =>
  [
    { label: t('tickets.tool.call_id'), value: props.step.call_id ?? '' },
    { label: t('tickets.tool.evidence_ids'), value: evidence.value },
    { label: t('tickets.tool.service'), value: props.step.service ?? '' },
  ].filter((row) => row.value),
)
</script>

<template>
  <div class="dt-head">
    <div class="dt-title"><AppIcon name="wrench" :size="16" /><span v-if="name" class="mono">{{ name }}</span><span v-else>{{ t('tickets.tool.name_missing') }}</span></div>
    <div class="dt-sub">
      <template v-for="(part, index) in subtitle" :key="index">
        <span v-if="index > 0">·</span>
        <StatusMark v-if="'status' in part" :view="part.status" />
        <span v-else>{{ part.text }}</span>
      </template>
    </div>
  </div>

  <div class="dt-body">
    <div class="sec">
      <div class="sec-h">
        {{ t('tickets.tool.input') }}
        <span class="act">
          <span class="toggle">
            <button type="button" :class="['link-btn', { on: pretty }]" :aria-pressed="pretty" @click="pretty = true">{{ t('tickets.tool.pretty') }}</button>
            /
            <button type="button" :class="['link-btn', { on: !pretty }]" :aria-pressed="!pretty" @click="pretty = false">{{ t('tickets.tool.raw') }}</button>
          </span>
          <CopyButton :text="input" />
        </span>
      </div>
      <pre class="code">{{ input || '—' }}</pre>
    </div>

    <div class="sec">
      <div class="sec-h">
        {{ resultCount === null ? t('tickets.tool.result') : fill(t('tickets.tool.result_count'), { count: resultCount }) }}
        <span class="act"><CopyButton :text="resultCopy" /></span>
      </div>
      <template v-if="table">
        <table :class="['grid', { failed }]">
          <thead>
            <tr><th v-for="column in table.columns" :key="column">{{ column }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in shownRows" :key="index">
              <td v-for="column in table.columns" :key="column">{{ cell(row[column]) }}</td>
            </tr>
          </tbody>
        </table>
        <button
          v-if="table.rows.length > PREVIEW_ROWS"
          type="button"
          class="link-btn more"
          @click="expanded = !expanded"
        >
          {{ expanded ? t('tickets.tool.collapse') : fill(t('tickets.tool.expand'), { count: table.rows.length }) }}
        </button>
      </template>
      <pre v-else :class="['code', { failed }]">{{ resultText || '—' }}</pre>
    </div>

    <div v-if="others.length > 0" class="sec">
      <div class="sec-h">{{ t('tickets.tool.other') }}</div>
      <dl class="kv">
        <template v-for="row in others" :key="row.label">
          <dt>{{ row.label }}</dt>
          <dd class="mono">{{ row.value }}</dd>
        </template>
      </dl>
    </div>
  </div>
</template>

<style scoped>
.toggle { display: inline-flex; gap: 5px; align-items: center; }
.failed { color: var(--red); }
table.grid.failed td { color: var(--red); }
.more { margin-top: 8px; }
</style>
