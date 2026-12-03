<script setup lang="ts">
import { computed, inject, onMounted, provide, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import AppIcon from './components/AppIcon.vue'
import AdminAccess from './components/AdminAccess.vue'
import { ADMIN_API_KEY, createAdminApiClient, type AdminSession } from './api/client'
import { useI18n } from './composables/useI18n'
import { useTheme } from './composables/useTheme'

const props = withDefaults(defineProps<{ skipAuthentication?: boolean }>(), { skipAuthentication: false })
const route = useRoute()
const { locale, setLocale, t } = useI18n()
const { isDark, toggleTheme } = useTheme()

const localizedNavItems = computed(() => [
  { label: t('nav.runs'), path: '/runs', icon: 'runs' as const },
  { label: t('nav.model'), path: '/model', icon: 'cpu' as const },
  { label: t('nav.rules'), path: '/rules', icon: 'shield' as const },
  { label: t('nav.tools'), path: '/tools', icon: 'server' as const },
])

const currentLabel = computed(() => {
  const p = route.path
  if (p === '/runs') return t('nav.runs')
  if (p === '/model') return t('nav.model')
  if (p === '/rules') return t('nav.rules')
  if (p === '/tools') return t('nav.tools')
  return String(route.meta.label ?? t('nav.runs'))
})

function getStoredSidebarCollapsed(): boolean {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
      return localStorage.getItem('zd_sidebar_collapsed') === 'true'
    }
  } catch {
    // ignore
  }
  return false
}

const isCollapsed = ref(getStoredSidebarCollapsed())
const mobileMenuOpen = ref(false)

function toggleSidebar() {
  isCollapsed.value = !isCollapsed.value
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem('zd_sidebar_collapsed', String(isCollapsed.value))
    }
  } catch {
    // ignore
  }
}

watch(
  () => route.path,
  () => {
    mobileMenuOpen.value = false
  },
)

const api = inject(ADMIN_API_KEY, createAdminApiClient())
provide(ADMIN_API_KEY, api)
const authState = ref<'loading' | 'signed-out' | 'signed-in'>('loading')
const session = ref<AdminSession | null>(null)
const authNotice = ref('')

function authenticated(value: AdminSession) {
  session.value = value
  authState.value = 'signed-in'
  authNotice.value = ''
}

async function signOut() {
  try {
    await api.logout()
  } finally {
    session.value = null
    authState.value = 'signed-out'
    authNotice.value = '已安全退出管理后台。'
  }
}

function passwordChanged() {
  session.value = null
  authState.value = 'signed-out'
  authNotice.value = '密码已更新，请使用新密码重新登录。'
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
    <div class="auth-checking__card">
      <AppIcon name="refresh" :size="15" class="spinning" />
      <span>{{ t('auth.checking') }}</span>
    </div>
  </main>

  <AdminAccess
    v-else-if="authState === 'signed-out' || session?.forcePasswordChange"
    :api="api"
    :session="session"
    :notice="authNotice"
    @authenticated="authenticated"
    @password-changed="passwordChanged"
  />

  <div v-else class="studio-shell">
    <div
      v-if="mobileMenuOpen"
      class="rail-backdrop"
      aria-hidden="true"
      @click="mobileMenuOpen = false"
    />

    <!-- Soft Framed Side Navigation Rail -->
    <aside :class="['side-rail', { collapsed: isCollapsed, 'mobile-open': mobileMenuOpen }]">
      <div class="rail-brand">
        <div class="rail-brand__left">
          <button
            type="button"
            class="brand-mark"
            :title="isCollapsed ? t('nav.expand') : t('brand.name')"
            :aria-label="isCollapsed ? t('nav.expand') : t('brand.name')"
            @click="toggleSidebar"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M5 7h14L5 17h14" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
              <circle cx="19" cy="7" r="2" fill="#A5B4FC" />
            </svg>
          </button>
          <div v-show="!isCollapsed" class="rail-brand__copy">
            <span class="rail-brand__name">{{ t('brand.name') }}</span>
            <span class="rail-brand__sub">{{ t('workspace.title') }}</span>
          </div>
        </div>
      </div>

      <nav class="rail-nav" aria-label="主导航">
        <RouterLink
          v-for="item in localizedNavItems"
          :key="item.path"
          :to="item.path"
          class="rail-nav__item"
          :data-nav="item.path.slice(1)"
          :title="isCollapsed ? item.label : undefined"
        >
          <span class="rail-nav__icon"><AppIcon :name="item.icon" :size="16" /></span>
          <span class="rail-nav__label">{{ item.label }}</span>
        </RouterLink>
      </nav>

      <div class="rail-spacer" />

      <!-- Compact Preferences & Account Dock -->
      <div class="rail-bottom">
        <div v-show="!isCollapsed" class="rail-env-row">
          <span class="env-badge">
            <span class="env-badge__dot" aria-hidden="true" />
            <span>{{ t('workspace.env') }}</span>
          </span>
        </div>

        <div class="rail-prefs">
          <div v-show="!isCollapsed" class="segmented-pill" role="group" aria-label="Language Selector">
            <button
              type="button"
              :class="['segmented-pill__btn', { active: locale === 'zh-CN' }]"
              title="切换至简体中文"
              @click="setLocale('zh-CN')"
            >
              {{ t('lang.zh') }}
            </button>
            <button
              type="button"
              :class="['segmented-pill__btn', { active: locale === 'en-US' }]"
              title="Switch to English"
              @click="setLocale('en-US')"
            >
              {{ t('lang.en') }}
            </button>
          </div>

          <button
            type="button"
            class="theme-btn"
            :title="isDark ? t('theme.light') : t('theme.dark')"
            aria-label="Toggle Theme"
            @click="toggleTheme"
          >
            <AppIcon :name="isDark ? 'sun' : 'moon'" :size="15" />
          </button>
        </div>

        <button
          type="button"
          class="rail-collapse-btn"
          :title="isCollapsed ? t('nav.expand') : t('nav.collapse')"
          :aria-label="isCollapsed ? t('nav.expand') : t('nav.collapse')"
          @click="toggleSidebar"
        >
          <AppIcon name="sidebar" :size="15" />
          <span v-show="!isCollapsed">{{ t('nav.collapse') }}</span>
        </button>

        <div class="rail-account">
          <div class="rail-avatar" :title="session?.username">{{ session?.username?.slice(0, 1).toUpperCase() }}</div>
          <div v-show="!isCollapsed" class="rail-user-copy">
            <strong>{{ session?.username }}</strong>
            <span>{{ t('user.admin') }}</span>
          </div>
          <button
            type="button"
            class="icon-btn"
            :aria-label="t('user.logout')"
            :title="t('user.logout')"
            @click="signOut"
          >
            <AppIcon name="logout" :size="15" />
          </button>
        </div>
      </div>
    </aside>

    <!-- Full-Height Framed Floating Studio Canvas (No Redundant Topbar!) -->
    <div class="studio-frame">
      <header class="mobile-bar">
        <div class="mobile-bar__left">
          <button
            type="button"
            class="icon-btn"
            aria-label="打开导航菜单"
            @click="mobileMenuOpen = !mobileMenuOpen"
          >
            <AppIcon name="menu" :size="17" />
          </button>
          <span>{{ currentLabel }}</span>
        </div>
        <button
          type="button"
          class="theme-btn"
          :title="isDark ? t('theme.light') : t('theme.dark')"
          aria-label="Toggle Theme"
          @click="toggleTheme"
        >
          <AppIcon :name="isDark ? 'sun' : 'moon'" :size="15" />
        </button>
      </header>

      <div class="workspace-viewport">
        <RouterView />
      </div>
    </div>
  </div>
</template>

<style scoped>
.auth-checking {
  min-height: 100vh;
  display: grid;
  place-items: center;
  background: var(--bg-canvas);
  color: var(--ink-secondary);
}

.auth-checking__card {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  box-shadow: var(--shadow-xs);
  font-size: 13px;
}
</style>
