<script setup lang="ts">
import { useI18n } from '../composables/useI18n'

const { t } = useI18n()
</script>

<template>
  <section data-page="tools">
    <h1>{{ t('nav.tools') }}</h1>
  </section>
</template>
