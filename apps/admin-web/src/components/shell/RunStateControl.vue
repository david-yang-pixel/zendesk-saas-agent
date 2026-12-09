<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AdminApiHttpError, ADMIN_API_KEY, createAdminApiClient } from '../../api/client'
import { useAdminConfig } from '../../composables/useAdminConfig'
import { useI18n } from '../../composables/useI18n'
import { useToast } from '../../composables/useToast'
import type { AgentDesiredState } from '../../types'
import AppIcon from '../AppIcon.vue'
import ConfirmDialog from '../ConfirmDialog.vue'

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false })

const api = inject(ADMIN_API_KEY, () => createAdminApiClient(), true)
const { snapshot, loadError, load, setDesiredState } = useAdminConfig(api)
const { t } = useI18n()
const toast = useToast()

const root = ref<HTMLElement | null>(null)
const open = ref(false)
const loading = ref(false)
const pending = ref<AgentDesiredState | null>(null)
const busy = ref(false)

// null means "do not know": never fall back to running (spec 5.3). That includes the
// moment the latest read failed: an older snapshot may no longer be what the server has.
const current = computed<AgentDesiredState | null>(() =>
  loadError.value ? null : (snapshot.value?.config.desiredState ?? null),
)

const label = computed(() => {
  if (current.value === 'running') return t('shell.run.running')
  if (current.value === 'paused') return t('shell.run.paused')
  return loading.value ? t('shell.run.loading') : t('shell.run.unknown')
})
const dotClass = computed(() => (current.value === 'running' ? 'ok' : current.value === 'paused' ? 'fail' : 'idle'))

const options: Array<{ state: AgentDesiredState; title: string; description: string }> = [
  { state: 'running', title: 'shell.run.option_running', description: 'shell.run.desc_running' },
  { state: 'paused', title: 'shell.run.option_paused', description: 'shell.run.desc_paused' },
]

const dialog = computed(() =>
  pending.value === 'paused'
    ? {
        title: t('shell.run.confirm_pause_title'),
        message: t('shell.run.desc_paused'),
        confirmLabel: t('shell.run.confirm_pause'),
        danger: true,
      }
    : {
        title: t('shell.run.confirm_resume_title'),
        message: t('shell.run.desc_running'),
        confirmLabel: t('shell.run.confirm_resume'),
        danger: false,
      },
)

async function refresh() {
  loading.value = true
  try {
    await load()
  } finally {
    loading.value = false
  }
}

function requestChange(state: AgentDesiredState) {
  open.value = false
  // Nothing to change to when the state is unknown or already the one asked for.
  if (current.value === null || current.value === state) return
  pending.value = state
}

async function confirm() {
  const target = pending.value
  if (!target || busy.value) return
  busy.value = true
  try {
    await setDesiredState(target)
    toast.show(t(target === 'paused' ? 'shell.run.toast_paused' : 'shell.run.toast_resumed'))
  } catch (error) {
    if (error instanceof AdminApiHttpError && error.status === 409) {
      // setDesiredState re-reads before rethrowing; only claim that when the read worked.
      toast.show(loadError.value ? t('shell.run.conflict_unread') + loadError.value : t('shell.run.conflict'), 'fail')
    } else {
      toast.show(t('shell.run.failed') + (error instanceof Error ? error.message : String(error)), 'fail')
    }
  } finally {
    busy.value = false
    pending.value = null
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') open.value = false
}
function onPointerDownOutside(event: Event) {
  if (root.value && event.target instanceof Node && !root.value.contains(event.target)) open.value = false
}

watch(open, (isOpen) => {
  if (isOpen) {
    // A deploy writes a new revision: show the menu from what the server has now.
    void refresh()
    window.addEventListener('keydown', onKeydown)
    document.addEventListener('pointerdown', onPointerDownOutside)
  } else {
    window.removeEventListener('keydown', onKeydown)
    document.removeEventListener('pointerdown', onPointerDownOutside)
  }
})

onMounted(refresh)
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('pointerdown', onPointerDownOutside)
})

defineExpose({ requestChange })
</script>

<template>
  <div ref="root" :class="['run', { compact }]">
    <button
      type="button"
      class="state run-trigger"
      data-run-trigger
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-label="`${t('shell.run.label')}: ${label}`"
      :title="compact ? label : undefined"
      @click="open = !open"
    >
      <span :class="['dot', dotClass]" aria-hidden="true" />
      <span class="run-label">{{ label }}</span>
      <AppIcon name="down" :size="14" class="caret" />
    </button>

    <div v-if="open" class="run-pop" role="menu">
      <template v-if="current">
        <button
          v-for="option in options"
          :key="option.state"
          type="button"
          role="menuitemradio"
          :aria-checked="current === option.state"
          :class="['run-opt', { on: current === option.state }]"
          :data-run-option="option.state"
          @click="requestChange(option.state)"
        >
          <span class="run-opt-h">
            <span :class="['dot', option.state === 'running' ? 'ok' : 'fail']" aria-hidden="true" />
            {{ t(option.title) }}
            <AppIcon v-if="current === option.state" name="check" :size="13" class="run-opt-check" />
          </span>
          <span class="run-opt-d">{{ t(option.description) }}</span>
        </button>
      </template>
      <div v-else class="run-unknown">
        <p>{{ t('shell.run.unknown_hint') }}</p>
        <button type="button" class="btn" data-run-retry :disabled="loading" @click="refresh">
          <AppIcon name="refresh" :size="13" :class="{ spinning: loading }" />
          {{ t('shell.run.retry') }}
        </button>
      </div>
    </div>

    <ConfirmDialog
      :open="pending !== null"
      :title="dialog.title"
      :message="dialog.message"
      :confirm-label="dialog.confirmLabel"
      :danger="dialog.danger"
      :busy="busy"
      @confirm="confirm"
      @cancel="pending = null"
    />
  </div>
</template>

<style scoped>
.run { position: relative; }
.run-trigger { width: 100%; text-align: left; cursor: pointer; }
.run-trigger:hover { background: var(--hover); }
.run-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.run.compact .run-trigger { justify-content: center; padding: 7px 0; }
.run.compact .run-label,
.run.compact .caret { display: none; }

.run-pop {
  position: absolute;
  z-index: 60;
  top: calc(100% + 4px);
  left: 0;
  width: 264px;
  max-width: calc(100vw - 24px);
  padding: 4px;
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
}
.run-opt { display: block; width: 100%; padding: 8px 10px; border-radius: 6px; text-align: left; }
.run-opt:hover { background: var(--hover); }
.run-opt.on { background: var(--sel); }
.run-opt-h { display: flex; align-items: center; gap: 8px; font-size: 12.5px; font-weight: 500; color: var(--text); }
.run-opt-check { margin-left: auto; color: var(--text-2); }
.run-opt-d { display: block; margin: 3px 0 0 15px; font-size: 12px; line-height: 1.5; color: var(--muted); }
.run-unknown { padding: 8px 10px; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.run-unknown p { font-size: 12.5px; color: var(--text-2); }
</style>
