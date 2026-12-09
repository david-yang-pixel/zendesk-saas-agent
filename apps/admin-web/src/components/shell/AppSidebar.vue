<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from '../../composables/useI18n'
import type { AgentDesiredState, IconName } from '../../types'
import AppIcon from '../AppIcon.vue'
import RunStateControl from './RunStateControl.vue'
import UserMenu from './UserMenu.vue'

const props = defineProps<{
  username: string
  /** Pixel width to render at. */
  width: number
  /** Only the icons show (the 56px rail). */
  iconRail: boolean
  /** Slides in over the page instead of sitting beside it. */
  drawer: boolean
  drawerOpen: boolean
  /** Whether the right edge can be dragged. */
  resizable: boolean
}>()

const emit = defineEmits<{
  'resize-start': [event: PointerEvent]
  toggle: []
  'sign-out': []
}>()

const { t } = useI18n()
const run = ref<InstanceType<typeof RunStateControl> | null>(null)

const items = computed<Array<{ label: string; path: string; icon: IconName }>>(() => [
  { label: t('shell.nav.tickets'), path: '/tickets', icon: 'inbox' },
  { label: t('shell.nav.model'), path: '/model', icon: 'cpu' },
  { label: t('shell.nav.skills'), path: '/skills', icon: 'book' },
  { label: t('shell.nav.rules'), path: '/rules', icon: 'shield' },
  { label: t('shell.nav.tools'), path: '/tools', icon: 'plug' },
])

defineExpose({ requestRunState: (state: AgentDesiredState) => run.value?.requestChange(state) })
</script>

<template>
  <aside
    :class="['side', { 'icon-rail': iconRail, drawer, open: drawerOpen }]"
    :style="{ width: `${props.width}px` }"
  >
    <div class="brand">
      <span class="brand-mark">Z</span>
      <span class="brand-name">{{ t('shell.brand.name') }}</span>
    </div>

    <RunStateControl ref="run" :compact="iconRail" />

    <nav class="nav" :aria-label="t('shell.nav.label')">
      <RouterLink
        v-for="item in items"
        :key="item.path"
        :to="item.path"
        active-class="on"
        :data-nav="item.path.slice(1)"
        :title="iconRail ? item.label : undefined"
      >
        <AppIcon :name="item.icon" :size="16" />
        <span class="lbl">{{ item.label }}</span>
      </RouterLink>
    </nav>

    <UserMenu :username="username" :compact="iconRail" @sign-out="emit('sign-out')" />

    <div
      v-if="resizable"
      class="side-handle"
      data-sidebar-handle
      role="separator"
      aria-orientation="vertical"
      :title="t('shell.sidebar.resize')"
      @pointerdown="emit('resize-start', $event)"
      @dblclick="emit('toggle')"
    />
  </aside>
</template>

<style scoped>
/* The drag handle is a real element (the shared .side::after cannot take pointer events itself). */
.side::after { display: none; }
.side-handle { position: absolute; top: 0; right: -3px; bottom: 0; width: 6px; z-index: 5; cursor: col-resize; touch-action: none; }
.side-handle:hover { background: var(--line); }
.brand-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.icon-rail { padding-left: 8px; padding-right: 8px; }
.icon-rail .brand { justify-content: center; padding-left: 0; padding-right: 0; }
.icon-rail .brand-name,
.icon-rail .lbl { display: none; }
.icon-rail .nav a { justify-content: center; padding-left: 0; padding-right: 0; }

.drawer {
  position: fixed;
  z-index: 90;
  top: 0;
  bottom: 0;
  left: 0;
  transform: translateX(-100%);
  visibility: hidden;
  transition: transform 0.15s ease, visibility 0.15s;
}
.drawer.open { transform: none; visibility: visible; box-shadow: var(--shadow-pop); }
</style>
