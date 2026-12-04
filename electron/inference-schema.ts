import type { ToolDefinition } from './tool-registry'

const repetitionBounds = ['minLength', 'maxLength', 'minItems', 'maxItems'] as const
const schemaMaps = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']
const schemaArrays = ['anyOf', 'oneOf', 'allOf', 'prefixItems']
const schemaChildren = ['additionalProperties', 'additionalItems', 'contains', 'not', 'if', 'then', 'else', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems']

/** llama.cpp expands bounded repetitions in nested tool schemas into GBNF rules.
 * Keep bounds as model guidance; the original schema remains authoritative in
 * ToolRegistry, which validates arguments before approvals or execution.
 * Traverse schema positions only: property names and enum/const values are data.
 */
export function inferenceSchema(schema: any): any {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return structuredClone(schema)
  const result = structuredClone(schema)
  const hints: string[] = []
  for (const key of repetitionBounds) {
    if (typeof schema[key] === 'number') hints.push(`${key}=${schema[key]}`)
    delete result[key]
  }
  if (hints.length) result.description = [schema.description, 'Runtime-validated limits: ' + hints.join(', ') + '.'].filter(Boolean).join(' ')
  for (const key of schemaMaps) if (schema[key] && typeof schema[key] === 'object') {
    result[key] = Object.fromEntries(Object.entries(schema[key]).map(([name, value]) => [name, inferenceSchema(value)]))
  }
  for (const key of schemaArrays) if (Array.isArray(schema[key])) result[key] = schema[key].map(inferenceSchema)
  for (const key of schemaChildren) if (schema[key] && typeof schema[key] === 'object') result[key] = inferenceSchema(schema[key])
  if (schema.items) result.items = Array.isArray(schema.items) ? schema.items.map(inferenceSchema) : inferenceSchema(schema.items)
  return result
}

export function inferenceToolDefinitions(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.map(tool => ({ ...tool, function: { ...tool.function, parameters: inferenceSchema(tool.function.parameters) } }))
}
