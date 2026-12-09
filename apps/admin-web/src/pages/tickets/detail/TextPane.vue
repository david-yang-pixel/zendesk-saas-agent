<script setup lang="ts">
import AppIcon from '../../../components/AppIcon.vue'
import CopyButton from '../../../components/CopyButton.vue'
import type { IconName } from '../../../types'

withDefaults(
  defineProps<{ icon: IconName; title: string; subtitle?: string; text: string; copyable?: boolean; quoted?: boolean }>(),
  { subtitle: '', copyable: false, quoted: false },
)
</script>

<template>
  <div class="dt-head">
    <div class="dt-title"><AppIcon :name="icon" :size="16" />{{ title }}</div>
    <div v-if="subtitle" class="dt-sub">{{ subtitle }}</div>
  </div>
  <div class="dt-body">
    <div class="sec">
      <div v-if="copyable" class="sec-h"><span></span><span class="act"><CopyButton :text="text" /></span></div>
      <div :class="quoted ? 'quote' : 'plain'">{{ text || '—' }}</div>
    </div>
  </div>
</template>

<style scoped>
.plain { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.65; }
</style>
