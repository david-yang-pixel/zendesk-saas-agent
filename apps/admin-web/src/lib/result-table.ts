const COLUMN_SAMPLE_ROWS = 10

export interface ResultTable {
  columns: string[]
  rows: Record<string, unknown>[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * A tool result as a table (spec 6.1.4): only a non-empty array whose every item is a
 * plain object. Columns are the keys of the first 10 rows in first-seen order.
 */
export function tableFromResult(result: unknown): ResultTable | null {
  if (!Array.isArray(result) || result.length === 0) return null
  if (!result.every(isPlainObject)) return null
  const columns: string[] = []
  const seen = new Set<string>()
  for (const row of result.slice(0, COLUMN_SAMPLE_ROWS)) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key)
        columns.push(key)
      }
    }
  }
  if (columns.length === 0) return null
  return { columns, rows: result as Record<string, unknown>[] }
}
