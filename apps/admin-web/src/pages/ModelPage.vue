<script setup lang="ts">
import { useI18n } from '../composables/useI18n'

const { t } = useI18n()
</script>

<template>
  <section data-page="model">
    <h1>{{ t('shell.nav.model') }}</h1>
  </section>
</template>
