import { describe, expect, it } from 'vitest'
import { fill } from './interpolate'

describe('fill', () => {
  it('replaces a known placeholder, numbers included', () => {
    expect(fill('Hello {name}, {count} left', { name: 'Ann', count: 3 })).toBe('Hello Ann, 3 left')
  })

  it('leaves an unknown placeholder as written', () => {
    expect(fill('Hello {who}', { name: 'Ann' })).toBe('Hello {who}')
  })

  it('does not expand a placeholder that appears inside a value', () => {
    expect(fill('{a} / {b}', { a: '{b}', b: 'x' })).toBe('{b} / x')
  })

  it('does not read inherited properties: {toString} with no such key stays as written', () => {
    expect(fill('{toString} and {constructor}', {})).toBe('{toString} and {constructor}')
  })
})
