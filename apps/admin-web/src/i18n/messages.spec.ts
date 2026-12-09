import auth from './auth'
import common from './common'
import model from './model'
import rules from './rules'
import shell from './shell'
import skills from './skills'
import tickets from './tickets'
import tools from './tools'
import type { AreaMessages } from './types'
import { useI18n } from '../composables/useI18n'

const areas: Record<string, AreaMessages> = { common, shell, tickets, model, skills, rules, tools, auth }

describe('locale files', () => {
  it.each(Object.entries(areas))('%s has the same keys in both languages, all under its own prefix', (name, messages) => {
    const zh = Object.keys(messages['zh-CN']).sort()
    const en = Object.keys(messages['en-US']).sort()
    expect(en).toEqual(zh)
    for (const key of zh) expect(key.startsWith(`${name}.`)).toBe(true)
  })

  it('has no empty translations', () => {
    for (const messages of Object.values(areas)) {
      for (const dictionary of Object.values(messages)) {
        for (const text of Object.values(dictionary)) expect(text.trim()).not.toBe('')
      }
    }
  })
})

describe('every literal t(\'key\') in the app resolves', () => {
  const sources = import.meta.glob(['../**/*.vue', '../**/*.ts', '!../**/*.spec.ts'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>
  const known = new Set(Object.values(areas).flatMap((messages) => Object.keys(messages['zh-CN'])))

  it('finds the keys it should', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(5)
  })

  it.each(Object.entries(sources))('%s', (_file, source) => {
    const used = [...source.matchAll(/\bt\(\s*'([A-Za-z0-9_.]+)'/g)].map((match) => match[1])
    expect(used.filter((key) => !known.has(key))).toEqual([])
  })
})

describe('useI18n', () => {
  it('translates, switches language and falls back to the key', () => {
    const { t, setLocale } = useI18n()
    setLocale('en-US')
    expect(t('common.cancel')).toBe('Cancel')
    setLocale('zh-CN')
    expect(t('common.cancel')).toBe('取消')
    expect(t('no.such.key')).toBe('no.such.key')
    expect(t('no.such.key', 'fallback')).toBe('fallback')
  })
})
