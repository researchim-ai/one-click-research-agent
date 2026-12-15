import { it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beginTask, updateTask, verifyTask, recheckTask, taskGaps, addTaskObservation, taskContext, taskInputDigest } from '../electron/task-state'
import { ToolRegistry } from '../electron/tool-registry'
import { TASK_TOOLS } from '../electron/task-tools'
const dirs: string[] = []
function workspace() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oca-task-')); dirs.push(dir); return dir }
afterEach(() => { dirs.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true })) })
const planned = () => updateTask(beginTask(undefined, 'Create a valid result', 'general'), {
  steps: [{ id: 'build', title: 'Build result', status: 'pending' }], criteria: [{ id: 'valid', title: 'Result is valid JSON' }],
})
it('directs the agent to resolve pending steps before drafting repeated final answers', () => {
  const ws = workspace()
  fs.writeFileSync(path.join(ws,'result.json'), '{}')
  const task = planned()
  const next = (t: typeof task) => JSON.parse(taskContext(t).split('\n')[1]).next
  expect(next(task)).not.toContain('Open step:')
  const checked = verifyTask(task, [{criterion_id:'valid', kind:'json_valid', path:'result.json'}], ws)
  expect(next(checked)).toContain('Open step: build')
  expect(taskGaps(checked)).toEqual(['Step build: Build result'])
  expect(next(updateTask(checked,{steps:[{...checked.steps[0],status:'done'}]}))).toContain('Ready to answer')
})

it('keeps task identity and criteria on continuation/recovery, starts a new task for a new objective', () => {
  const task = { ...planned(), status: 'canceled' as const }
  expect(beginTask({ ...task, status: 'awaiting_input' }, 'JSON', 'general')).toMatchObject({ id: task.id, criteria: task.criteria, objective: task.objective, directions: ['JSON'] })
  expect(beginTask(task, 'Продолжи', 'general')).toMatchObject({ id: task.id, status: 'running', criteria: task.criteria })
  expect(beginTask(task, 'ignored during recovery', 'general', true).id).toBe(task.id)
  expect(beginTask(task, 'Different job', 'general').id).not.toBe(task.id)
})
it('upserts plans without deleting omitted requirements and invalidates checks when a criterion changes', () => {
  const ws = workspace(); fs.writeFileSync(path.join(ws, 'result.json'), '{}')
  const initial = planned(), checked = verifyTask(initial, [{ criterion_id: 'valid', kind: 'json_valid', path: 'result.json' }], ws)
  const next = updateTask(checked, { steps: [{ id: 'build', title: 'Build result', status: 'done' }] })
  expect(taskGaps(next)).toEqual([])
  expect(initial.steps[0].status).toBe('pending')
  expect(updateTask(next, { criteria: [{ id: 'valid', title: 'A new requirement' }] }).checks).toEqual([])
})

it('replaces an incorrect verification method only explicitly, keeps its history and never removes project gates', () => {
  const ws=workspace();fs.writeFileSync(path.join(ws,'result.json'),'{}')
  const original=verifyTask(planned(),[{criterion_id:'valid',kind:'file_exists',path:'wrong-target'}],ws)
  original.projectGates=[{id:'required',title:'Mandatory check',result:{check:{criterion_id:'required',kind:'file_exists',path:'mandatory.txt'},at:1,passed:false,detail:'Missing'}}]
  expect(()=>verifyTask(original,[{criterion_id:'valid',kind:'json_valid',path:'result.json'}],ws,{replaceExisting:true})).toThrow('concrete reason')
  const repaired=verifyTask(original,[{criterion_id:'valid',kind:'json_valid',path:'result.json'}],ws,{replaceExisting:true,reason:'The previous check used a wrong target; verify the actual JSON artifact.'})
  expect(repaired.checks).toHaveLength(1)
  expect(repaired.checks[0].passed).toBe(true)
  expect(repaired.checkHistory).toMatchObject([{result:{passed:false,check:{path:'wrong-target'}},reason:expect.stringContaining('wrong target')}])
  expect(original.checks[0].passed).toBe(false)
  expect(original.checkHistory).toBeUndefined()
  expect(repaired.projectGates).toEqual(original.projectGates)
  expect(taskGaps(repaired).some(g=>g.includes('Project gate required'))).toBe(true)
  expect(()=>verifyTask(original,[{criterion_id:'unknown',kind:'json_valid',path:'result.json'}],ws,{replaceExisting:true,reason:'Wrong criterion'})).toThrow('Declare criterion')
})
it('does not turn a self-reported completed plan into verified acceptance', () => {
  const task = updateTask(planned(), { steps: [{ id: 'build', title: 'Build result', status: 'done' }] })
  expect(taskGaps(task)).toEqual(['Criterion valid: Result is valid JSON'])
  expect(() => updateTask(task, { status: 'blocked' })).toThrow('concrete reason')
})
it('checks files, detects content changes after verification and requires re-verification', () => {
  const ws = workspace(), file = path.join(ws, 'result.json')
  fs.writeFileSync(file, '{"value":42}')
  let task = updateTask(planned(), { steps: [{ id: 'build', title: 'Build result', status: 'done' }] })
  const checks = [{ criterion_id: 'valid', kind: 'json_valid' as const, path: 'result.json' }, { criterion_id: 'valid', kind: 'text_contains' as const, path: 'result.json', text: '42' }]
  task = verifyTask(task, checks, ws)
  expect(taskGaps(recheckTask(task, ws))).toEqual([])
  fs.writeFileSync(file, '{"value":420}')
  expect(recheckTask(task, ws).checks.every(c => !c.passed)).toBe(true)
  expect(taskGaps(verifyTask(task, checks, ws))).toEqual([])
})
it('refuses traversal and symlinks outside the workspace without reading their content', () => {
  const ws = workspace(), outside = workspace(); fs.writeFileSync(path.join(outside, 'secret'), 'outside')
  const task = planned()
  const direct = verifyTask(task, [{ criterion_id: 'valid', kind: 'text_contains', path: '../' + path.basename(outside) + '/secret', text: 'outside' }], ws)
  expect(direct.checks[0].passed).toBe(false)
  // Junction creation differs on Windows; use a directory junction there.
  fs.symlinkSync(outside, path.join(ws, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  const linked = verifyTask(task, [{ criterion_id: 'valid', kind: 'file_exists', path: 'escape/secret' }], ws)
  expect(linked.checks[0]).toMatchObject({ passed: false, detail: 'Artifact is outside the workspace' })
})
it('rejects invented, failed, superseded or pre-mutation tool observations', () => {
  const ws = workspace(); let task = planned()
  const check = (id: string) => ({ criterion_id: 'valid', kind: 'tool_succeeded' as const, observation_id: id, text: 'Tests passed' })
  expect(verifyTask(task, [check('invented')], ws).checks[0].passed).toBe(false)
  task = addTaskObservation(task, 'execute_command', 'Exit code: 1\nTests passed', false, { command: 'test' })
  expect(verifyTask(task, [check(task.observations[0].id)], ws).checks[0].passed).toBe(false)
  task = addTaskObservation(task, 'execute_command', 'Exit code: 0\nTests passed', true, { command: 'test' })
  const successful = check(task.observations[1].id)
  expect(verifyTask(task, [successful], ws).checks[0].passed).toBe(true)
  task = addTaskObservation(task, 'write_file', 'Created source', true, { path: 'source' })
  expect(verifyTask(task, [successful], ws).checks[0].passed).toBe(false)
})

it('refreshes an assertion only from the latest actual execution of exactly the same input, including a failed rerun', () => {
  const ws=workspace(),args={command:'test',working_directory:'.'}
  let state=addTaskObservation(planned(),'execute_command','Exit code: 0\nPASS first',true,args)
  const original=state.observations.at(-1)!.id
  state=verifyTask(state,[{criterion_id:'valid',kind:'tool_succeeded',observation_id:original,text:'PASS'}],ws)
  state=addTaskObservation(state,'execute_command','Exit code: 0\nPASS second',true,{working_directory:'.',command:'test'})
  const latest=state.observations.at(-1)!.id
  const refreshed=recheckTask(state,ws)
  expect(refreshed.checks[0]).toMatchObject({passed:true,check:{observation_id:latest},refreshedFrom:original})
  expect(state.checks[0].check.observation_id).toBe(original)
  state=addTaskObservation(refreshed,'execute_command','Exit code: 1\nPASS printed before failure',false,args)
  expect(recheckTask(state,ws).checks[0].passed).toBe(false)
  state=addTaskObservation(refreshed,'execute_command','Exit code: 0\nPASS unrelated',true,{command:'different-test',working_directory:'.'})
  expect(recheckTask(state,ws).checks[0].passed).toBe(false)
  state=addTaskObservation(refreshed,'write_file','Changed input',true,{path:'input'})
  expect(recheckTask(state,ws).checks[0].passed).toBe(false)
})

it('explains an obsolete timing assertion without silently weakening the criterion',()=>{
 const ws=workspace(),args={command:'python3 -m unittest -v'}
 let state=updateTask(planned(),{criteria:[{id:'valid',title:'All project tests pass '+ 'long description '.repeat(20)}]})
 state=addTaskObservation(state,'execute_command','Exit code: 0\nRan 16 tests in 0.043s\nOK',true,args)
 state=verifyTask(state,[{criterion_id:'valid',kind:'tool_succeeded',observation_id:state.observations.at(-1)!.id,text:'Ran 16 tests in 0.043s'}],ws)
 state=addTaskObservation(state,'write_file','Updated README',true,{path:'README.md'})
 state=recheckTask(state,ws)
 state=addTaskObservation(state,'execute_command','Exit code: 0\nRan 16 tests in 0.035s\nOK',true,args)
 state=verifyTask(state,[{criterion_id:'valid',kind:'tool_succeeded',observation_id:state.observations.at(-1)!.id,text:'Ran 16 tests in 0.035s'}],ws)
 const context=JSON.parse(taskContext(state).split('\n').slice(1).join('\n'))
 expect(context.next).toContain('replace_existing=true')
 expect(context.next).toContain('retaining all independent requirements')
 expect(context.gaps.find((x:string)=>x.startsWith('Criterion valid:'))).toContain('A later action')
 expect(taskGaps(state)).not.toEqual([])
 expect(state.checks).toHaveLength(2)
 const corrected=verifyTask(state,[{criterion_id:'valid',kind:'tool_succeeded',observation_id:state.observations.at(-1)!.id,text:'OK'}],ws,{replaceExisting:true,reason:'Elapsed time changes on every run; keep the same all-tests-pass criterion and verify stable OK after exit 0.'})
 expect(taskGaps(corrected).filter(x=>x.startsWith('Criterion'))).toEqual([])
 expect(corrected.checkHistory).toHaveLength(2)
})

it('refreshes every unchanged command assertion despite activity labels, while retaining execution identity and failed results',()=>{
 const ws=workspace()
 let state=updateTask(planned(),{criteria:[{id:'other',title:'Second output requirement'}]})
 const args={command:'test',working_directory:'.',timeout_ms:120000}
 state=addTaskObservation(state,'execute_command','Exit code: 0\nPASS_A PASS_B',true,{...args,description:'Initial run'})
 state=verifyTask(state,[{criterion_id:'valid',kind:'tool_succeeded',observation_id:state.observations.at(-1)!.id,text:'PASS_A'}],ws)
 state=addTaskObservation(state,'execute_command','Exit code: 0\nPASS_A PASS_B',true,{...args,description:'Confirm second criterion'})
 state=verifyTask(state,[{criterion_id:'other',kind:'tool_succeeded',observation_id:state.observations.at(-1)!.id,text:'PASS_B'}],ws)
 state=recheckTask(state,ws)
 expect(state.checks).toHaveLength(2)
 expect(state.checks.every(c=>c.passed)).toBe(true)
 expect(new Set(state.checks.map(c=>c.check.observation_id)).size).toBe(1)
 const changed=addTaskObservation(state,'execute_command','Exit code: 0\nPASS_A PASS_B',true,{...args,working_directory:'different',description:'Different directory'})
 expect(recheckTask(changed,ws).checks.every(c=>!c.passed)).toBe(true)
 const failed=addTaskObservation(state,'execute_command','Exit code: 1\nPASS_A PASS_B',false,{...args,description:'Failed rerun'})
 expect(recheckTask(failed,ws).checks.every(c=>!c.passed)).toBe(true)
})

it('keeps bounded head and tail evidence without allowing a fabricated quote across the omitted middle', () => {
  const ws=workspace(),content='HEAD_OK\n'+'a'.repeat(9000)+'MIDDLE'+'b'.repeat(9000)+'\nFINAL_METRIC=42'
  const state=addTaskObservation(planned(),'execute_command',content,true,{command:'long-test'})
  const observed=state.observations[0]
  expect(observed.excerpt.length+(observed.tail?.length??0)).toBe(8000)
  expect(verifyTask(state,[{criterion_id:'valid',kind:'tool_succeeded',observation_id:observed.id,text:'FINAL_METRIC=42'}],ws).checks[0].passed).toBe(true)
  const fabricated=observed.excerpt.slice(-8)+observed.tail!.slice(0,8)+'\nFINAL_METRIC=42'
  expect(verifyTask(state,[{criterion_id:'valid',kind:'tool_succeeded',observation_id:observed.id,text:fabricated}],ws).checks[0].passed).toBe(false)
  expect(taskContext(state)).toContain('FINAL_METRIC=42')
})

it('distinguishes nested values and array order while treating object key order as equivalent', () => {
  expect(taskInputDigest({a:{nested:1},b:['x','y']})).toBe(taskInputDigest({b:['x','y'],a:{nested:1}}))
  expect(taskInputDigest({a:{nested:1}})).not.toBe(taskInputDigest({a:{nested:2}}))
  expect(taskInputDigest({a:['x','y']})).not.toBe(taskInputDigest({a:['y','x']}))
})
it('bounds verification work and keeps context JSON well formed for small local models', () => {
  const ws = workspace(); fs.writeFileSync(path.join(ws, 'huge'), Buffer.alloc(2 * 1024 * 1024 + 1))
  expect(verifyTask(planned(), [{ criterion_id: 'valid', kind: 'json_valid', path: 'huge' }], ws).checks[0].detail).toContain('2 MiB')
  let task = updateTask(beginTask(undefined, 'Objective '.repeat(2000), 'general'), {
    steps: Array.from({ length: 12 }, (_,i) => ({ id: 's'+i, title: 'x'.repeat(400), status: 'pending' as const })),
    criteria: Array.from({ length: 12 }, (_,i) => ({ id: 'c'+i, title: 'x'.repeat(400) })),
  })
  task = addTaskObservation(task, 'read_file', 'x'.repeat(20000), true)
  const context = taskContext(task, 1800)
  expect(context.length).toBeLessThanOrEqual(1800)
  expect(JSON.parse(context.slice(context.indexOf('\n') + 1)).recentObservations[0].id).toBe(task.observations[0].id)
})
it.each(['Exit code: 1\nfailed', 'Exit code: -1\ntimeout', '[Denied by user] Operation was not approved.'])('normalizes failed tool output: %s', async output => {
  const registry = new ToolRegistry(TASK_TOOLS)
  expect((await registry.execute('update_task', { phase: 'executing' }, () => output)).isError).toBe(true)
})
it('validates task tool schemas before execution and does not permit a fabricated passed flag', () => {
  const registry = new ToolRegistry(TASK_TOOLS)
  expect(registry.validate('verify_task', { checks: [{ criterion_id: 'a', kind: 'file_exists', target: 'x', expected: '', passed: true }] })).toMatchObject({ isError: true })
  expect(registry.validate('update_task', { steps: [{ id: 'x', title: 'x', status: 'done' }], status: 'completed' })).toMatchObject({ isError: true })
})

it('rejects malformed checks before storage and replaces a failed observation after a real repair', () => {
  const ws = workspace(); let task = updateTask(planned(), { steps: [{ id: 'build', title: 'Build result', status: 'done' }] })
  const registry = new ToolRegistry(TASK_TOOLS)
  const bad = { criterion_id: 'valid', kind: 'tool_succeeded' as const, observation_id: 'some-id' }
  expect(registry.validate('verify_task', { checks: [bad] })).toMatchObject({ isError: true })
  expect(() => verifyTask(task, [bad], ws)).toThrow('observation_id AND text')
  expect(task.checks).toEqual([])
  task = addTaskObservation(task, 'execute_command', 'Exit code: 1', false, { command: 'check' })
  task = verifyTask(task, [{ ...bad, observation_id: task.observations.at(-1)!.id, text: 'PASS' }], ws)
  expect(task.checks[0].passed).toBe(false)
  task = addTaskObservation(task, 'execute_command', 'Exit code: 0\nPASS', true, { command: 'repaired check' })
  task = verifyTask(task, [{ ...bad, observation_id: task.observations.at(-1)!.id, text: 'PASS' }], ws)
  expect(task.checks).toHaveLength(1)
  expect(taskGaps(recheckTask(task, ws))).toEqual([])
})

it('decodes the flat local-model schema without dropping required arguments', async () => {
  const { decodeTaskChecks } = await import('../electron/task-tools')
  const wire = [{ criterion_id: 'valid', kind: 'text_contains' as const, target: 'result.json', expected: '42' }]
  expect(new ToolRegistry(TASK_TOOLS).validate('verify_task', { checks: wire })).toBeNull()
  expect(decodeTaskChecks(wire)).toEqual([{ criterion_id: 'valid', kind: 'text_contains', path: 'result.json', text: '42' }])
  expect(() => decodeTaskChecks([{criterion_id:'valid',kind:'text_contains',target:'final_response',expected:'PASS'}])).toThrow('No checks were stored')
  expect(() => decodeTaskChecks([{criterion_id:'valid',kind:'response_contains',target:'result.json',expected:'PASS'}])).toThrow('target final_response')
})
it('validates required final-answer content on the actual candidate, not on tool success', () => {
  const ws = workspace()
  let task = updateTask(beginTask(undefined, 'Return the token', 'general'), { criteria: [{ id: 'answer', title: 'The exact token is returned' }] })
  task = verifyTask(task, [{ criterion_id: 'answer', kind: 'response_contains', text: 'TOKEN_42' }], ws)
  expect(taskGaps(task)).toEqual([]) // waiting for an answer is not an execution gap
  expect(task.checks[0]).toMatchObject({ passed: false, deferred: true })
  expect(taskGaps(recheckTask(task, ws, 'The previous report is ready.'))).toHaveLength(1)
  expect(taskGaps(recheckTask(task, ws, 'Exact token: TOKEN_42'))).toEqual([])
})

it('retains multiple literal requirements for one criterion instead of silently overwriting all but the last', () => {
  const ws=workspace();fs.writeFileSync(path.join(ws,'result.txt'),'alpha')
  const task=updateTask(beginTask(undefined,'Return all requested values','general'),{criteria:[{id:'answer',title:'Both values appear'}]})
  const checked=verifyTask(task,[{criterion_id:'answer',kind:'response_contains',text:'alpha'},{criterion_id:'answer',kind:'response_contains',text:'omega'}],ws)
  expect(checked.checks).toHaveLength(2)
  expect(taskGaps(recheckTask(checked,ws,'alpha only'))).toHaveLength(1)
  expect(taskGaps(recheckTask(checked,ws,'alpha and omega'))).toEqual([])
  const files=verifyTask(task,[{criterion_id:'answer',kind:'text_contains',path:'result.txt',text:'alpha'},{criterion_id:'answer',kind:'text_contains',path:'result.txt',text:'omega'}],ws)
  expect(files.checks.map(c=>c.passed)).toEqual([true,false])
})
it('keeps mandatory gate projection within the small context budget without mutating stored checks', () => {
  const task = planned()
  task.title = 'Я'.repeat(200)
  task.projectGates = Array.from({ length: 12 }, (_, i) => ({ id: 'gate_' + i, title: 'Г'.repeat(400), result: { at: 1, passed: false, detail: 'D'.repeat(500), check: { criterion_id: 'gate_' + i, kind: 'text_contains' as const, path: 'P'.repeat(1000), text: 'X'.repeat(2000) } } }))
  const before = JSON.stringify(task)
  const projected = taskContext(task, 1800)
  expect(projected.length).toBeLessThanOrEqual(1800)
  expect(projected).toContain('"total":12,"failed":12')
  expect(JSON.stringify(task)).toBe(before)
})

it('distinguishes missing check registration from execution failures and gives an actionable final-answer path', () => {
  const ws=workspace();fs.writeFileSync(path.join(ws,'result.json'),'{}')
  let state=updateTask(planned(),{steps:[{id:'build',title:'Build result',status:'done'}],criteria:[{id:'answer',title:'Final answer contains the result and limitations'}]})
  state=verifyTask(state,[{criterion_id:'valid',kind:'json_valid',path:'result.json'}],ws)
  const context=JSON.parse(taskContext(state).split('\n').slice(1).join('\n'))
  expect(context.next).toContain('kind=response_contains, target=final_response')
  expect(context.next).toContain('not update_task')
  fs.writeFileSync(path.join(ws,'result.json'),'broken')
  const failed=JSON.parse(taskContext(recheckTask(state,ws)).split('\n').slice(1).join('\n'))
  expect(failed.next).not.toContain('Execution checks are ready')
})
it('invalidates earlier execution checks after batch edits or background completion, but not a patch preview',()=>{
 const ws=workspace();let task=addTaskObservation(planned(),'execute_command','Exit code: 0\nCONTROL_PASSED',true,{command:'test'})
 const check={criterion_id:'valid',kind:'tool_succeeded' as const,observation_id:task.observations.at(-1)!.id,text:'CONTROL_PASSED'}
 task=verifyTask(task,[check],ws);expect(task.checks[0].passed).toBe(true)
 const preview=addTaskObservation(task,'apply_patch','Preview ready',true,{action:'preview'})
 expect(recheckTask(preview,ws).checks[0].passed).toBe(true)
 for(const [tool,args] of [['apply_patch',{action:'apply'}],['job_completed',{job_id:'actual-owned-job'}]] as const){
  const changed=addTaskObservation(task,tool,'Actual later effect',true,args)
  expect(recheckTask(changed,ws).checks[0].passed).toBe(false)
 }
})
it('does not tell a research task with empty generic criteria that it is ready to answer',()=>{
  const task=beginTask(undefined,'Research the requested sources','research')
  expect(taskContext(task,7000)).toContain('current research gates and report readiness decide completion')
  expect(taskContext(task,7000)).not.toContain('Ready to answer the current task')
})

it('gives actionable recovery help and retires it after a successful alternative',()=>{
 let t=beginTask(undefined,'Locate a migrated file','general')
 t=addTaskObservation(t,'read_file','ENOENT',false,{path:'old'})
 expect(taskContext(t)).toContain('Missing file')
 t=addTaskObservation(t,'read_file','ENOENT',false,{path:'old'})
 expect(taskContext(t)).toContain('Do not retry unchanged')
 t=addTaskObservation(t,'list_directory','new',true)
 expect(taskContext(t)).not.toContain('Do not retry unchanged')
})

it('points at the uncovered criterion even with a pending step and a tight prompt',()=>{
 let t=updateTask(beginTask(undefined,'Inspect data','general'),{steps:[{id:'review',title:'Review results',status:'doing'}],criteria:[{id:'first',title:'Command ran'},{id:'missing',title:'Other deliverable'}]})
 t=addTaskObservation(t,'execute_command','OK',true)
 t=verifyTask(t,[{kind:'tool_succeeded',criterion_id:'first',observation_id:t.observations[0].id,text:'OK'}],'unused')
 const next=JSON.parse(taskContext(t,1800).split('\n')[1]).next
 expect(next).toContain('criterion_id=missing')
 expect(next).toContain('Do not repeat')
})

it('distinguishes an untouched task from a verified answer and requires explicit reads',()=>{
  const question=beginTask(undefined,'What does read_file do?', 'general')
  expect(taskGaps(question)).toEqual([])
  expect(taskContext(question)).not.toContain('Ready to answer')
  const direct=beginTask(undefined,'Сначала попробуй read_file для current.txt', 'general')
  expect(taskGaps(direct)).toHaveLength(1)
  const missing=addTaskObservation(direct,'read_file','ENOENT',false,{path:'current.txt'})
  expect(taskGaps(missing)).toEqual([])
  expect(taskContext(missing)).not.toContain('Ready to answer')
  expect(taskContext(missing)).toContain('Missing file')
  expect(taskGaps(beginTask(undefined,'Do not use read_file', 'general'))).toEqual([])
})
