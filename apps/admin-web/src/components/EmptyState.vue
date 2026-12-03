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
  <div :class="['empty-block', { 'empty-block--compact': compact }]">
    <div class="empty-block__icon">
      <AppIcon :name="icon" :size="compact ? 18 : 22" />
    </div>
    <p class="empty-block__title">{{ title }}</p>
    <p v-if="description" class="empty-block__desc">{{ description }}</p>
    <div v-if="$slots.action" class="empty-block__action">
      <slot name="action" />
    </div>
  </div>
</template>

<style scoped>
.empty-block {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 48px 24px;
  color: var(--ink-muted);
}

.empty-block--compact {
  padding: 28px 16px;
}

.empty-block__icon {
  width: 40px;
  height: 40px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  color: var(--ink-muted);
  display: grid;
  place-items: center;
  margin-bottom: 12px;
}

.empty-block--compact .empty-block__icon {
  width: 34px;
  height: 34px;
  margin-bottom: 8px;
}

.empty-block__title {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
  color: var(--ink-primary);
}

.empty-block__desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--ink-muted);
  max-width: 38ch;
}

.empty-block__action {
  margin-top: 14px;
}
</style>
