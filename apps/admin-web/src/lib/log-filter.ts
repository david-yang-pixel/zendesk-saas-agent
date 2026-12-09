export type LogLevel = 'error' | 'warn' | 'info'
export type LevelFilter = 'all' | 'warn' | 'error'

// The wording is the spec's (6.1.4), including its case rules.
const ERROR_LINE = /ERROR|error|Exception|Traceback|Failed/
const WARN_LINE = /WARN|warn/

export function logLineLevel(line: string): LogLevel {
  if (ERROR_LINE.test(line)) return 'error'
  if (WARN_LINE.test(line)) return 'warn'
  return 'info'
}

/**
 * Whether a log line belongs to this ticket (spec 6.1.4): it says `ticket #<id>` (any
 * case) with no digit right after, so #42 does not match #421; or it holds the job id.
 */
export function matchesTicket(line: string, ticketId: number, jobId: string | null): boolean {
  if (jobId && line.includes(jobId)) return true
  return new RegExp(`ticket #${Math.trunc(ticketId)}(?!\\d)`, 'i').test(line)
}

export interface LogFilter {
  ticketId: number | null
  jobId: string | null
  keyword: string
  level: LevelFilter
}

export function filterLogLines(lines: string[], opts: LogFilter): string[] {
  const keyword = opts.keyword.trim().toLowerCase()
  return lines.filter((line) => {
    if (opts.ticketId !== null && !matchesTicket(line, opts.ticketId, opts.jobId)) return false
    if (keyword && !line.toLowerCase().includes(keyword)) return false
    if (opts.level === 'all') return true
    const level = logLineLevel(line)
    return opts.level === 'error' ? level === 'error' : level !== 'info'
  })
}
