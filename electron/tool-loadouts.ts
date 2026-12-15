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
// Keep the longest shared part first in the model's tool preamble. Only
// reorder the current selection. Never bring a tool back from an older turn.
const prefixOrder = new Map([...common, ...inspection, ...recovery].map((name,i)=>[name,i]))
export function researchPrefixOrder<T extends ToolDefinition>(active: readonly T[]): T[] {
  const rank = (tool:T) => prefixOrder.get(tool.function.name) ?? prefixOrder.size
  return [...active].sort((a,b)=>rank(a)-rank(b))
}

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
  // CHAT advertises a small set of common search entry points. Expand
  // providers only during managed discovery, or explicitly via discover_tools.
  if (discoveryPhase && options.phase !== 'CHAT') for (const tool of scoped) {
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

/** Only the two built-in evidence helpers may remain in a serialized prefix
 * after a repair. Never carry a search provider, custom tool, or changed schema
 * across a policy change. Active definitions still govern execution. */
export function repairPrefix(previous: readonly ToolDefinition[], active: readonly ToolDefinition[]) {
  const dropped = previous.filter(tool => !active.includes(tool))
  if (!dropped.length || dropped.some(t => !['repair_evidence_quotes', 'verify_claims'].includes(t.function.name))) return
  const retained = previous.filter(tool => active.includes(tool))
  if (retained.length !== active.length || retained.some((tool,i) => tool !== active[i])) return
  return dropped.map(t => t.function.name)
}

// These are the only local research helpers that vary between reading,
// evidence capture and citation repair. Build the wire catalog from this
// turn's definitions only. The runtime still validates the active set.
const evidenceHelpers = new Set([
  'full_text_status', 'extract_evidence_batch', 'audit_research_run',
  'repair_evidence_quotes', 'verify_claims',
])

export function evidencePrefix(
  active: readonly ToolDefinition[],
  builtins: readonly ToolDefinition[],
  phase: LoadoutOptions['phase'],
) {
  if (phase !== 'READING' && phase !== 'EVIDENCE' && phase !== 'GATES_FAILED') return
  const helpers = builtins.filter(t => evidenceHelpers.has(t.function.name))
  if (helpers.length !== evidenceHelpers.size || new Set(helpers.map(t=>t.function.name)).size !== helpers.length) return
  const base = active.filter(t => !evidenceHelpers.has(t.function.name))
  // Skip discovery, custom tools, restricted focus steps and schema overrides.
  if (base.length !== prefixOrder.size || new Set(base.map(t=>t.function.name)).size !== base.length ||
      base.some(t=>!prefixOrder.has(t.function.name)) ||
      active.some(t=>evidenceHelpers.has(t.function.name) && !helpers.includes(t))) return
  return {
    definitions: [...base, ...helpers],
    unavailable: helpers.filter(t=>!active.includes(t)).map(t=>t.function.name),
  }
}
