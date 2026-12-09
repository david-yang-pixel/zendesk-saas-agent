import type { McpTool } from '../api/contracts'

export interface SchemaParam {
  name: string
  type: string
  required: boolean
  description: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function typeText(value: unknown): string {
  if (typeof value === 'string') return value
  // JSON Schema allows a list such as ["string", "null"].
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string').join(' | ')
  return ''
}

/**
 * The parameter rows of an MCP tool's input schema. MCP servers are third-party, so
 * anything may be missing or oddly shaped; whatever cannot be read becomes '' / false.
 */
export function paramsFromSchema(schema: McpTool['inputSchema']): SchemaParam[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return []
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  return Object.entries(schema.properties).map(([name, raw]) => {
    const prop = isRecord(raw) ? raw : {}
    return {
      name,
      type: typeText(prop.type),
      required: required.has(name),
      description: typeof prop.description === 'string' ? prop.description : '',
    }
  })
}

export type SchemaParamsState = 'none' | 'list' | 'unreadable'

/**
 * What the parameters section can honestly say: `none` (no schema, or one that declares no
 * properties), `list` (properties to show), or `unreadable` (a schema is there, but its
 * parameters cannot be read from it). Only `none` may be shown as "takes no parameters".
 */
export function schemaParamsState(schema: McpTool['inputSchema']): SchemaParamsState {
  if (schema === undefined || schema === null) return 'none'
  if (!isRecord(schema)) return 'unreadable'
  if (!('properties' in schema) || schema.properties === undefined) return 'none'
  if (!isRecord(schema.properties)) return 'unreadable'
  return Object.keys(schema.properties).length === 0 ? 'none' : 'list'
}
