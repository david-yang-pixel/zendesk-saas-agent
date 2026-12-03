<script setup lang="ts">
import AppIcon from './AppIcon.vue'
import type { MetricCard as MetricCardData } from '../types'

defineProps<{ metric: MetricCardData }>()
</script>

<template>
  <article class="metric-tile" data-testid="metric-card">
    <div class="metric-tile__head">
      <span class="metric-tile__label">{{ metric.label }}</span>
      <span class="metric-tile__icon" :class="`metric-tile__icon--${metric.accent}`">
        <AppIcon :name="metric.icon" :size="15" />
      </span>
    </div>
    <div class="metric-tile__value-row">
      <strong class="metric-tile__value tabular">{{ metric.value }}</strong>
      <span v-if="metric.trend" class="metric-tile__trend" :class="`trend--${metric.trendTone ?? 'neutral'}`">
        <AppIcon v-if="metric.trendTone === 'success'" name="arrow-up" :size="11" />
        {{ metric.trend }}
      </span>
    </div>
    <p class="metric-tile__detail">{{ metric.detail }}</p>
  </article>
</template>

<style scoped>
.metric-tile {
  padding: 16px 18px;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.metric-tile__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.metric-tile__label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-secondary);
}

.metric-tile__icon {
  width: 26px;
  height: 26px;
  border-radius: var(--radius-sm);
  display: grid;
  place-items: center;
  background: var(--bg-subtle);
  color: var(--ink-secondary);
}

.metric-tile__icon--blue {
  background: var(--status-info-soft);
  color: var(--status-info);
}

.metric-tile__icon--green {
  background: var(--status-success-soft);
  color: var(--status-success);
}

.metric-tile__icon--amber {
  background: var(--status-warning-soft);
  color: var(--status-warning);
}

.metric-tile__icon--violet {
  background: var(--accent-soft);
  color: var(--accent);
}

.metric-tile__value-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.metric-tile__value {
  font-size: 28px;
  font-weight: 700;
  letter-spacing: -0.03em;
  line-height: 1.1;
  color: var(--ink-primary);
}

.metric-tile__trend {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 600;
}

.trend--success {
  background: var(--status-success-soft);
  color: var(--status-success);
}

.trend--warning {
  background: var(--status-warning-soft);
  color: var(--status-warning);
}

.trend--danger {
  background: var(--status-danger-soft);
  color: var(--status-danger);
}

.trend--neutral {
  background: var(--bg-subtle);
  color: var(--ink-muted);
}

.metric-tile__detail {
  margin: 0;
  font-size: 12px;
  color: var(--ink-muted);
}
</style>
