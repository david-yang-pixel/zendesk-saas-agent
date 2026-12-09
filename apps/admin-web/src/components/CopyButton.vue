<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from '../composables/useI18n'
import { useToast } from '../composables/useToast'

const props = defineProps<{ text: string }>()

const COPIED_MS = 1500
const { t } = useI18n()
const { show } = useToast()
const copied = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined

async function copy() {
  try {
    await navigator.clipboard.writeText(props.text)
  } catch {
    show(t('common.copy_failed'), 'fail')
    return
  }
  copied.value = true
  clearTimeout(timer)
  timer = setTimeout(() => { copied.value = false }, COPIED_MS)
}

onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <button type="button" class="link-btn" @click="copy">
    {{ copied ? t('common.copied') : t('common.copy') }}
  </button>
</template>
