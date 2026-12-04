import { it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { loadProjectContract, projectSettings, saveProjectSettings, evaluateProjectGates, parseProjectSettings } from '../electron/project-contract'
import { beginTask, taskGaps } from '../electron/task-state'
import { ProjectRuns } from '../electron/project-runs'
const dirs: string[] = []
const dir = () => { const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'project-contract-')); dirs.push(ws); return ws }
afterEach(() => { for (const ws of dirs.splice(0)) fs.rmSync(ws, { recursive: true, force: true }) })
it('loads only this project, prefers AGENTS.md, supports AGENT.md and reloads edits', () => {
  const a = dir(), b = dir()
  fs.writeFileSync(path.join(a, 'AGENT.md'), 'SINGULAR'); expect(loadProjectContract(a).instructions[0].content).toBe('SINGULAR')
  fs.writeFileSync(path.join(a, 'AGENTS.md'), 'ALPHA'); fs.writeFileSync(path.join(b, 'AGENTS.md'), 'BRAVO')
  expect(loadProjectContract(a).instructions[0].content).toBe('ALPHA'); expect(loadProjectContract(b).instructions[0].content).toBe('BRAVO')
  fs.writeFileSync(path.join(a, 'AGENTS.md'), 'EDITED'); expect(loadProjectContract(a).instructions[0].content).toBe('EDITED')
})
it('round trips editable project settings and rejects invalid changes before writing', () => {
  const ws = dir()
  const config = { version: 1, gates: [{ id: 'output', title: 'Проверить JSON', kind: 'json_valid', path: 'result.json' }], deniedTools: ['execute_command'], approvalTools: ['write_file'] }
  saveProjectSettings(ws, 'Сохраняйте точные значения.', JSON.stringify(config))
  expect(JSON.parse(projectSettings(ws).settings)).toEqual(config)
  const before = projectSettings(ws)
  expect(() => saveProjectSettings(ws, 'BAD', '{broken')).toThrow()
  expect(projectSettings(ws)).toEqual(before)
})
it.each(['../escape.txt', 'C:\\escape.txt', '/escape.txt', '..\\escape.txt'])('rejects portable path escape %s', file => {
  expect(() => parseProjectSettings(JSON.stringify({ version: 1, gates: [{ id: 'a', title: 'x', kind: 'file_exists', path: file }] }))).toThrow('relative')
})
it('fails closed on malformed policy, unknown keys, duplicate IDs and invalid expectations', () => {
  const ws = dir(); fs.mkdirSync(path.join(ws, '.agent')); fs.writeFileSync(path.join(ws, '.agent/project.json'), '{')
  expect(() => loadProjectContract(ws)).toThrow()
  expect(projectSettings(ws).settings).toBe('{')
  saveProjectSettings(ws, 'Repaired', JSON.stringify({ version: 1 }))
  expect(loadProjectContract(ws).instructions[0].content).toBe('Repaired')
  for (const data of [{ version: 2 }, { version: 1, ignoreGates: true }, { version: 1, gates: [{ id: 'a', title: 'x', kind: 'text_contains', path: 'x' }] }, { version: 1, gates: [{ id: 'a', title: 'x', kind: 'sha256', path: 'x', expected: 'bad' }] }, { version: 1, gates: Array(2).fill({ id: 'a', title: 'x', kind: 'json_valid', path: 'x' }) }]) expect(() => parseProjectSettings(JSON.stringify(data))).toThrow()
})
it('rejects configuration symlinks outside the project', () => {
  const ws = dir(), other = dir(); fs.writeFileSync(path.join(other, 'instructions'), 'OUTSIDE')
  try { fs.symlinkSync(path.join(other, 'instructions'), path.join(ws, 'AGENTS.md')) } catch (e: any) { if (e.code === 'EPERM') return; throw e }
  expect(() => loadProjectContract(ws)).toThrow('inside')
})
it('enforces file gates independently from model criteria and refreshes changed artifacts', () => {
  const ws = dir(), task = beginTask(undefined, 'Analyze', 'general')
  const config = { ...loadProjectContract(ws), gates: [{ id: 'json', title: 'Корректный JSON', kind: 'json_valid' as const, path: 'result.json' }] }
  task.projectGates = evaluateProjectGates(config, task, ws); expect(taskGaps(task)[0]).toContain('Project gate json')
  fs.writeFileSync(path.join(ws, 'result.json'), '{"ok":true}'); task.projectGates = evaluateProjectGates(config, task, ws); expect(taskGaps(task)).toEqual([])
  fs.writeFileSync(path.join(ws, 'result.json'), 'broken'); task.projectGates = evaluateProjectGates(config, task, ws); expect(taskGaps(task)).toHaveLength(1)
})
it('reserves separate projects, rejects same-project races and never releases a newer owner', () => {
  const a = dir(), b = dir(), pool = new ProjectRuns<object>(2), owner = {}, other = {}
  const target = { workspace: a, sessionId: 'copied' }
  pool.reserve(target, owner); pool.reserve({ workspace: b, sessionId: 'copied' }, other)
  expect(pool.get(target)).toBe(owner)
  expect(() => pool.reserve({ workspace: a, sessionId: 'different' }, {})).toThrow('проекте')
  expect(() => pool.reserve({ workspace: dir(), sessionId: 'third' }, {})).toThrow('до 2')
  pool.release(target, {}); expect(pool.size).toBe(2)
  pool.release(target, owner); expect(pool.size).toBe(1)
})
it('enforces policy on direct and nested tool dispatches, not just model-facing calls', async () => {
  const { withProjectToolPolicy, withProjectToolPermit } = await import('../electron/project-tool-policy')
  const { executeTool, executeToolAsync } = await import('../electron/tools')
  const ws = dir()
  await withProjectToolPolicy({ deniedTools: ['write_file', 'fetch_url'], approvalTools: [] }, async () => {
    expect(executeTool('write_file', { path: 'denied', content: 'NO' }, ws)).toContain('policy denies')
    expect(await executeToolAsync('fetch_url', { url: 'https://never-request.invalid' }, ws)).toContain('policy denies')
    expect(withProjectToolPermit('write_file', () => executeTool('write_file', { path: 'denied', content: 'NO' }, ws))).toContain('policy denies')
    expect(fs.existsSync(path.join(ws,'denied'))).toBe(false)
  })
  withProjectToolPolicy({ deniedTools: [], approvalTools: ['write_file'] }, () => {
    expect(executeTool('write_file', { path: 'explicit', content: 'NO' }, ws)).toContain('requires explicit')
    withProjectToolPermit('write_file', () => {
      expect(executeTool('write_file', { path: 'explicit', content: 'YES' }, ws)).not.toContain('Error:')
      expect(executeTool('write_file', { path: 'second', content: 'NO' }, ws)).toContain('requires explicit')
    })
    expect(fs.readFileSync(path.join(ws,'explicit'),'utf8')).toBe('YES')
    expect(fs.existsSync(path.join(ws,'second'))).toBe(false)
  })
})
it('validates command gate configuration and fingerprints only explicit watched inputs',async()=>{
  const {fingerprintCommandInputs}=await import('../electron/project-command-checks')
  const ws=dir();fs.writeFileSync(path.join(ws,'input.txt'),'alpha')
  const gate={id:'tests',title:'Tests pass',kind:'command_succeeded',command:'node verify.cjs',inputs:['input.txt'],expected:'PASS'}
  expect(parseProjectSettings(JSON.stringify({version:1,gates:[gate]})).gates[0]).toMatchObject({...gate,cwd:'.'})
  for(const bad of [{...gate,inputs:[]},{...gate,command:''},{...gate,inputs:['../outside']},{...gate,cwd:'../outside'},{...gate,path:'output'}])expect(()=>parseProjectSettings(JSON.stringify({version:1,gates:[bad]}))).toThrow()
  const before=fingerprintCommandInputs(ws,['input.txt']);fs.writeFileSync(path.join(ws,'unrelated.txt'),'unrelated');expect(fingerprintCommandInputs(ws,['input.txt'])).toBe(before)
  fs.writeFileSync(path.join(ws,'input.txt'),'bravo');expect(fingerprintCommandInputs(ws,['input.txt'])).not.toBe(before)
})
it('fails command gates on nonzero results, mutations during the command and forged unrelated output',async()=>{
  const {prepareProjectCommand,finishProjectCommand}=await import('../electron/project-contract')
  const {addTaskObservation}=await import('../electron/task-state')
  const ws=dir();fs.writeFileSync(path.join(ws,'input.txt'),'original')
  const contract={...loadProjectContract(ws),gates:[{id:'check',title:'Check',kind:'command_succeeded' as const,command:'test-command',cwd:'.',inputs:['input.txt'],expected:'PASS'}]}
  let task=beginTask(undefined,'Check','general')
  let receipt=prepareProjectCommand(contract,{command:'test-command'},ws)
  receipt=finishProjectCommand(contract,receipt,ws,'Exit code: 7\nPASS')
  task=addTaskObservation(task,'execute_command','Exit code: 7\nPASS',false,{command:'test-command'},receipt)
  expect(evaluateProjectGates(contract,task,ws)[0].result.passed).toBe(false)
  receipt=prepareProjectCommand(contract,{command:'test-command'},ws);fs.writeFileSync(path.join(ws,'input.txt'),'changed')
  receipt=finishProjectCommand(contract,receipt,ws,'Exit code: 0\nPASS');task=addTaskObservation(task,'execute_command','Exit code: 0\nPASS',true,{command:'test-command'},receipt)
  expect(evaluateProjectGates(contract,task,ws)[0].result.detail).toContain('during')
  task=addTaskObservation(beginTask(undefined,'Check','general'),'read_file','Exit code: 0\nPASS',true)
  expect(evaluateProjectGates(contract,task,ws)[0].result.passed).toBe(false)
})
it('does not follow a symlinked ancestor when hashing command gate inputs',async()=>{
  const {fingerprintCommandInputs}=await import('../electron/project-command-checks');const ws=dir(),outside=dir()
  fs.writeFileSync(path.join(outside,'input'),'outside');fs.symlinkSync(outside,path.join(ws,'alias'),process.platform==='win32'?'junction':'dir')
  expect(()=>fingerprintCommandInputs(ws,['alias/input'])).toThrow('symbolic')
})
