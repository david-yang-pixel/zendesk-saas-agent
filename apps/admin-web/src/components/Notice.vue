<script setup lang="ts">
withDefaults(defineProps<{ tone?: 'neutral' | 'warn' | 'error' | 'ok' }>(), { tone: 'neutral' })
</script>

<template>
  <div :class="['notice', `notice--${tone}`]" :role="tone === 'error' ? 'alert' : 'status'">
    <div class="body"><slot /></div>
    <div v-if="$slots.action" class="act"><slot name="action" /></div>
  </div>
</template>
