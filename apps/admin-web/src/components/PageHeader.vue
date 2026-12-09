<script setup lang="ts">
import { useI18n } from '../composables/useI18n'

defineProps<{
  title: string
  description?: string
  saveVisible?: boolean
  dirty?: boolean
  saving?: boolean
}>()

const emit = defineEmits<{ save: [] }>()
const { t } = useI18n()
</script>

<template>
  <header class="ph">
    <div>
      <h1>{{ title }}</h1>
      <p v-if="description">{{ description }}</p>
    </div>
    <div class="ph-r">
      <slot name="actions" />
      <template v-if="saveVisible">
        <span v-if="dirty" class="dirty">{{ t('common.unsaved') }}</span>
        <button type="button" class="btn primary" :disabled="!dirty || saving" @click="emit('save')">
          {{ t('common.save') }}
        </button>
      </template>
    </div>
  </header>
</template>
