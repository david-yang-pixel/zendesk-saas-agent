<script setup lang="ts">
import AppIcon from './AppIcon.vue'
import type { IconName } from '../types'

withDefaults(
  defineProps<{
    icon?: IconName
    title: string
    description?: string
    compact?: boolean
  }>(),
  {
    icon: 'inbox',
    description: '',
    compact: false,
  },
)
</script>

<template>
  <div :class="['empty', { compact }]">
    <div class="icon"><AppIcon :name="icon" :size="compact ? 16 : 18" /></div>
    <p class="title">{{ title }}</p>
    <p v-if="description" class="desc">{{ description }}</p>
    <div v-if="$slots.action" class="action">
      <slot name="action" />
    </div>
  </div>
</template>
