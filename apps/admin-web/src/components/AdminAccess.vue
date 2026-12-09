<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AdminApiClient, AdminSession } from '../api/client'
import AppIcon from './AppIcon.vue'
import { useI18n } from '../composables/useI18n'
import { useTheme } from '../composables/useTheme'

const props = defineProps<{
  api: AdminApiClient
  session?: AdminSession | null
  notice?: string
}>()

const emit = defineEmits<{
  authenticated: [session: AdminSession]
  passwordChanged: []
}>()

const { locale, setLocale, t } = useI18n()
const { isDark, toggleTheme } = useTheme()

const username = ref('admin')
const password = ref('')
const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const busy = ref(false)
const errorMessage = ref('')
const changingPassword = computed(() => Boolean(props.session?.forcePasswordChange))

async function submitLogin() {
  busy.value = true
  errorMessage.value = ''
  try {
    const session = await props.api.login({ username: username.value, password: password.value })
    password.value = ''
    emit('authenticated', session)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登录失败，请稍后重试。'
    password.value = ''
  } finally {
    busy.value = false
  }
}

async function submitPasswordChange() {
  errorMessage.value = ''
  if (newPassword.value !== confirmPassword.value) {
    errorMessage.value = '两次输入的新密码不一致。'
    return
  }
  busy.value = true
  try {
    await props.api.changePassword({ currentPassword: currentPassword.value, newPassword: newPassword.value })
    currentPassword.value = ''
    newPassword.value = ''
    confirmPassword.value = ''
    emit('passwordChanged')
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '密码修改失败，请稍后重试。'
    currentPassword.value = ''
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="access-layout">
    <!-- Left Architectural Brand Panel -->
    <section class="access-showcase" aria-hidden="true">
      <div class="showcase-grid" />
      <div class="showcase-inner">
        <div class="showcase-brand">
          <div class="showcase-mark">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <path d="M5 7h14L5 17h14" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
              <circle cx="19" cy="7" r="2" fill="#88E6D6" />
            </svg>
          </div>
          <div>
            <div class="showcase-name">{{ t('shell.brand.name') }}</div>
            <div class="showcase-caption">{{ t('auth.brand_caption') }}</div>
          </div>
        </div>

        <div class="showcase-copy">
          <h2>{{ t('auth.side_headline') }}</h2>
          <p>{{ t('auth.side_desc') }}</p>
          <ul class="showcase-list">
            <li><AppIcon name="msg" :size="15" /><span>{{ t('auth.side_item_1') }}</span></li>
            <li><AppIcon name="shield" :size="15" /><span>{{ t('auth.side_item_2') }}</span></li>
            <li><AppIcon name="server" :size="15" /><span>{{ t('auth.side_item_3') }}</span></li>
          </ul>
        </div>

        <div class="showcase-foot">
          <span class="mono">Dify SaaS Support Operations</span>
        </div>
      </div>
    </section>

    <!-- Right Sign-in Surface -->
    <section class="access-main" aria-labelledby="access-title">
      <div class="access-toolbar">
        <div class="segmented-pill" role="group" aria-label="Language Selector">
          <button
            type="button"
            :class="['segmented-pill__btn', { active: locale === 'zh-CN' }]"
            @click="setLocale('zh-CN')"
          >
            {{ t('shell.lang.zh') }}
          </button>
          <button
            type="button"
            :class="['segmented-pill__btn', { active: locale === 'en-US' }]"
            @click="setLocale('en-US')"
          >
            {{ t('shell.lang.en') }}
          </button>
        </div>
        <button
          type="button"
          class="theme-btn"
          :title="isDark ? t('shell.theme.light') : t('shell.theme.dark')"
          :aria-label="isDark ? t('shell.theme.light') : t('shell.theme.dark')"
          @click="toggleTheme"
        >
          <AppIcon :name="isDark ? 'sun' : 'moon'" :size="15" />
        </button>
      </div>

      <div class="access-box">
        <div class="mobile-brand">
          <div class="brand-mark">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M5 7h14L5 17h14" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
              <circle cx="19" cy="7" r="2" fill="#88E6D6" />
            </svg>
          </div>
          <span>{{ t('shell.brand.name') }}</span>
        </div>

        <template v-if="changingPassword">
          <h1 id="access-title">{{ t('auth.password_title') }}</h1>
          <p class="access-desc">{{ t('auth.password_desc') }}</p>

          <form class="access-form" @submit.prevent="submitPasswordChange">
            <div class="field-group">
              <label class="field-label" for="auth-cur-pwd">{{ t('auth.current_password') }}</label>
              <input
                id="auth-cur-pwd"
                v-model="currentPassword"
                type="password"
                class="field-input"
                autocomplete="current-password"
                required
                maxlength="256"
              />
            </div>
            <div class="field-group">
              <label class="field-label" for="auth-new-pwd">{{ t('auth.new_password') }}</label>
              <input
                id="auth-new-pwd"
                v-model="newPassword"
                type="password"
                class="field-input"
                autocomplete="new-password"
                required
                minlength="12"
                maxlength="256"
              />
            </div>
            <div class="field-group">
              <label class="field-label" for="auth-cfm-pwd">{{ t('auth.confirm_password') }}</label>
              <input
                id="auth-cfm-pwd"
                v-model="confirmPassword"
                type="password"
                class="field-input"
                autocomplete="new-password"
                required
                minlength="12"
                maxlength="256"
              />
            </div>

            <div v-if="errorMessage" class="alert-strip alert-strip--danger" role="alert">
              <AppIcon name="x" :size="15" class="alert-strip__icon" />
              <span>{{ errorMessage }}</span>
            </div>

            <button class="btn btn--primary access-submit" type="submit" :disabled="busy">
              {{ busy ? t('auth.submitting_password') : t('auth.submit_password') }}
            </button>
          </form>
        </template>

        <template v-else>
          <h1 id="access-title">{{ t('auth.sign_in_title') }}</h1>
          <p class="access-desc">{{ t('auth.sign_in_desc') }}</p>

          <div v-if="notice" class="alert-strip alert-strip--success access-notice" role="status">
            <AppIcon name="check" :size="15" class="alert-strip__icon" />
            <span>{{ notice }}</span>
          </div>

          <form class="access-form" @submit.prevent="submitLogin">
            <div class="field-group">
              <label class="field-label" for="auth-user">{{ t('auth.username') }}</label>
              <input
                id="auth-user"
                v-model="username"
                type="text"
                class="field-input"
                autocomplete="username"
                required
                maxlength="128"
                autofocus
              />
            </div>
            <div class="field-group">
              <label class="field-label" for="auth-pass">{{ t('auth.password') }}</label>
              <input
                id="auth-pass"
                v-model="password"
                type="password"
                class="field-input"
                autocomplete="current-password"
                required
                maxlength="256"
              />
            </div>

            <div v-if="errorMessage" class="alert-strip alert-strip--danger" role="alert">
              <AppIcon name="x" :size="15" class="alert-strip__icon" />
              <span>{{ errorMessage }}</span>
            </div>

            <button class="btn btn--primary access-submit" type="submit" :disabled="busy">
              {{ busy ? t('auth.submitting_login') : t('auth.submit_login') }}
            </button>
          </form>
        </template>

        <p class="access-security">
          <AppIcon name="shield" :size="13" />
          <span>{{ t('auth.security_note') }}</span>
        </p>
      </div>
    </section>
  </main>
</template>

<style scoped>
.access-layout {
  min-height: 100vh;
  display: grid;
  grid-template-columns: minmax(360px, 44%) 1fr;
  background: var(--bg-surface);
  color: var(--ink-primary);
}

.access-showcase {
  position: relative;
  overflow: hidden;
  background: #171a2b;
  color: #eef0ff;
  display: flex;
  flex-direction: column;
  padding: 40px 44px;
}

.showcase-grid {
  position: absolute;
  inset: 0;
  background-image: radial-gradient(rgba(165, 180, 252, 0.18) 1px, transparent 1px);
  background-size: 24px 24px;
  mask-image: radial-gradient(circle at 25% 25%, black 35%, transparent 88%);
  pointer-events: none;
}

.showcase-inner {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  height: 100%;
  max-width: 420px;
}

.showcase-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}

.showcase-mark {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: #4353ff;
  border: 1px solid rgba(165, 180, 252, 0.35);
  color: #ffffff;
  display: grid;
  place-items: center;
  box-shadow: 0 6px 20px rgba(67, 83, 255, 0.35);
}

.showcase-name {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.showcase-caption {
  font-size: 12px;
  color: rgba(238, 240, 255, 0.65);
}

.showcase-copy h2 {
  margin: 0 0 12px;
  font-size: 28px;
  font-weight: 650;
  letter-spacing: -0.025em;
  line-height: 1.25;
  color: #ffffff;
}

.showcase-copy p {
  margin: 0 0 28px;
  font-size: 14px;
  line-height: 1.65;
  color: rgba(238, 240, 255, 0.76);
}

.showcase-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.showcase-list li {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
  color: rgba(238, 240, 255, 0.92);
}

.showcase-list li :deep(.app-icon) {
  color: #93a3ff;
  flex-shrink: 0;
}

.showcase-foot {
  font-size: 12px;
  color: rgba(238, 240, 255, 0.48);
}

.access-main {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 32px 24px;
  background: var(--bg-surface);
}

.access-toolbar {
  position: absolute;
  top: 20px;
  right: 24px;
  display: flex;
  align-items: center;
  gap: 8px;
}

.access-box {
  width: min(380px, 100%);
}

.mobile-brand {
  display: none;
  align-items: center;
  gap: 10px;
  margin-bottom: 24px;
  font-size: 15px;
  font-weight: 700;
  color: var(--ink-primary);
}

.access-box h1 {
  margin: 0 0 6px;
  font-size: 24px;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--ink-primary);
}

.access-desc {
  margin: 0 0 24px;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--ink-secondary);
}

.access-notice {
  margin-bottom: 18px;
}

.access-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.access-form .field-input {
  height: 40px;
}

.access-submit {
  width: 100%;
  height: 40px;
  margin-top: 4px;
  font-weight: 600;
}

.access-security {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin: 24px 0 0;
  font-size: 12px;
  color: var(--ink-muted);
}

@media (max-width: 900px) {
  .access-layout {
    grid-template-columns: 1fr;
  }

  .access-showcase {
    display: none;
  }

  .mobile-brand {
    display: flex;
  }
}
</style>
