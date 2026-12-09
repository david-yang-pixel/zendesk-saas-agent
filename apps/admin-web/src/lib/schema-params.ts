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
