import { describe, expect, it } from 'vitest'
import { tableFromResult } from './result-table'

describe('tableFromResult', () => {
  it('turns an array of objects into columns and rows', () => {
    const rows = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]
    expect(tableFromResult(rows)).toEqual({ columns: ['id', 'name'], rows })
  })

  it('takes columns from the first 10 rows, in first-seen order', () => {
    const rows = Array.from({ length: 12 }, (_, i) => (i === 11 ? { late: 1 } : i === 1 ? { b: 1, a: 1 } : { a: i }))
    expect(tableFromResult(rows)?.columns).toEqual(['a', 'b'])
  })

  it('returns null for anything that is not a non-empty array of plain objects', () => {
    for (const value of [[1, 2], 'text', [], 42, null, undefined, { a: 1 }, [{ a: 1 }, 'x'], [{ a: 1 }, null], [[1]], [{}]]) {
      expect(tableFromResult(value)).toBeNull()
    }
  })

  it('handles 5,000 rows', () => {
    const rows = Array.from({ length: 5_000 }, (_, i) => ({ id: i }))
    const table = tableFromResult(rows)
    expect(table?.rows).toHaveLength(5_000)
    expect(table?.columns).toEqual(['id'])
  })
})
