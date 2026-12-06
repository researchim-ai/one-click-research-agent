import { expect, it } from 'vitest'
import { addTaskObservation, beginTask, taskContext, taskGaps, updateTask, verifyTask, recheckTask } from '../electron/task-state'
import { recordExperiment } from '../electron/task-experiments'
import { ToolRegistry } from '../electron/tool-registry'
import { TASK_TOOLS } from '../electron/task-tools'
import { selectToolLoadout } from '../electron/tool-loadouts'

const task = () => updateTask(beginTask(undefined, 'Improve search and implement the result', 'general'), {
  criteria: [{ id: 'search', title: 'Search handles mixed case in the real application' }],
})
const plan = { action: 'plan' as const, id: 'casefold', criterion_id: 'search', hypothesis: 'Case folding improves recall', method: 'Compare fixed queries on the same corpus against the baseline', success_criterion: 'All mixed-case queries retrieve the relevant document without losing exact matches' }
const start = () => recordExperiment(recordExperiment(task(), plan), { action: 'start', id: plan.id })

it('freezes the method before observations and preserves an immutable concluded attempt across recovery', () => {
  let state = addTaskObservation(start(), 'execute_command', 'Exit code: 0\nbaseline=2/4 candidate=4/4', true, { command: 'node trial.cjs' })
  const observation = state.observations.at(-1)!
  const before = structuredClone(state)
  state = recordExperiment(state, { action: 'conclude', id: plan.id, outcome: 'supported', decision: 'implement', conclusion: 'Improved on this fixture; integrate and validate on independent queries.', evidence: [{ observation_id: observation.id, quote: 'baseline=2/4 candidate=4/4' }] })
  expect(before.experiments![0].status).toBe('running')
  expect(state.experiments![0].evidence[0].observation.digest).toBe(observation.digest)
  expect(taskGaps(state)).toEqual(['Criterion search: Search handles mixed case in the real application'])
  expect(state.checks).toEqual([])
  const checked=verifyTask(state,[{criterion_id:'search',kind:'experiment_concluded',experiment_id:plan.id,text:'supported'}],'unused')
  expect(checked.checks[0].passed).toBe(true)
  expect(recheckTask(checked,'unused').checks[0].passed).toBe(true)
  expect(verifyTask(state,[{criterion_id:'search',kind:'experiment_concluded',experiment_id:plan.id,text:'refuted'}],'unused').checks[0].passed).toBe(false)
  const restored = beginTask(JSON.parse(JSON.stringify(state)), 'continue', 'general', true)
  expect(restored.experiments).toEqual(state.experiments)
  expect(() => recordExperiment(restored, { action: 'start', id: plan.id })).toThrow('Only a planned')
  expect(recordExperiment(restored, plan)).toEqual(restored)
  expect(() => recordExperiment(restored, { ...plan, hypothesis: 'Rewrite the original hypothesis' })).toThrow('already exists')
  expect(recordExperiment(restored, { ...plan, id: 'independent', parent_id: plan.id }).experiments).toHaveLength(2)
  for (let i = 0; i < 50; i++) state = addTaskObservation(state, 'read_file', 'other', true, { path: '' + i })
  expect(state.observations.some(o => o.id === observation.id)).toBe(false)
  expect(state.experiments![0].evidence[0].quote).toBe('baseline=2/4 candidate=4/4')
})

it('retains the command receipt and trailing measurements after batches of unrelated reads', () => {
  let state = addTaskObservation(start(), 'execute_command', 'verbose output\n'.repeat(100)+'candidate=4/4', true)
  const id = state.observations.at(-1)!.id
  for (let i=0;i<8;i++) state=addTaskObservation(state,'read_file','unrelated source '+i,true,{path:'file'+i})
  const text=taskContext(state,1800),context=JSON.parse(text.slice(text.indexOf('\n')+1))
  expect(text.length).toBeLessThanOrEqual(1800)
  expect(context.recentObservations.some((o: any)=>o.id===id&&o.excerpt.includes('candidate=4/4'))).toBe(true)
})

it('grounds an experiment in the tail of a long command without storing the whole log', () => {
  let state=addTaskObservation(start(),'execute_command','prefix\n'+'x'.repeat(20000)+'\nFINAL_SCORE=0.93',true)
  state=recordExperiment(state,{action:'conclude',id:plan.id,outcome:'supported',decision:'investigate',conclusion:'Observed the final score.',evidence:[{observation_id:state.observations[0].id,quote:'FINAL_SCORE=0.93'}]})
  expect(state.experiments![0].evidence[0].quote).toBe('FINAL_SCORE=0.93')
  expect(state.experiments![0].evidence[0].observation).not.toHaveProperty('tail')
  expect(state.experiments![0].evidence[0].observation).not.toHaveProperty('excerpt')
})

it('rejects invented, pre-start, edited and duplicate evidence, and failed-only support', () => {
  const old = addTaskObservation(task(), 'execute_command', 'Exit code: 0\nold result', true)
  let state = recordExperiment(recordExperiment(old, plan), { action: 'start', id: plan.id })
  const conclude = (id: string, quote: string) => recordExperiment(state, { action: 'conclude', id: plan.id, outcome: 'supported', decision: 'implement', conclusion: 'Useful', evidence: [{ observation_id: id, quote }] })
  expect(() => conclude('invented', 'value=99')).toThrow('actual observation')
  expect(() => conclude(old.observations[0].id, 'old result')).toThrow('after this experiment started')
  state = addTaskObservation(state, 'execute_command', 'Exit code: 1\nvalue=3', false)
  const id = state.observations.at(-1)!.id
  expect(() => conclude(id, 'value=99')).toThrow('match the observed')
  expect(() => conclude(id, 'value=3')).toThrow('Failed tools alone')
  expect(() => recordExperiment(state, { action: 'conclude', id: plan.id, outcome: 'refuted', decision: 'implement', conclusion: 'No', evidence: [{ observation_id: id, quote: 'value=3' }] })).toThrow('Only a supported')
  const failed = recordExperiment(state, { action: 'conclude', id: plan.id, outcome: 'inconclusive', decision: 'revise', conclusion: 'Command failed; repair the environment before another attempt.', evidence: [{ observation_id: id, quote: 'Exit code: 1' }] })
  expect(failed.experiments![0]).toMatchObject({ outcome: 'inconclusive', evidence: [{ observation: { ok: false } }] })
  expect(recordExperiment(state, {action:'conclude',id:plan.id,outcome:'inconclusive',decision:'revise',conclusion:'Two quotes from one failed command.',evidence:[{observation_id:id,quote:'Exit code: 1'},{observation_id:id,quote:'value=3'}]}).experiments![0].evidence).toHaveLength(2)
  expect(() => recordExperiment(state, { action: 'conclude', id: plan.id, outcome: 'inconclusive', decision: 'revise', conclusion: 'No', evidence: [{ observation_id: id, quote: 'value=3' }, { observation_id: id, quote: 'value=3' }] })).toThrow('Duplicate')
})

it('blocks premature completion, permits explicit abandonment and bounds work without losing failed attempts', () => {
  let state = recordExperiment(task(), plan)
  expect(taskGaps(state)[0]).toContain('Experiment casefold: planned')
  expect(() => recordExperiment(state, { ...plan, id: 'other', parent_id: plan.id })).toThrow('finished attempt')
  state = recordExperiment(state, { action: 'start', id: plan.id })
  expect(recordExperiment(state, { action: 'start', id: plan.id })).toEqual(state)
  state = recordExperiment(state, { ...plan, id: 'other' })
  const activeContext = taskContext(state, 1800)
  expect(JSON.parse(activeContext.slice(activeContext.indexOf('\n') + 1)).experiments[0]).toMatchObject({ id: plan.id, status: 'running' })
  expect(() => recordExperiment(state, { action: 'start', id: 'other' })).toThrow('running experiment')
  state = recordExperiment(state, { action: 'abandon', id: plan.id, conclusion: 'Required dataset unavailable; no result established.' })
  expect(state.experiments![0]).toMatchObject({ status: 'abandoned', evidence: [] })
  expect(state.experiments![0].outcome).toBeUndefined()
  expect(taskGaps(state).some(g => g.startsWith('Experiment casefold'))).toBe(false)
  for (let i = 0; i < 10; i++) state = recordExperiment(state, { ...plan, id: 'e' + i })
  expect(() => recordExperiment(state, { ...plan, id: 'overflow' })).toThrow('At most 12')
  const text = taskContext(state, 1800)
  expect(text.length).toBeLessThanOrEqual(1800)
  expect(JSON.parse(text.slice(text.indexOf('\n') + 1)).experimentCounts).toEqual({ total: 12, open: 11 })
  expect(() => recordExperiment(state, { action: 'abandon', id: 'other', conclusion: '' })).toThrow('nonempty')
})

it('exposes a flat schema to local models while rejecting fabricated fields and action mismatch', () => {
  const registry = new ToolRegistry(TASK_TOOLS)
  expect(registry.validate('record_experiment', plan)).toBeNull()
  expect(registry.validate('record_experiment', { ...plan, passed: true })).toMatchObject({ isError: true })
  expect(() => recordExperiment(start(), { action: 'start', id: plan.id, hypothesis: 'rewrite history' })).toThrow('Fields do not match')
  expect(() => recordExperiment(task(), { ...plan, criterion_id: 'invented' })).toThrow('Declare the target')
  expect(selectToolLoadout(TASK_TOOLS, { phase: 'CHAT' }).deferred.some(t => t.function.name === 'record_experiment')).toBe(true)
  expect(selectToolLoadout(TASK_TOOLS, { phase: 'CHAT', activated: new Set(['record_experiment']) }).active.some(t => t.function.name === 'record_experiment')).toBe(true)
})
