import {
  formatDateTime,
  formatDurationLong,
  formatDurationShort,
  formatListTime,
  formatWait,
} from './format'

// Built from local date parts so the tests do not depend on the machine's time zone.
const local = (month: number, day: number, hour = 0, minute = 0, second = 0) =>
  new Date(2026, month - 1, day, hour, minute, second)

describe('formatListTime', () => {
  const now = local(12, 9, 15, 0)

  it('shows HH:mm for today', () => {
    expect(formatListTime(local(12, 9, 9, 42).toISOString(), now, 'zh-CN')).toBe('09:42')
  })

  it('shows 昨天 / Yesterday for the previous calendar day', () => {
    const iso = local(12, 8, 23, 59).toISOString()
    expect(formatListTime(iso, now, 'zh-CN')).toBe('昨天')
    expect(formatListTime(iso, now, 'en-US')).toBe('Yesterday')
  })

  it('shows MM-DD for anything older', () => {
    expect(formatListTime(local(12, 7, 10, 0).toISOString(), now, 'zh-CN')).toBe('12-07')
  })

  it('shows nothing for an unparsable timestamp', () => {
    expect(formatListTime('not-a-date', now, 'zh-CN')).toBe('')
  })
})

describe('formatDateTime', () => {
  it('formats MM-DD HH:mm, with optional seconds', () => {
    const iso = local(12, 9, 9, 5, 7).toISOString()
    expect(formatDateTime(iso)).toBe('12-09 09:05')
    expect(formatDateTime(iso, true)).toBe('12-09 09:05:07')
  })

  it('shows a dash when there is no time', () => {
    expect(formatDateTime(null)).toBe('—')
    expect(formatDateTime('not-a-date')).toBe('—')
  })
})

describe('formatDurationShort', () => {
  it('formats seconds with one decimal and minutes as m s', () => {
    expect(formatDurationShort(1800)).toBe('1.8s')
    expect(formatDurationShort(25000)).toBe('25.0s')
    expect(formatDurationShort(125000)).toBe('2m 5s')
  })

  it('does not print 60.0s', () => {
    expect(formatDurationShort(59990)).toBe('1m 0s')
  })

  it('is empty without data', () => {
    expect(formatDurationShort(null)).toBe('')
  })
})

describe('formatDurationLong', () => {
  it('formats in Chinese and English', () => {
    expect(formatDurationLong(25000, 'zh-CN')).toBe('25 秒')
    expect(formatDurationLong(125000, 'zh-CN')).toBe('2 分 5 秒')
    expect(formatDurationLong(25000, 'en-US')).toBe('25 s')
    expect(formatDurationLong(125000, 'en-US')).toBe('2 min 5 s')
  })

  it('is empty without data', () => {
    expect(formatDurationLong(null, 'zh-CN')).toBe('')
  })
})

describe('formatWait', () => {
  it('uses the largest unit, rounded down', () => {
    expect(formatWait(59, 'zh-CN')).toBe('59 秒')
    expect(formatWait(540, 'zh-CN')).toBe('9 分钟')
    expect(formatWait(3 * 3600 + 1800, 'zh-CN')).toBe('3 小时')
    expect(formatWait(2 * 86400 + 5000, 'zh-CN')).toBe('2 天')
    expect(formatWait(540, 'en-US')).toBe('9 min')
  })
})
