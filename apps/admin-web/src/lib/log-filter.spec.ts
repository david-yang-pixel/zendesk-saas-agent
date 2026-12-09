import { describe, expect, it } from 'vitest'
import { filterLogLines, logLineLevel, matchesTicket } from './log-filter'

describe('logLineLevel', () => {
  it('classifies errors, warnings and the rest', () => {
    expect(logLineLevel('12:00 ERROR something broke')).toBe('error')
    expect(logLineLevel('unhandled Exception in loop')).toBe('error')
    expect(logLineLevel('Traceback (most recent call last)')).toBe('error')
    expect(logLineLevel('WARN slow response')).toBe('warn')
    expect(logLineLevel('retry warn: 2 left')).toBe('warn')
    expect(logLineLevel('processed ticket #42')).toBe('info')
  })

  it('lets an error win over a warning on the same line', () => {
    expect(logLineLevel('WARN then ERROR')).toBe('error')
  })
})

describe('matchesTicket', () => {
  it('does not let #42 match #421', () => {
    expect(matchesTicket('12:00 processing ticket #421 now', 42, null)).toBe(false)
  })

  it('matches case-insensitively, including at the end of the line and before punctuation', () => {
    expect(matchesTicket('12:00 Ticket #42: started', 42, null)).toBe(true)
    expect(matchesTicket('done with TICKET #42', 42, null)).toBe(true)
  })

  it('matches a line that holds the job id', () => {
    expect(matchesTicket('lease renewed for job-abc', 42, 'job-abc')).toBe(true)
    expect(matchesTicket('lease renewed for job-abc', 42, null)).toBe(false)
    expect(matchesTicket('anything', 42, '')).toBe(false)
  })
})

describe('filterLogLines', () => {
  const lines = [
    'ticket #42 started',
    'WARN ticket #42 slow',
    'ERROR ticket #42 failed',
    'ticket #421 started',
    'job-9 finished',
  ]
  const all = { ticketId: null, jobId: null, keyword: '', level: 'all' as const }

  it('returns everything with no filters', () => {
    expect(filterLogLines(lines, all)).toEqual(lines)
  })

  it('filters by ticket or job id', () => {
    expect(filterLogLines(lines, { ...all, ticketId: 42 })).toEqual(lines.slice(0, 3))
    expect(filterLogLines(lines, { ...all, ticketId: 42, jobId: 'job-9' })).toEqual([...lines.slice(0, 3), 'job-9 finished'])
  })

  it('filters by keyword without regard to case, treating it as plain text', () => {
    expect(filterLogLines(lines, { ...all, keyword: 'SLOW' })).toEqual(['WARN ticket #42 slow'])
    expect(filterLogLines(lines, { ...all, keyword: '.*' })).toEqual([])
  })

  it('keeps both warnings and errors at the warn level, only errors at the error level', () => {
    expect(filterLogLines(lines, { ...all, level: 'warn' })).toEqual(lines.slice(1, 3))
    expect(filterLogLines(lines, { ...all, level: 'error' })).toEqual([lines[2]])
  })
})
