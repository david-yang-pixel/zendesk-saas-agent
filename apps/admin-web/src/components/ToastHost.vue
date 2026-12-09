<script setup lang="ts">
import { useI18n } from '../composables/useI18n'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

const { t } = useI18n()
const { toasts, dismiss } = useToast()
</script>

<template>
  <div class="toasts">
    <div
      v-for="toast in toasts"
      :key="toast.id"
      class="toast"
      :role="toast.tone === 'fail' ? 'alert' : 'status'"
    >
      <span :class="['dot', toast.tone]" aria-hidden="true" />
      <span>{{ toast.message }}</span>
      <button
        v-if="toast.tone === 'fail'"
        type="button"
        class="link-btn"
        :aria-label="t('common.close')"
        @click="dismiss(toast.id)"
      >
        <AppIcon name="x" :size="13" />
      </button>
    </div>
  </div>
</template>
