export type Locale = 'zh-CN' | 'en-US'

/** What every `src/i18n/<area>.ts` exports as its default. */
export type AreaMessages = Record<Locale, Record<string, string>>
