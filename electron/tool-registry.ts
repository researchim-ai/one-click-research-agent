import Ajv, { type ValidateFunction } from 'ajv'
import { DurabilityError, RecoveryRequiredError } from './durable-run'

export interface ToolDefinition {
  type: string
  function: { name: string; description?: string; parameters: Record<string, any> }
}

export type ToolErrorCode = 'unknown_tool' | 'inactive_tool' | 'invalid_arguments' | 'execution_error' | 'canceled' | 'denied'
export interface ToolResult {
  content: string
  isError: boolean
  errorCode?: ToolErrorCode
}

function failure(errorCode: ToolErrorCode, message: string): ToolResult {
  return { content: `Error: ${message}`, isError: true, errorCode }
}

/** Compile once per loadout; validate before approvals, I/O or model-side recovery.
 * Schemas are application-owned. No coercion, default insertion, or property deletion.
 */
export class ToolRegistry {
  private readonly validators = new Map<string, ValidateFunction>()
  private readonly parameterTypes = new Map<string, Record<string, string>>()

  constructor(definitions: readonly ToolDefinition[]) {
    const ajv = new Ajv({ allErrors: true, ownProperties: true, coerceTypes: false, useDefaults: false, removeAdditional: false })
    for (const definition of definitions) {
      const { name, parameters } = definition.function
      if (!name || this.validators.has(name)) throw new Error(`Duplicate or empty tool name: ${name}`)
      this.validators.set(name, ajv.compile(parameters))
      this.parameterTypes.set(name, Object.fromEntries(Object.entries(parameters.properties ?? {})
        .filter(([, property]: [string, any]) => typeof property.type === 'string')
        .map(([key, property]: [string, any]) => [key, property.type])))
    }
  }

  parameterType(name: string, parameter: string): string | undefined {
    return this.parameterTypes.get(name)?.[parameter]
  }

  validate(name: string, args: unknown): ToolResult | null {
    const validate = this.validators.get(name)
    if (!validate) return failure('unknown_tool', `Unknown or disabled tool: ${name}`)
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return failure('invalid_arguments', `${name}: arguments must be an object`)
    }
    if (validate(args)) return null
    const details = (validate.errors ?? []).slice(0, 8).map(error =>
      `${error.dataPath || 'arguments'} ${error.message ?? 'is invalid'}`
      + (error.keyword === 'enum' ? `; allowed values: ${JSON.stringify((error.params as { allowedValues?: unknown }).allowedValues).slice(0, 800)}` : '')).join('; ')
    const taskHelp = name === 'update_task' && (validate.errors ?? []).some(error => error.dataPath === '.status')
      ? '. To finish work, mark individual steps done and call verify_task for declared criteria; omit task status. The engine sets completed only after checking the final answer.' : ''
    return failure('invalid_arguments', `${name}: ${details}${taskHelp}`)
  }

  async execute(name: string, args: unknown, action: () => string | ToolResult | Promise<string | ToolResult>,
    isCanceled: () => boolean = () => false): Promise<ToolResult> {
    if (isCanceled()) return failure('canceled', 'Tool execution canceled')
    const invalid = this.validate(name, args)
    if (invalid) return invalid
    try {
      // The callback owns policy, approval and execution, in that order. Check again after
      // any awaited approval in the callback; a stopped run must not gain new side effects.
      const result = await action()
      if (typeof result !== 'string') return result
      return /^Error\b|^\[Denied by user\]/i.test(result) || /^Exit code:\s*(-?\d+)/i.test(result) && Number(result.match(/^Exit code:\s*(-?\d+)/i)![1]) !== 0
        ? { content: result, isError: true, errorCode: 'execution_error' }
        : { content: result, isError: false }
    } catch (error: any) {
      if (error instanceof DurabilityError || error instanceof RecoveryRequiredError) throw error
      return failure(isCanceled() ? 'canceled' : 'execution_error', error?.message ?? String(error))
    }
  }
}
