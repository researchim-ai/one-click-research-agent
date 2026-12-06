import { it, expect } from 'vitest'
import { DISCOVER_TOOLS, scopedTools, selectToolLoadout, findDeferredTools } from '../electron/tool-loadouts'
import { TOOL_DEFINITIONS } from '../electron/tools'
import { allowedActionsForState, computeGateEscapeValve, repairToolsForGate, type ResearchWorkflowState } from '../electron/research-workflow'
const definitions = [...TOOL_DEFINITIONS, DISCOVER_TOOLS]
const names = (tools: typeof definitions) => tools.map(t => t.function.name)

it.each<ResearchWorkflowState>(['INIT', 'PLANNED', 'CORPUS_READY', 'READING', 'EVIDENCE', 'GATES_PENDING', 'GATES_FAILED', 'GATES_PASSED', 'REPORT_READY', 'BLOCKED'])('keeps actionable tools and a discovery escape hatch in %s', phase => {
  const actions = allowedActionsForState(phase)
  const loadout = selectToolLoadout(definitions, { phase, actions })
  expect(names(loadout.active)).toContain('discover_tools')
  for (const action of actions) if (names(definitions).includes(action)) expect(names(loadout.active)).toContain(action)
  expect(loadout.active.length).toBeLessThan(definitions.length)
  expect(new Set([...names(loadout.active), ...names(loadout.deferred)]).size).toBe(definitions.length)
})

it('makes the chosen discovery source available even when the workflow lists other engines', () => {
  const options = { phase: 'PLANNED' as const, actions: allowedActionsForState('PLANNED'), allowedSearchTools: ['search_pubmed'] }
  const active = names(selectToolLoadout(definitions, options).active)
  expect(active).toContain('search_pubmed')
  expect(active).not.toContain('search_arxiv'); expect(active).not.toContain('smart_search')
  const scoped = scopedTools(definitions, ['search_pubmed'])
  expect(findDeferredTools(scoped, { tool_names: ['search_arxiv', 'smart_search'] })).toEqual([])
})

it('loads only explicitly activated deferred tools and bounds capability discovery', () => {
  const baseline = selectToolLoadout(definitions, { phase: 'INIT', actions: ['plan_research'] })
  expect(names(baseline.active)).not.toContain('execute_command')
  const active = selectToolLoadout(definitions, { phase: 'INIT', actions: ['plan_research'], activated: new Set(['execute_command']) })
  expect(names(active.active)).toContain('execute_command')
  expect(names(active.active)).not.toContain('export_report')
  const found = findDeferredTools(definitions, { query: 'full text', max_results: 3 })
  expect(found.length).toBeGreaterThan(0); expect(found.length).toBeLessThanOrEqual(3)
  expect(findDeferredTools(definitions, { query: 'NONEXISTENT_CAPABILITY_934' })).toEqual([])
})

it('keeps optional capability schemas deferred even when the legacy catalog is unrestricted', () => {
  const loadout = selectToolLoadout(definitions, {})
  expect(names(loadout.active)).toContain('execute_command'); expect(names(loadout.active)).toContain('discover_tools')
  expect(names(loadout.active)).not.toContain('start_job'); expect(names(loadout.deferred)).toContain('start_job')
  expect(new Set([...names(loadout.active), ...names(loadout.deferred)]).size).toBe(definitions.length)
  expect(names(selectToolLoadout(definitions, { activated: new Set(['start_job']) }).active)).toContain('start_job')
})

it('never downgrades the source whitelist gate and exposes concrete repairs', () => {
  const results = [{ gate: 'allowed_search_sources', passed: false, score: 0, blockers: ['outside whitelist'], warnings: [] }]
  const outcome = computeGateEscapeValve(results, { allowed_search_sources: 100 }, { allowed_search_sources: 0 }, { searchCalls: 100, allowDowngrade: true })
  expect(outcome.results[0].passed).toBe(false); expect(outcome.downgraded).toEqual([])
  expect(repairToolsForGate('allowed_search_sources')).toContain('reject_corpus_items')
})

it.each(['plan_section_coverage','plan_progress','evidence_coverage','evidence_base_integrity','evidence_to_corpus_linkage'])('exposes the actual evidence writer required to repair %s',gate=>{
  const actions=repairToolsForGate(gate)
  const active=names(selectToolLoadout(definitions,{phase:'GATES_FAILED',actions}).active)
  expect(actions).toContain('extract_evidence_from_corpus_item')
  expect(active).toContain('extract_evidence_from_corpus_item')
  expect(active).toContain('record_evidence')
  if(gate==='plan_progress')expect(actions).not.toContain('update_plan_status')
})
