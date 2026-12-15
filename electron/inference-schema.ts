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
export function inferenceSchema(schema: any, brief = false): any {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return structuredClone(schema)
  const result = structuredClone(schema)
  const child = (value: any) => inferenceSchema(value, brief)
  const hints: string[] = []
  for (const key of repetitionBounds) {
    if (typeof schema[key] === 'number') hints.push(`${key}=${schema[key]}`)
    delete result[key]
  }
  if (brief) {
    delete result.description
    if (hints.length) {
      const min = schema.minItems ?? schema.minLength ?? 0
      const max = schema.maxItems ?? schema.maxLength ?? ''
      result.description = min + '..' + max + (schema.type === 'array' ? ' items' : ' chars')
    }
  } else if (hints.length) result.description = [schema.description, 'Runtime-validated limits: ' + hints.join(', ') + '.'].filter(Boolean).join(' ')
  for (const key of schemaMaps) if (schema[key] && typeof schema[key] === 'object') {
    result[key] = Object.fromEntries(Object.entries(schema[key]).map(([name, value]) => [name, child(value)]))
  }
  for (const key of schemaArrays) if (Array.isArray(schema[key])) result[key] = schema[key].map(child)
  for (const key of schemaChildren) if (schema[key] && typeof schema[key] === 'object') result[key] = child(schema[key])
  if (schema.items) result.items = Array.isArray(schema.items) ? schema.items.map(child) : child(schema.items)
  return result
}

export function inferenceToolDefinitions(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.map(tool => ({ ...tool, function: { ...tool.function, parameters: inferenceSchema(tool.function.parameters) } }))
}

// Short descriptions for the built-in general workspace only. Keep the
// argument grammar intact. Deferred connectors and custom tools retain their docs.
const workspaceHelp = new Map(Object.entries({
  read_file: 'Read lines and original SHA256 before editing. offset is 1-based, limit counts lines.',
  write_file: 'Create or overwrite a whole file. For partial changes use edit_file.',
  edit_file: 'Read first. Replace one unique exact old_string. Empty new_string deletes the match.',
  list_directory: 'List a tree from path (default workspace root), default depth 3.',
  find_files: 'Search from path (default root) by name glob or content regex.',
  execute_command: 'Run in workspace or relative working_directory. Return stdout/stderr. Default timeout_ms 120000, max 3600000. Keep work foreground, cancellation stops the tree. Never detach to bypass cleanup. Use OS-compatible commands.',
  create_directory: 'Create directory and parents.',
  append_file: 'Append content to an existing file.',
  update_task: 'Upsert steps and behavioral acceptance criteria by id. Omission preserves requirements. Explain blockers. Verify separately.',
  verify_task: 'All checks required. Use original SHA256 for preservation. tool_succeeded needs observation_id and stable literal output. experiment_concluded targets experiment id with expected outcome or empty string. Correct wrong checks only with replace_existing and reason, retaining all requirements.',
  record_experiment: 'Plan with criterion_id, hypothesis, method, success_criterion. Keep filenames in method ONLY. Numeric success_criterion must be a bare formula such as "candidate > baseline" without explanations or paths. Budgeted retry uses parent_id and inherits target. One plan auto-starts on authorized command. Conclude with outcome, decision, conclusion and post-start evidence. For numeric comparisons quote one full JSON result line. Abandon with conclusion.',
  discover_tools: 'Activate deferred capabilities by exact tool_names or short English query.',
}))

export function workspaceToolDefinitions(tools: readonly ToolDefinition[], language: string): ToolDefinition[] {
  return tools.map(tool => {
    const fn = tool.function
    const help = workspaceHelp.get(fn.name)
    if (!help) return inferenceToolDefinitions([tool])[0]
    const localized = language === 'ru' && ['record_experiment', 'update_task'].includes(fn.name)
      ? 'Пишите по-русски, сохраняя код и идентификаторы. ' : ''
    const parameters = inferenceSchema(fn.parameters, true)
    return { ...tool, function: { ...fn, description: localized + help, parameters } }
  })
}
