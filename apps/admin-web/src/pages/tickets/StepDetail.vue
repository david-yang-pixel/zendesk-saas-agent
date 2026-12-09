<script setup lang="ts">
import { computed } from 'vue'
import OverviewPane from './detail/OverviewPane.vue'
import RawLogsPane from './detail/RawLogsPane.vue'
import ReplyBlock from './detail/ReplyBlock.vue'
import TextPane from './detail/TextPane.vue'
import ToolPane from './detail/ToolPane.vue'
import type { TraceDetail, TraceStep } from '../../api/contracts'
import { useI18n } from '../../composables/useI18n'
import { fill } from '../../lib/interpolate'
import type { StepNode } from '../../lib/step-tree'

const props = defineProps<{ detail: TraceDetail; node: StepNode }>()
defineEmits<{ changed: [] }>()

const { t } = useI18n()

const step = computed<TraceStep | undefined>(() => ('stepIndex' in props.node ? props.detail.steps[props.node.stepIndex] : undefined))
const round = computed(() => ('round' in props.node && typeof props.node.round === 'number' ? props.node.round : null))
const roundText = computed(() => (round.value === null ? '' : fill(t('tickets.text.round'), { n: round.value })))
// A different run or step starts a fresh pane (expanded rows, log filters, dialogs).
const paneKey = computed(() => `${props.detail.job_id}:${props.node.key}`)
</script>

<template>
  <div :key="paneKey" class="step-detail">
    <OverviewPane v-if="node.kind === 'overview'" :detail="detail" @changed="$emit('changed')" />

    <TextPane
      v-else-if="node.kind === 'question'"
      icon="msg"
      :title="t('tickets.tree.question')"
      :text="detail.customer_message"
      copyable
      quoted
    />

    <TextPane
      v-else-if="node.kind === 'thinking' && step?.type === 'thinking'"
      icon="bulb"
      :title="t('tickets.tree.thinking')"
      :subtitle="roundText"
      :text="step.thinking"
    />

    <TextPane
      v-else-if="node.kind === 'text' && step?.type === 'text'"
      icon="file"
      :title="t('tickets.tree.text')"
      :subtitle="roundText"
      :text="step.text"
    />

    <ToolPane v-else-if="node.kind === 'tool' && step?.type === 'tool_call'" :step="step" :round="round" />

    <ReplyBlock v-else-if="node.kind === 'reply'" :detail="detail" page @changed="$emit('changed')" />

    <RawLogsPane v-else-if="node.kind === 'logs'" :detail="detail" />
  </div>
</template>

<style scoped>
.step-detail { height: 100%; overflow-y: auto; }
</style>
