<script setup lang="ts">
import type { StatusView } from '../../lib/status'

defineProps<{ view: StatusView }>()
</script>

<template>
  <span :class="['st', view.tone]"><span class="dot"></span>{{ view.label }}</span>
</template>
