import { taskToolDefinitions } from '../electron/task-tools'
import { it, expect } from 'vitest'
import { evidencePrefix, researchPrefixOrder, repairPrefix, DISCOVER_TOOLS, scopedTools, selectToolLoadout, findDeferredTools } from '../electron/tool-loadouts'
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

it('retains a repair prefix only for removed evidence helpers with otherwise identical permissions',()=>{
 const previous=definitions.filter(t=>['verify_claims','repair_evidence_quotes','search_arxiv','read_file'].includes(t.function.name))
 const active=previous.filter(t=>['search_arxiv','read_file'].includes(t.function.name))
 expect(repairPrefix(previous,active)?.sort()).toEqual(['repair_evidence_quotes','verify_claims'])
 expect(names(active)).not.toContain('verify_claims')
 expect(repairPrefix(previous,active.filter(t=>t.function.name!=='search_arxiv'))).toBeUndefined()
 expect(repairPrefix(previous,[...active,DISCOVER_TOOLS])).toBeUndefined()
 expect(repairPrefix(previous,active.map(t=>({...t})))).toBeUndefined()
 expect(repairPrefix(previous,active.slice().reverse())).toBeUndefined()
})

it('keeps shared research schemas first without carrying tools across phases or policies',()=>{
  const load=(phase:ResearchWorkflowState,allowedSearchTools:string[])=>{
    const active=selectToolLoadout(definitions,{phase,actions:allowedActionsForState(phase),allowedSearchTools}).active
    const original=[...active]
    const ordered=researchPrefixOrder(active)
    expect(active).toEqual(original)
    expect(new Set(ordered)).toEqual(new Set(active))
    return names(ordered)
  }
  const reading=load('READING',['search_arxiv'])
  const evidence=load('EVIDENCE',['search_openalex'])
  const sharedEnd=reading.indexOf('reject_corpus_items')+1
  expect(sharedEnd).toBeGreaterThan(8)
  expect(evidence.slice(0,sharedEnd)).toEqual(reading.slice(0,sharedEnd))
  expect(load('PLANNED',['search_openalex'])).not.toContain('search_arxiv')
})

it('stabilizes local evidence schemas without changing the execution set',()=>{
  const load=(phase:ResearchWorkflowState,gate?:string)=>{
    const actions=gate?repairToolsForGate(gate):allowedActionsForState(phase)
    return selectToolLoadout([...definitions,...taskToolDefinitions('ru')],{phase,actions,allowedSearchTools:['search_arxiv','search_openalex']}).active
  }
  const reading=load('READING')
  const original=names(reading)
  const catalog=evidencePrefix(reading,TOOL_DEFINITIONS,'READING')!
  expect(catalog.unavailable).toContain('repair_evidence_quotes')
  expect(names(reading)).toEqual(original)
  expect(original).not.toContain('repair_evidence_quotes')
  expect(names(catalog.definitions)).not.toContain('fetch_url')
  for(const [phase,gate] of [['EVIDENCE',undefined],['GATES_FAILED','claim_support'],['GATES_FAILED','evidence_coverage']] as const){
    const active=load(phase,gate)
    const next=evidencePrefix(active,TOOL_DEFINITIONS,phase)!
    expect(next.definitions).toEqual(catalog.definitions)
    expect(next.unavailable.sort()).toEqual(names(next.definitions).filter(name=>!names(active).includes(name)).sort())
  }
  expect(evidencePrefix(load('GATES_FAILED','review_source_coverage'),TOOL_DEFINITIONS,'GATES_FAILED')).toBeUndefined()
  expect(evidencePrefix(reading,TOOL_DEFINITIONS,'PLANNED')).toBeUndefined()
  expect(evidencePrefix(reading.slice(1),TOOL_DEFINITIONS,'READING')).toBeUndefined()
  expect(evidencePrefix([...reading,{type:'function',function:{name:'my_custom',parameters:{}}}],TOOL_DEFINITIONS,'READING')).toBeUndefined()
  expect(evidencePrefix(reading.map(t=>t.function.name==='extract_evidence_batch'?{...t}:t),TOOL_DEFINITIONS,'READING')).toBeUndefined()
})
