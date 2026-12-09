<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AdminApiClient, AdminSession } from '../api/client'
import AppIcon from './AppIcon.vue'
import Notice from './Notice.vue'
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
const mismatch = ref(false)
const changingPassword = computed(() => Boolean(props.session?.forcePasswordChange))

async function submitLogin() {
  busy.value = true
  errorMessage.value = ''
  try {
    const session = await props.api.login({ username: username.value, password: password.value })
    password.value = ''
    emit('authenticated', session)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : t('auth.login_failed')
    password.value = ''
  } finally {
    busy.value = false
  }
}

async function submitPasswordChange() {
  errorMessage.value = ''
  mismatch.value = false
  if (newPassword.value !== confirmPassword.value) {
    mismatch.value = true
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
    errorMessage.value = error instanceof Error ? error.message : t('auth.password_failed')
    currentPassword.value = ''
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="access">
    <div class="access-bar">
      <div class="seg" role="radiogroup" :aria-label="t('shell.menu.language')">
        <button type="button" role="radio" :aria-checked="locale === 'zh-CN'" :class="{ on: locale === 'zh-CN' }" @click="setLocale('zh-CN')">
          {{ t('shell.lang.zh') }}
        </button>
        <button type="button" role="radio" :aria-checked="locale === 'en-US'" :class="{ on: locale === 'en-US' }" @click="setLocale('en-US')">
          {{ t('shell.lang.en') }}
        </button>
      </div>
      <button
        type="button"
        class="btn icon"
        :title="isDark ? t('shell.theme.light') : t('shell.theme.dark')"
        :aria-label="isDark ? t('shell.theme.light') : t('shell.theme.dark')"
        @click="toggleTheme"
      >
        <AppIcon :name="isDark ? 'sun' : 'moon'" :size="15" />
      </button>
    </div>

    <section class="access-box" aria-labelledby="access-title">
      <div class="brand">
        <span class="brand-mark">Z</span>
        <span>{{ t('shell.brand.name') }}</span>
      </div>

      <template v-if="changingPassword">
        <h1 id="access-title">{{ t('auth.password_title') }}</h1>
        <p class="desc">{{ t('auth.password_desc') }}</p>

        <form class="access-form" @submit.prevent="submitPasswordChange">
          <div class="field">
            <label for="auth-cur-pwd">{{ t('auth.current_password') }}</label>
            <input
              id="auth-cur-pwd"
              v-model="currentPassword"
              type="password"
              class="input"
              autocomplete="current-password"
              required
              maxlength="256"
            />
          </div>
          <div class="field">
            <label for="auth-new-pwd">{{ t('auth.new_password') }}</label>
            <input
              id="auth-new-pwd"
              v-model="newPassword"
              type="password"
              class="input"
              autocomplete="new-password"
              required
              minlength="12"
              maxlength="256"
              @input="mismatch = false"
            />
          </div>
          <div class="field">
            <label for="auth-cfm-pwd">{{ t('auth.confirm_password') }}</label>
            <input
              id="auth-cfm-pwd"
              v-model="confirmPassword"
              type="password"
              class="input"
              autocomplete="new-password"
              required
              minlength="12"
              maxlength="256"
              :aria-invalid="mismatch"
              aria-describedby="auth-cfm-err"
              @input="mismatch = false"
            />
            <p v-if="mismatch" id="auth-cfm-err" class="field-error" role="alert">{{ t('auth.password_mismatch') }}</p>
          </div>

          <Notice v-if="errorMessage" tone="error">{{ errorMessage }}</Notice>

          <button class="btn primary access-submit" type="submit" :disabled="busy">
            {{ busy ? t('auth.submitting_password') : t('auth.submit_password') }}
          </button>
        </form>
      </template>

      <template v-else>
        <h1 id="access-title">{{ t('auth.sign_in_title') }}</h1>
        <p class="desc">{{ t('auth.sign_in_desc') }}</p>

        <Notice v-if="notice" class="access-notice">{{ notice }}</Notice>

        <form class="access-form" @submit.prevent="submitLogin">
          <div class="field">
            <label for="auth-user">{{ t('auth.username') }}</label>
            <input
              id="auth-user"
              v-model="username"
              type="text"
              class="input"
              autocomplete="username"
              required
              maxlength="128"
              autofocus
            />
          </div>
          <div class="field">
            <label for="auth-pass">{{ t('auth.password') }}</label>
            <input
              id="auth-pass"
              v-model="password"
              type="password"
              class="input"
              autocomplete="current-password"
              required
              maxlength="256"
            />
          </div>

          <Notice v-if="errorMessage" tone="error">{{ errorMessage }}</Notice>

          <button class="btn primary access-submit" type="submit" :disabled="busy">
            {{ busy ? t('auth.submitting_login') : t('auth.submit_login') }}
          </button>
        </form>
      </template>
    </section>
  </main>
</template>

<style scoped>
.access {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px 16px;
  position: relative;
  background: var(--bg);
  color: var(--text);
}
.access-bar { position: absolute; top: 16px; right: 20px; display: flex; align-items: center; gap: 8px; }
.access-bar .seg { margin: 0; }
.access-box { width: min(360px, 100%); }
.access-box .brand { padding: 0 0 22px; font-size: 14px; }
.access-box h1 { font-size: 20px; font-weight: 600; margin-bottom: 6px; }
.desc { color: var(--muted); font-size: 12.5px; line-height: 1.6; margin-bottom: 20px; }
.access-notice { margin-bottom: 16px; }
.access-form { display: flex; flex-direction: column; gap: 14px; }
.access-form .field { margin-bottom: 0; }
.access-form .input { height: 36px; }
.field-error { margin-top: 6px; font-size: 12px; color: var(--red); }
.access-submit { width: 100%; height: 36px; justify-content: center; margin-top: 4px; }
</style>
