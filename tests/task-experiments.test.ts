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

it('requires the requested report and a real trial result, even if a file contains plausible measurements',async()=>{
  const {experimentRequest}=await import('../report-experiment')
  const path='.research/run/report.md'
  let t=updateTask(beginTask(undefined,experimentRequest(path,'',true),'general'),{criteria:task().criteria})
  t=addTaskObservation(t,'read_file','Found results',true,{path:'.research/another/report.md'})
  t=addTaskObservation(t,'read_file','Error',false,{path})
  expect(()=>recordExperiment(t,plan)).toThrow('read_file')
  t=addTaskObservation(t,'read_file','The comparison is missing.',true,{path})
  t=recordExperiment(recordExperiment(t,plan),{action:'start',id:plan.id})
  const conclude=()=>recordExperiment(t,{action:'conclude',id:plan.id,outcome:'refuted',decision:'revise',conclusion:'No improvement.',evidence:[{observation_id:t.observations.at(-1)!.id,quote:'baseline=2 candidate=2'}]})
  t=addTaskObservation(t,'read_file','baseline=2 candidate=2',true,{path:'old.txt'})
  expect(conclude).toThrow('execute_command')
  t=addTaskObservation(t,'execute_command','baseline=2 candidate=2',false)
  expect(conclude).toThrow('inconclusive')
  t=addTaskObservation(t,'execute_command','baseline=2 candidate=2',true)
  t=conclude()
  expect(taskGaps(t).join(' ')).toContain('experiment_concluded')
  expect(taskGaps(verifyTask(t,[{kind:'experiment_concluded',experiment_id:plan.id,criterion_id:'search'}],'unused'))).toEqual([])
})

it('preserves the trial budget across recovery and requires a changed, linked method with the same target', async()=>{
  const {experimentRequest}=await import('../report-experiment')
  const {trialPhase,trialLaunchError}=await import('../electron/trial-cycle')
  const path='.research/run/report.md'
  const input=experimentRequest(path,'',true,{attempts:2,minutes:3,launches:3})
  let t=updateTask(beginTask(undefined,input,'general'),{criteria:task().criteria})
  t=addTaskObservation(t,'read_file','No direct comparison',true,{path})
  t=recordExperiment(recordExperiment(t,plan),{action:'start',id:plan.id})
  t.reportTrial!.budget!.used++
  t=addTaskObservation(t,'execute_command','baseline=1 candidate=1',true)
  const view = () => JSON.parse(taskContext(t).split('\n')[1])
  expect(view().recentObservations.map((o:{id:string})=>o.id)).toEqual([t.observations.at(-1)!.id])
  expect(view().next).toContain('this trial only')
  expect(t.observations[0].tool).toBe('read_file')
  const finish=()=>recordExperiment(t,{action:'conclude',id:t.experiments!.at(-1)!.id,outcome:'refuted',decision:'revise',conclusion:'No additional matches',evidence:[{observation_id:t.observations.at(-1)!.id,quote:'baseline=1 candidate=1'}]})
  t=finish()
  const original=structuredClone(t.reportTrial)
  t=beginTask(JSON.parse(JSON.stringify(t)),'continue','general',true)
  expect(t.reportTrial).toEqual(original)
  expect(trialPhase(t)).toBe('retry')
  expect(view().next).toContain('Omit success_criterion')
  expect(taskGaps(t).join(' ')).toContain('parent_id=casefold')
  expect(trialLaunchError(t)).toContain('No active plan')
  const next={...plan,id:'retry',parent_id:plan.id}
  expect(()=>recordExperiment(t,{...next,parent_id:undefined})).toThrow('parent_id')
  expect(()=>recordExperiment(t,next)).toThrow('Repeated')
  expect(()=>recordExperiment(t,{...next,success_criterion:'Weaker'})).toThrow('success_criterion')
  t=recordExperiment(t,{...next,method:'Strip whitespace before comparing'})
  t=recordExperiment(t,{action:'start',id:next.id})
  t=addTaskObservation(t,'execute_command','baseline=1 candidate=1',true)
  t=finish()
  expect(trialPhase(t)).toBe('attempt_limit')
  expect(view().trialBudget.instruction).toContain('do not require user input')
  expect(()=>recordExperiment(t,{...plan,id:'third'})).toThrow('attempt_limit')
  t=verifyTask(t,[{criterion_id:'search',kind:'experiment_concluded',experiment_id:plan.id}],'unused')
  expect(taskGaps(t).join(' ')).toContain('verify_task')
  t=verifyTask(t,[{criterion_id:'search',kind:'experiment_concluded',experiment_id:next.id}],'unused')
  expect(taskGaps(t)).toEqual([])
  expect(trialPhase(t,original!.budget!.deadline)).toBe('timeout')
})

it('checks the actual numeric result and inherits only the stable target on a linked retry', async () => {
  const { experimentRequest } = await import('../report-experiment')
  const path = '.research/run/report.md'
  const request = experimentRequest(path, '', true, { attempts: 2, minutes: 3, launches: 2 })
  let t = addTaskObservation(updateTask(beginTask(undefined, request, 'general'), { criteria: task().criteria }), 'read_file', 'Report', true, { path })
  const target = 'candidate > baseline'
  expect(() => recordExperiment(t, { ...plan, success_criterion: undefined })).toThrow('success_criterion')
  expect(() => recordExperiment(t, { ...plan, success_criterion: target+' в выводе trim.json' })).toThrow('method')
  t = recordExperiment(t, { ...plan, method: 'trim.json', success_criterion: target })
  t = recordExperiment(t, { action: 'start', id: plan.id })
  const equal = '{"mode":"trim","baseline":1,"candidate":1}'
  const better = '{"mode":"lower","baseline":1,"candidate":3}'
  const finish = (quote: string, outcome: 'refuted'|'supported'|'inconclusive' = 'supported') =>
    recordExperiment(t, { action: 'conclude', id: t.experiments!.at(-1)!.id, outcome, decision: 'revise',
      conclusion: 'Observed comparison', evidence: [{ observation_id: t.observations.at(-1)!.id, quote }] })
  t = addTaskObservation(t, 'execute_command', 'Exit code: 0\n'+equal+'\n', true)
  expect(() => finish(equal)).toThrow('Use refuted')
  t = finish(equal, 'refuted')
  expect(t.experiments![0].measurement?.passed).toBe(false)
  const retry = { ...plan, id: 'lower', parent_id: plan.id, method: 'lower.json', success_criterion: undefined }
  expect(() => recordExperiment(t, { ...retry, success_criterion: ' ' })).toThrow('success_criterion')
  t = recordExperiment(t, retry)
  expect(recordExperiment(t, retry)).toEqual(t)
  expect(t.experiments![1].successCriterion).toBe(target)
  t = recordExperiment(t, { action: 'start', id: retry.id })
  t = addTaskObservation(t, 'execute_command', equal+'\n'+better, true)
  expect(() => finish(better)).toThrow('ambiguous')
  expect(finish(better, 'inconclusive').experiments![1].measurement).toBeUndefined()
  t = addTaskObservation(t, 'execute_command', 'Exit code: 0\r\n'+better+'\r\n', true)
  expect(() => finish('"candidate":3')).toThrow('complete JSON')
  expect(() => finish(better, 'refuted')).toThrow('Use supported')
  t = finish(better)
  expect(t.experiments![1].measurement).toEqual({ leftValue: 3, operator: '>', rightValue: 1, passed: true, observationId: t.observations.at(-1)!.id })
})

it('uses finite JSON numbers from job output, preserving freeform interpretation and rejecting clipped rows', async () => {
  const { trialMeasurement } = await import('../electron/trial-measurement')
  const measure = (target: string, line: string, output = line) => {
    const observation = addTaskObservation(task(), 'job_completed', output, true).observations.at(-1)!
    return trialMeasurement(target, 'supported', [{ observation, quote: line }], [observation])
  }
  const line = '{"loss":-0.25,"limit":0}'
  expect(measure('loss ≤ -0,25', line)?.passed).toBe(true)
  expect(measure('loss < limit', line)?.passed).toBe(true)
  expect(measure('limit == 0', line)?.passed).toBe(true)
  expect(measure('loss >= -1', line)?.passed).toBe(true)
  expect(measure('No decline in recall', line)).toBeUndefined()
  expect(() => measure('loss < 1', '{"loss":"0"}')).toThrow('numeric')
  expect(() => measure('loss > 1', '{"loss":1e999}')).toThrow('numeric')
  expect(() => measure('loss < 1', line, 'x'.repeat(5000)+line+'\n'.repeat(4000-line.length))).toThrow('numeric')
  expect(measure('loss < 1', line, 'x'.repeat(9000)+'\n'+line)?.passed).toBe(true)
})

it('resolves a unique criterion on plan, accepting only a consistent echo at conclusion',()=>{
  const single=recordExperiment(task(),{...plan,criterion_id:undefined})
  expect(single.experiments![0].criterionId).toBe('search')
  const multiple=updateTask(task(),{criteria:[{id:'other',title:'Another target'}]})
  expect(()=>recordExperiment(multiple,{...plan,criterion_id:undefined})).toThrow('Declare')
  const t=addTaskObservation(recordExperiment(single,{action:'start',id:plan.id}),'execute_command','exact=3',true)
  const finish={action:'conclude' as const,id:plan.id,criterion_id:'search',outcome:'supported' as const,decision:'implement' as const,conclusion:'Observed three matches',evidence:[{observation_id:t.observations.at(-1)!.id,quote:'exact=3'}]}
  expect(recordExperiment(t,finish).experiments![0].status).toBe('concluded')
  expect(()=>recordExperiment(t,{...finish,criterion_id:'other'})).toThrow('Fields')
})

it('points to the correct audit target even when another check passed under a different id',async()=>{
 const {experimentRequest}=await import('../report-experiment')
 const path='.research/demo/report.md'
 let t=beginTask(undefined,experimentRequest(path,'',true,{attempts:1,launches:1,minutes:3}),'general')
 t=updateTask(t,{criteria:[...task().criteria,{id:'audit',title:'Registered trial'}]})
 t=addTaskObservation(t,'read_file','observations',true,{path})
 t=recordExperiment(recordExperiment(t,plan),{action:'start',id:plan.id})
 t=addTaskObservation(t,'execute_command','unchanged',true)
 t=recordExperiment(t,{action:'conclude',id:plan.id,outcome:'refuted',decision:'revise',conclusion:'No gain',evidence:[{observation_id:t.observations.at(-1)!.id,quote:'unchanged'}]})
 t=verifyTask(t,[{kind:'experiment_concluded',criterion_id:'audit',experiment_id:plan.id}],'unused')
 const next=JSON.parse(taskContext(t,1800).split('\n')[1]).next
 expect(next).toContain('"criterion_id":"search"')
 expect(next).toContain('"target":"casefold"')
 expect(next).toContain('negative finding')
})
