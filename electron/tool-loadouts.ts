import { CAPABILITY_NAMES } from './capability-names'
import type { ToolDefinition } from './tool-registry'
import type { ResearchWorkflowState } from './research-workflow'
import { filterToolNamesByPolicy, isSearchSourceTool, ROUTER_SEARCH_TOOL } from '../search-sources'

export const DISCOVER_TOOLS: ToolDefinition = {
  type: 'function', function: {
    name: 'discover_tools',
    description: 'Find and activate deferred tools needed for the current task. Use exact tool_names or a short English query. Argument schemas become available in tools on the next request. Source restrictions and approvals still apply.',
    parameters: { type: 'object', properties: {
      query: { type: 'string', description: 'Capability to find, for example citations, export, files or full text.' },
      tool_names: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 },
      max_results: { type: 'integer', minimum: 1, maximum: 8 },
    }, additionalProperties: false },
  },
}
const common = ['update_task', 'verify_task', 'discover_tools', 'read_file', 'run_quality_gates']
const inspection = ['list_selected_corpus', 'list_evidence', 'evidence_coverage_by_plan']
const recovery = ['read_corpus_item', 'read_full_text_batch', 'assign_corpus_to_plan', 'extract_evidence_from_corpus_item', 'record_evidence', 'reject_corpus_items']
export interface LoadoutOptions {
  phase?: ResearchWorkflowState | 'CHAT'
  actions?: readonly string[]
  allowedSearchTools?: readonly string[] | null
  activated?: ReadonlySet<string>
}
export function scopedTools(definitions: readonly ToolDefinition[], policy?: readonly string[] | null): ToolDefinition[] {
  const allowed = new Set(filterToolNamesByPolicy(definitions.map(t => t.function.name), policy))
  return definitions.filter(t => allowed.has(t.function.name))
}
export function selectToolLoadout(definitions: readonly ToolDefinition[], options: LoadoutOptions): { active: ToolDefinition[]; deferred: ToolDefinition[] } {
  const scoped = scopedTools(definitions, options.allowedSearchTools)
  if (!options.phase) {
    const active = scoped.filter(t => !CAPABILITY_NAMES.has(t.function.name) || options.activated?.has(t.function.name))
    const deferred = scoped.filter(t => CAPABILITY_NAMES.has(t.function.name) && !options.activated?.has(t.function.name))
    return { active: deferred.length ? active : active.filter(t => t.function.name !== 'discover_tools'), deferred }
  }
  const names = new Set([...(options.phase === 'CHAT' ? ['update_task', 'verify_task', 'discover_tools'] : common), ...(options.actions ?? []), ...(options.activated ?? [])])
  if (options.phase !== 'INIT' && options.phase !== 'CHAT') for (const name of inspection) names.add(name)
  if (['READING', 'EVIDENCE', 'GATES_FAILED', 'BLOCKED'].includes(options.phase)) for (const name of recovery) names.add(name)
  const discoveryPhase = (options.actions ?? []).some(name => isSearchSourceTool(name) || name === ROUTER_SEARCH_TOOL)
  if (discoveryPhase) for (const tool of scoped) {
    if (isSearchSourceTool(tool.function.name) || tool.function.name === ROUTER_SEARCH_TOOL) names.add(tool.function.name)
  }
  return { active: scoped.filter(t => names.has(t.function.name)), deferred: scoped.filter(t => !names.has(t.function.name)) }
}
export function findDeferredTools(definitions: readonly ToolDefinition[], args: { query?: string; tool_names?: string[]; max_results?: number }): ToolDefinition[] {
  const limit = args.max_results ?? 5
  if (args.tool_names?.length) {
    const names = new Set(args.tool_names)
    return definitions.filter(t => names.has(t.function.name)).slice(0, Math.min(8, args.tool_names.length))
  }
  const words = (args.query ?? '').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []
  if (!words.length) return []
  return definitions.map((tool, order) => ({ tool, order, score: words.reduce((score, word) =>
    score + (tool.function.name.toLowerCase().includes(word) ? 4 : 0)
      + ((tool.function.description ?? '').toLowerCase().includes(word) ? 1 : 0), 0) }))
    .filter(t => t.score > 0).sort((a, b) => b.score - a.score || a.order - b.order).slice(0, limit).map(t => t.tool)
}
