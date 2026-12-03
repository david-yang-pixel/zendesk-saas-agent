<script setup lang="ts">
import { nextTick, onUnmounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'

const props = withDefaults(
  defineProps<{
    open: boolean
    title: string
    description?: string
    confirmLabel?: string
    cancelLabel?: string
    tone?: 'primary' | 'danger'
    inputLabel?: string
    inputPlaceholder?: string
  }>(),
  {
    description: '',
    confirmLabel: '确认',
    cancelLabel: '取消',
    tone: 'primary',
    inputLabel: '',
    inputPlaceholder: '',
  },
)

const emit = defineEmits<{
  confirm: [value: string]
  cancel: []
}>()

const inputValue = ref('')
const inputRef = ref<HTMLInputElement | null>(null)
const confirmBtnRef = ref<HTMLButtonElement | null>(null)

function onKeydown(event: KeyboardEvent) {
  if (!props.open) return
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('cancel')
  }
}

watch(
  () => props.open,
  async (isOpen) => {
    if (isOpen) {
      inputValue.value = ''
      if (typeof window !== 'undefined') {
        window.addEventListener('keydown', onKeydown)
      }
      await nextTick()
      if (props.inputLabel) {
        inputRef.value?.focus()
      } else {
        confirmBtnRef.value?.focus()
      }
    } else if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', onKeydown)
    }
  },
)

onUnmounted(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onKeydown)
  }
})

function submit() {
  if (props.inputLabel && !inputValue.value.trim()) return
  emit('confirm', inputValue.value.trim())
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="dialog-backdrop" role="presentation" @click.self="emit('cancel')">
      <div
        class="dialog-panel"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="title ? 'dialog-title' : undefined"
      >
        <div class="dialog-header">
          <h3 id="dialog-title">{{ title }}</h3>
          <button type="button" class="icon-btn" aria-label="关闭弹窗" @click="emit('cancel')">
            <AppIcon name="x" :size="15" />
          </button>
        </div>

        <p v-if="description" class="dialog-desc">{{ description }}</p>

        <form @submit.prevent="submit">
          <div v-if="inputLabel" class="field-group dialog-field">
            <label class="field-label" for="dialog-prompt-input">{{ inputLabel }}</label>
            <input
              id="dialog-prompt-input"
              ref="inputRef"
              v-model="inputValue"
              type="text"
              class="field-input mono"
              :placeholder="inputPlaceholder"
              required
            />
          </div>

          <div class="dialog-actions">
            <button type="button" class="btn btn--secondary" @click="emit('cancel')">
              {{ cancelLabel }}
            </button>
            <button
              ref="confirmBtnRef"
              type="submit"
              :class="['btn', tone === 'danger' ? 'btn--danger-solid' : 'btn--primary']"
              :disabled="Boolean(inputLabel && !inputValue.trim())"
            >
              {{ confirmLabel }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(15, 20, 23, 0.52);
  backdrop-filter: blur(2px);
}

.dialog-panel {
  width: min(440px, 100%);
  background: var(--bg-elevated);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  padding: 20px 22px;
  box-shadow: var(--shadow-dialog);
}

.dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}

.dialog-header h3 {
  margin: 0;
  font-size: 15.5px;
  font-weight: 600;
  color: var(--ink-primary);
  letter-spacing: -0.01em;
}

.dialog-desc {
  margin: 0 0 18px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--ink-secondary);
}

.dialog-field {
  margin-bottom: 18px;
}

.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
