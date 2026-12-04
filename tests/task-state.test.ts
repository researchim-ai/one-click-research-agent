import { it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beginTask, updateTask, verifyTask, recheckTask, taskGaps, addTaskObservation, taskContext } from '../electron/task-state'
import { ToolRegistry } from '../electron/tool-registry'
import { TASK_TOOLS } from '../electron/task-tools'
const dirs: string[] = []
function workspace() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oca-task-')); dirs.push(dir); return dir }
afterEach(() => { dirs.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true })) })
const planned = () => updateTask(beginTask(undefined, 'Create a valid result', 'general'), {
  steps: [{ id: 'build', title: 'Build result', status: 'pending' }], criteria: [{ id: 'valid', title: 'Result is valid JSON' }],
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
