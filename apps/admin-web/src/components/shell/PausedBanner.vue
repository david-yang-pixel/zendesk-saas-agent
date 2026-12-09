<script setup lang="ts">
import { computed, inject } from 'vue'
import { ADMIN_API_KEY, createAdminApiClient } from '../../api/client'
import { useAdminConfig } from '../../composables/useAdminConfig'
import { useI18n } from '../../composables/useI18n'

const emit = defineEmits<{ resume: [] }>()

const api = inject(ADMIN_API_KEY, () => createAdminApiClient(), true)
const { snapshot, loadError } = useAdminConfig(api)
const { t } = useI18n()

// Only a known "paused" shows the bar; an unreadable config (or a snapshot the latest
// read failed to refresh) is not claimed to be paused.
const paused = computed(() => !loadError.value && snapshot.value?.config.desiredState === 'paused')
</script>

<template>
  <div v-if="paused" class="notice notice--error paused-banner" data-paused-banner role="status">
    <div class="body">{{ t('shell.banner.paused') }}</div>
    <div class="act">
      <button type="button" class="link-btn" @click="emit('resume')">{{ t('shell.banner.resume') }}</button>
    </div>
  </div>
</template>

<style scoped>
.paused-banner { flex: none; border-width: 0 0 1px; border-radius: 0; padding: 9px 20px; }
</style>
