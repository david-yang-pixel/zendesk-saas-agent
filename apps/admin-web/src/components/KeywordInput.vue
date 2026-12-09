<script setup lang="ts">
import { ref } from 'vue'
import AppIcon from './AppIcon.vue'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  modelValue: string[]
  placeholder?: string
  removeLabel?: string
}>()

const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()

const draft = ref('')

function add(event: KeyboardEvent) {
  // Enter that confirms a word in an input method (Chinese, Japanese) is not "add".
  if (event.isComposing) return
  event.preventDefault()
  const word = draft.value.trim()
  if (!word) return
  draft.value = ''
  if (props.modelValue.includes(word)) return
  emit('update:modelValue', [...props.modelValue, word])
}

function remove(word: string) {
  emit('update:modelValue', props.modelValue.filter((item) => item !== word))
}
</script>

<template>
  <div class="fi chips">
    <span v-for="word in modelValue" :key="word" class="chip">
      {{ word }}
      <button type="button" class="chip-x" :aria-label="`${removeLabel ?? ''} ${word}`.trim()" @click="remove(word)">
        <AppIcon name="x" :size="12" />
      </button>
    </span>
    <input
      v-model="draft"
      v-bind="$attrs"
      class="kw-input"
      type="text"
      autocomplete="off"
      :placeholder="placeholder"
      @keydown.enter="add"
    />
  </div>
</template>

<style scoped>
.chip-x { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: 3px; color: var(--muted); }
.chip-x:hover { color: var(--text); background: var(--hover); }
.kw-input { min-width: 140px; height: 24px; }
</style>
