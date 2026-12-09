<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from '../../composables/useI18n'
import { useTheme } from '../../composables/useTheme'
import AppIcon from '../AppIcon.vue'

const props = withDefaults(defineProps<{ username: string; compact?: boolean }>(), { compact: false })
const emit = defineEmits<{ 'sign-out': [] }>()

const { locale, setLocale, t } = useI18n()
const { isDark, setTheme } = useTheme()

const root = ref<HTMLElement | null>(null)
const open = ref(false)
const initial = computed(() => props.username.slice(0, 1).toUpperCase())

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') open.value = false
}
function onPointerDownOutside(event: Event) {
  if (root.value && event.target instanceof Node && !root.value.contains(event.target)) open.value = false
}

watch(open, (isOpen) => {
  if (isOpen) {
    window.addEventListener('keydown', onKeydown)
    document.addEventListener('pointerdown', onPointerDownOutside)
  } else {
    window.removeEventListener('keydown', onKeydown)
    document.removeEventListener('pointerdown', onPointerDownOutside)
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('pointerdown', onPointerDownOutside)
})

function signOut() {
  open.value = false
  emit('sign-out')
}
</script>

<template>
  <div ref="root" :class="['user', { compact }]">
    <div v-if="open" class="user-pop" role="menu" data-user-menu>
      <div class="user-row">
        <span>{{ t('shell.menu.language') }}</span>
        <div class="seg" role="radiogroup" :aria-label="t('shell.menu.language')">
          <button type="button" role="radio" :aria-checked="locale === 'zh-CN'" :class="{ on: locale === 'zh-CN' }" @click="setLocale('zh-CN')">
            {{ t('shell.lang.zh') }}
          </button>
          <button type="button" role="radio" :aria-checked="locale === 'en-US'" :class="{ on: locale === 'en-US' }" @click="setLocale('en-US')">
            {{ t('shell.lang.en') }}
          </button>
        </div>
      </div>
      <div class="user-row">
        <span>{{ t('shell.menu.appearance') }}</span>
        <div class="seg" role="radiogroup" :aria-label="t('shell.menu.appearance')">
          <button type="button" role="radio" :aria-checked="!isDark" :class="{ on: !isDark }" @click="setTheme('light')">
            {{ t('shell.theme.option_light') }}
          </button>
          <button type="button" role="radio" :aria-checked="isDark" :class="{ on: isDark }" @click="setTheme('dark')">
            {{ t('shell.theme.option_dark') }}
          </button>
        </div>
      </div>
      <div class="divider" />
      <button type="button" role="menuitem" class="user-out" data-sign-out @click="signOut">
        <AppIcon name="logout" :size="14" />
        {{ t('shell.user.logout') }}
      </button>
    </div>

    <button
      type="button"
      class="user-btn"
      data-user-trigger
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-label="`${t('shell.user.menu')}: ${username}`"
      :title="compact ? username : undefined"
      @click="open = !open"
    >
      <span class="avatar">{{ initial }}</span>
      <span class="user-name">{{ username }}</span>
      <AppIcon name="down" :size="14" class="caret" />
    </button>
  </div>
</template>

<style scoped>
.user { position: relative; margin-top: auto; }
.user-btn { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; border-radius: 6px; color: var(--text-2); font-size: 12.5px; text-align: left; }
.user-btn:hover { background: var(--hover); }
.user-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.user-btn .caret { margin-left: auto; color: var(--muted); transform: rotate(180deg); }
.user.compact .user-btn { justify-content: center; padding: 6px 0; }
.user.compact .user-name,
.user.compact .caret { display: none; }

.user-pop {
  position: absolute;
  z-index: 60;
  bottom: calc(100% + 4px);
  left: 0;
  width: 232px;
  max-width: calc(100vw - 24px);
  padding: 6px;
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
}
.user-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 4px 6px; font-size: 12.5px; color: var(--text-2); }
.user-row .seg { margin: 0; flex: none; }
.user-row .seg > * { padding: 3px 10px; }
.divider { margin: 6px 0; }
.user-out { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 6px; border-radius: 6px; font-size: 12.5px; color: var(--text); text-align: left; }
.user-out:hover { background: var(--hover); }
</style>
