import { computed, ref } from 'vue'
import auth from '../i18n/auth'
import common from '../i18n/common'
import model from '../i18n/model'
import rules from '../i18n/rules'
import shell from '../i18n/shell'
import skills from '../i18n/skills'
import tickets from '../i18n/tickets'
import tools from '../i18n/tools'
import type { AreaMessages, Locale } from '../i18n/types'

export type { Locale }

const STORAGE_KEY = 'zd_admin_lang'

function getInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved === 'zh-CN' || saved === 'en-US') return saved
    if (typeof navigator !== 'undefined' && navigator.language?.startsWith('zh')) return 'zh-CN'
  } catch {
    // fallback
  }
  return 'zh-CN'
}

const currentLocale = ref<Locale>(getInitialLocale())

const areas: AreaMessages[] = [common, shell, tickets, model, skills, rules, tools, auth]

function merge(locale: Locale): Record<string, string> {
  return Object.assign({}, ...areas.map((area) => area[locale]))
}

const dictionaries: Record<Locale, Record<string, string>> = {
  'zh-CN': merge('zh-CN'),
  'en-US': merge('en-US'),
}

export function useI18n() {
  const locale = computed(() => currentLocale.value)

  function setLocale(lang: Locale) {
    currentLocale.value = lang
    try {
      localStorage.setItem(STORAGE_KEY, lang)
      document.documentElement.setAttribute('data-lang', lang)
    } catch {
      // ignore
    }
  }

  function t(key: string, fallback?: string): string {
    return dictionaries[currentLocale.value][key] ?? dictionaries['zh-CN'][key] ?? fallback ?? key
  }

  return {
    locale,
    setLocale,
    t,
  }
}
