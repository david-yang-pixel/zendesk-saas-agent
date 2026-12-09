<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from '../composables/useI18n'

const props = defineProps<{
  open: boolean
  title: string
  message: string
  confirmLabel: string
  cancelLabel?: string
  danger?: boolean
  inputLabel?: string
  inputRequired?: boolean
  busy?: boolean
}>()

const emit = defineEmits<{
  confirm: [value: string]
  cancel: []
}>()

const { t } = useI18n()
const inputValue = ref('')
const inputRef = ref<HTMLInputElement | null>(null)
const cancelRef = ref<HTMLButtonElement | null>(null)

const canConfirm = computed(
  () => !props.busy && !(props.inputLabel && props.inputRequired && !inputValue.value.trim()),
)

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  event.preventDefault()
  cancel()
}

// While the action is in flight it can no longer be called off, so closing
// the dialog would wrongly suggest 取消 stopped it.
function cancel() {
  if (props.busy) return
  emit('cancel')
}

function submit() {
  if (!canConfirm.value) return
  emit('confirm', inputValue.value.trim())
}

watch(
  () => props.open,
  async (isOpen) => {
    if (isOpen) {
      inputValue.value = ''
      window.addEventListener('keydown', onKeydown)
      await nextTick()
      // Focus the field to fill in; otherwise the safe choice, so Enter never confirms by accident.
      if (props.inputLabel) inputRef.value?.focus()
      else cancelRef.value?.focus()
    } else {
      window.removeEventListener('keydown', onKeydown)
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="dlg-backdrop" data-backdrop @click.self="cancel">
      <div class="dlg" role="dialog" aria-modal="true" aria-labelledby="dlg-title" aria-describedby="dlg-msg">
        <h2 id="dlg-title" class="dlg-h">{{ title }}</h2>
        <p id="dlg-msg" class="dlg-msg">{{ message }}</p>

        <form @submit.prevent="submit">
          <div v-if="inputLabel" class="dlg-field">
            <label for="dlg-input">{{ inputLabel }}</label>
            <input
              id="dlg-input"
              ref="inputRef"
              v-model="inputValue"
              class="input"
              type="text"
              autocomplete="off"
            />
          </div>

          <div class="dlg-f">
            <button ref="cancelRef" type="button" class="btn" data-cancel :disabled="busy" @click="cancel">
              {{ cancelLabel ?? t('common.cancel') }}
            </button>
            <button
              type="submit"
              :class="['btn', danger ? 'danger solid' : 'primary']"
              data-confirm
              :disabled="!canConfirm"
            >
              {{ confirmLabel }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>
