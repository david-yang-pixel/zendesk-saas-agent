<script setup lang="ts">
import { computed, inject, onMounted, provide, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import AppIcon from './components/AppIcon.vue'
import AdminAccess from './components/AdminAccess.vue'
import AppSidebar from './components/shell/AppSidebar.vue'
import PausedBanner from './components/shell/PausedBanner.vue'
import ToastHost from './components/ToastHost.vue'
import { ADMIN_API_KEY, createAdminApiClient, type AdminSession } from './api/client'
import { clearAdminConfig } from './composables/useAdminConfig'
import { useI18n } from './composables/useI18n'
import { SIDEBAR_DEFAULT, SIDEBAR_ICON, useSidebarWidth } from './composables/useSidebarWidth'
import { useViewport } from './composables/useViewport'

const props = withDefaults(defineProps<{ skipAuthentication?: boolean }>(), { skipAuthentication: false })
const route = useRoute()
const { t } = useI18n()

const api = inject(ADMIN_API_KEY, createAdminApiClient())
provide(ADMIN_API_KEY, api)
const authState = ref<'loading' | 'signed-out' | 'signed-in'>('loading')
const session = ref<AdminSession | null>(null)
const authNotice = ref('')

// Sidebar (spec 5.2). Below 1280px it is forced into the icon rail without touching the
// stored width; below 820px it becomes a drawer and cannot be dragged.
const { width, collapsed, dragging, onPointerDown, toggle } = useSidebarWidth()
const { below1280, below820 } = useViewport()
const iconRail = computed(() => !below820.value && (below1280.value || collapsed.value))
const sidebarPx = computed(() => (iconRail.value ? SIDEBAR_ICON : below820.value ? SIDEBAR_DEFAULT : width.value))
const resizable = computed(() => !below1280.value)
const drawerOpen = ref(false)
const sidebar = ref<InstanceType<typeof AppSidebar> | null>(null)

watch(
  () => route.path,
  () => {
    drawerOpen.value = false
  },
)
watch(below820, (narrow) => {
  if (!narrow) drawerOpen.value = false
})

function authenticated(value: AdminSession) {
  session.value = value
  authState.value = 'signed-in'
  authNotice.value = ''
}

async function signOut() {
  try {
    await api.logout()
  } finally {
    clearAdminConfig()
    session.value = null
    authState.value = 'signed-out'
    authNotice.value = t('auth.signed_out')
  }
}

function passwordChanged() {
  clearAdminConfig()
  session.value = null
  authState.value = 'signed-out'
  authNotice.value = t('auth.password_updated')
}

onMounted(async () => {
  if (props.skipAuthentication) {
    authenticated({ username: 'test-admin', csrfToken: 'test-csrf', forcePasswordChange: false })
    return
  }
  try {
    authenticated(await api.getSession())
  } catch {
    authState.value = 'signed-out'
  }
})
</script>

<template>
  <main v-if="authState === 'loading'" class="auth-checking" aria-busy="true" :aria-label="t('auth.checking')">
    <AppIcon name="refresh" :size="15" class="spinning" />
    <span>{{ t('auth.checking') }}</span>
  </main>

  <AdminAccess
    v-else-if="authState === 'signed-out' || session?.forcePasswordChange"
    :api="api"
    :session="session"
    :notice="authNotice"
    @authenticated="authenticated"
    @password-changed="passwordChanged"
  />

  <div v-else :class="['app', { dragging }]">
    <div v-if="drawerOpen" class="drawer-backdrop" data-drawer-backdrop aria-hidden="true" @click="drawerOpen = false" />

    <AppSidebar
      ref="sidebar"
      :username="session?.username ?? ''"
      :width="sidebarPx"
      :icon-rail="iconRail"
      :drawer="below820"
      :drawer-open="drawerOpen"
      :resizable="resizable"
      @resize-start="onPointerDown"
      @toggle="toggle"
      @sign-out="signOut"
    />

    <div class="content">
      <header v-if="below820" class="mobile-bar">
        <button type="button" class="btn icon" data-menu-button :aria-label="t('shell.nav.open_menu')" @click="drawerOpen = !drawerOpen">
          <AppIcon name="menu" :size="16" />
        </button>
        <span class="mobile-title">{{ t('shell.brand.name') }}</span>
      </header>
      <PausedBanner @resume="sidebar?.requestRunState('running')" />
      <div class="view">
        <RouterView />
      </div>
    </div>

    <ToastHost />
  </div>
</template>

<style scoped>
.auth-checking {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--muted);
  font-size: 12.5px;
}

.app.dragging { cursor: col-resize; user-select: none; }
.content { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.view { flex: 1; min-width: 0; min-height: 0; display: flex; }

.mobile-bar { flex: none; display: flex; align-items: center; gap: 10px; padding: 8px 12px; border-bottom: 1px solid var(--line); background: var(--panel); }
.mobile-title { font-weight: 600; font-size: 14px; }
.drawer-backdrop { position: fixed; inset: 0; z-index: 80; background: var(--scrim); }
</style>
