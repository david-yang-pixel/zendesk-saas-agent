import type { Locale } from '../composables/useI18n'

const DASH = '—'

const pad = (n: number) => String(n).padStart(2, '0')

function parse(iso: string | null): Date | null {
  if (!iso) return null
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

const monthDay = (d: Date) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate())

/** Ticket list time in browser local time: HH:mm today, 昨天 / Yesterday, otherwise MM-DD. */
export function formatListTime(iso: string, now: Date, locale: Locale): string {
  const date = parse(iso)
  if (!date) return ''
  const daysAgo = Math.round((startOfDay(now).getTime() - startOfDay(date).getTime()) / 86_400_000)
  if (daysAgo === 0) return clock(date)
  if (daysAgo === 1) return locale === 'zh-CN' ? '昨天' : 'Yesterday'
  return monthDay(date)
}

/** `MM-DD HH:mm[:ss]` in browser local time, or a dash when there is no time. */
export function formatDateTime(iso: string | null, withSeconds = false): string {
  const date = parse(iso)
  if (!date) return DASH
  return `${monthDay(date)} ${clock(date)}${withSeconds ? `:${pad(date.getSeconds())}` : ''}`
}

function splitMinutes(ms: number): { minutes: number; seconds: number } {
  const total = Math.round(Math.max(0, ms) / 1000)
  return { minutes: Math.floor(total / 60), seconds: total % 60 }
}

/** Compact duration for the step tree: `1.8s`, `25.0s`, `2m 5s`. */
export function formatDurationShort(ms: number | null): string {
  if (ms === null) return ''
  const tenths = Math.round(Math.max(0, ms) / 100)
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`
  const { minutes, seconds } = splitMinutes(ms)
  return `${minutes}m ${seconds}s`
}

/** Duration for headers: `25 秒`, `2 分 5 秒`, `25 s`, `2 min 5 s`. */
export function formatDurationLong(ms: number | null, locale: Locale): string {
  if (ms === null) return ''
  const { minutes, seconds } = splitMinutes(ms)
  const zh = locale === 'zh-CN'
  if (minutes === 0) return zh ? `${seconds} 秒` : `${seconds} s`
  return zh ? `${minutes} 分 ${seconds} 秒` : `${minutes} min ${seconds} s`
}

/** How long something has waited, in the largest unit, rounded down. */
export function formatWait(seconds: number, locale: Locale): string {
  const total = Math.floor(Math.max(0, seconds))
  const zh = locale === 'zh-CN'
  if (total < 60) return zh ? `${total} 秒` : `${total} s`
  if (total < 3600) return zh ? `${Math.floor(total / 60)} 分钟` : `${Math.floor(total / 60)} min`
  if (total < 86_400) return zh ? `${Math.floor(total / 3600)} 小时` : `${Math.floor(total / 3600)} h`
  return zh ? `${Math.floor(total / 86_400)} 天` : `${Math.floor(total / 86_400)} d`
}
