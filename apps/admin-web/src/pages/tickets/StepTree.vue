<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AppIcon from '../../components/AppIcon.vue'
import StatusMark from './StatusMark.vue'
import type { TraceDetail, ToolStep } from '../../api/contracts'
import { useI18n } from '../../composables/useI18n'
import { formatDurationShort } from '../../lib/format'
import { fill } from '../../lib/interpolate'
import { deliveryView, toolStatusView } from '../../lib/status'
import type { StepNode } from '../../lib/step-tree'
import type { IconName } from '../../types'

const props = defineProps<{ nodes: StepNode[]; detail: TraceDetail; selectedKey: string }>()
const emit = defineEmits<{ select: [key: string] }>()

const { t } = useI18n()

// Rounds start expanded; the state belongs to one run, so another run starts afresh.
const collapsed = ref<Set<string>>(new Set())
watch(
  () => props.detail.job_id,
  () => { collapsed.value = new Set() },
)

function toggle(key: string) {
  const next = new Set(collapsed.value)
  if (!next.delete(key)) next.add(key)
  collapsed.value = next
}

interface Row { node: StepNode; level: 0 | 1 }

const rows = computed<Row[]>(() =>
  props.nodes.flatMap((node): Row[] => {
    if (node.kind !== 'round') return [{ node, level: 0 }]
    const group: Row[] = [{ node, level: 0 }]
    if (!collapsed.value.has(node.key)) group.push(...node.children.map((child): Row => ({ node: child, level: 1 })))
    return group
  }),
)

const ICONS: Record<string, IconName> = {
  overview: 'layout',
  question: 'msg',
  thinking: 'bulb',
  text: 'file',
  tool: 'wrench',
  reply: 'send',
  logs: 'term',
}

function stepOf(node: StepNode): ToolStep | null {
  if (node.kind !== 'tool') return null
  const step = props.detail.steps[node.stepIndex]
  return step?.type === 'tool_call' ? step : null
}

function label(node: StepNode): string {
  switch (node.kind) {
    case 'overview': return t('tickets.tree.overview')
    case 'question': return t('tickets.tree.question')
    case 'thinking': return t('tickets.tree.thinking')
    case 'text': return t('tickets.tree.text')
    case 'reply': return t('tickets.tree.reply')
    case 'logs': return t('tickets.tree.logs')
    case 'tool': {
      const step = stepOf(node)
      return step?.display_name || step?.toolName || t('tickets.tool.name_missing')
    }
    case 'round': return node.round === null ? t('tickets.tree.round_other') : fill(t('tickets.tree.round'), { n: node.round })
  }
}

function roundCount(node: Extract<StepNode, { kind: 'round' }>): string {
  if (node.round === null) return ''
  return node.toolCount === 0
    ? t('tickets.tree.round_no_tools')
    : fill(t('tickets.tree.round_tools'), { count: node.toolCount })
}

function duration(node: StepNode): string {
  if (node.kind === 'overview') return formatDurationShort(props.detail.duration_ms)
  if (node.kind === 'round') return formatDurationShort(node.durationMs)
  if (node.kind === 'tool') return formatDurationShort(stepOf(node)?.duration_ms ?? null)
  return ''
}

// With round data a call without a status is 未知; without it, a missing status is just missing.
function toolStatus(node: StepNode) {
  const step = stepOf(node)
  if (!step) return null
  const status = step.status ?? null
  if (status === null && props.detail.rounds === null) return null
  return toolStatusView(status, t)
}

function replyStatus() {
  return deliveryView(props.detail.delivery, props.detail.reply_kind, props.detail.final_reply.trim() !== '', t)
}
</script>

<template>
  <nav class="tree" :aria-label="t('tickets.tree.label')">
    <template v-for="row in rows" :key="row.node.key">
      <button
        v-if="row.node.kind === 'round'"
        type="button"
        class="tn grp"
        :aria-expanded="!collapsed.has(row.node.key)"
        @click="toggle(row.node.key)"
      >
        <AppIcon class="chev" :name="collapsed.has(row.node.key) ? 'right' : 'down'" :size="13" />
        <span class="lbl">{{ label(row.node) }} <span class="cnt">{{ roundCount(row.node) }}</span></span>
        <span v-if="duration(row.node)" class="meta">{{ duration(row.node) }}</span>
      </button>

      <button
        v-else
        type="button"
        :class="['tn', { l1: row.level === 1, on: row.node.key === selectedKey }]"
        :aria-current="row.node.key === selectedKey ? 'true' : undefined"
        @click="emit('select', row.node.key)"
      >
        <AppIcon :name="ICONS[row.node.kind]" :size="14" />
        <span :class="['lbl', { tool: row.node.kind === 'tool' }]">{{ label(row.node) }}</span>
        <span v-if="row.node.kind === 'reply' && replyStatus()" class="meta">
          <StatusMark :view="replyStatus()!" />
        </span>
        <span v-else-if="duration(row.node) || toolStatus(row.node)" class="meta">
          {{ duration(row.node) }}
          <span
            v-if="toolStatus(row.node)"
            :class="['dot', toolStatus(row.node)!.tone]"
            role="img"
            :aria-label="toolStatus(row.node)!.label"
            :title="toolStatus(row.node)!.label"
          ></span>
        </span>
      </button>
    </template>
  </nav>
</template>

<style scoped>
button.tn { width: 100%; text-align: left; }
button.tn:hover:not(.on) { background: var(--hover); }
</style>
