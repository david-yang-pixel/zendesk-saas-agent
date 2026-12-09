import { describe, expect, it } from 'vitest'
import { paramsFromSchema, schemaParamsState } from './schema-params'

describe('paramsFromSchema', () => {
  it('lists parameters and marks the required ones', () => {
    const params = paramsFromSchema({
      properties: {
        query: { type: 'string', description: 'Search text' },
        limit: { type: 'integer', description: 'Max rows' },
      },
      required: ['query'],
    })
    expect(params).toEqual([
      { name: 'query', type: 'string', required: true, description: 'Search text' },
      { name: 'limit', type: 'integer', required: false, description: 'Max rows' },
    ])
  })

  it('returns nothing for a missing schema or one without properties', () => {
    expect(paramsFromSchema(undefined)).toEqual([])
    expect(paramsFromSchema({})).toEqual([])
    expect(paramsFromSchema({ required: ['x'] })).toEqual([])
  })

  it('gives an empty type and description when the property leaves them out', () => {
    expect(paramsFromSchema({ properties: { id: {} }, required: ['id'] })).toEqual([
      { name: 'id', type: '', required: true, description: '' },
    ])
  })

  it('survives oddly shaped schemas without throwing', () => {
    const odd = {
      properties: { a: null, b: 'string', c: { type: ['string', 'null'], description: 7 }, d: { type: 5 } },
      required: 'a',
    } as unknown as Parameters<typeof paramsFromSchema>[0]
    expect(paramsFromSchema(odd)).toEqual([
      { name: 'a', type: '', required: false, description: '' },
      { name: 'b', type: '', required: false, description: '' },
      { name: 'c', type: 'string | null', required: false, description: '' },
      { name: 'd', type: '', required: false, description: '' },
    ])
    expect(paramsFromSchema({ properties: [1, 2] } as unknown as Parameters<typeof paramsFromSchema>[0])).toEqual([])
    expect(paramsFromSchema('nope' as unknown as Parameters<typeof paramsFromSchema>[0])).toEqual([])
  })
})

describe('schemaParamsState', () => {
  it('is none when there is no schema, or its properties are absent or empty', () => {
    expect(schemaParamsState(undefined)).toBe('none')
    expect(schemaParamsState(null as never)).toBe('none')
    expect(schemaParamsState({})).toBe('none')
    expect(schemaParamsState({ type: 'object' })).toBe('none')
    expect(schemaParamsState({ type: 'object', properties: {} })).toBe('none')
  })

  it('is list when there are properties to show', () => {
    expect(schemaParamsState({ properties: { id: {} } })).toBe('list')
    expect(schemaParamsState({ properties: { id: 'not a record' } } as never)).toBe('list')
  })

  it('is unreadable when a schema is there but its parameters cannot be read', () => {
    for (const schema of ['object', 5, true, ['x'], { properties: ['x'] }, { properties: 'x' }, { properties: 3 }, { properties: null }]) {
      expect(schemaParamsState(schema as never)).toBe('unreadable')
    }
  })
})
