import { it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { DurableRunJournal, DurabilityError, RecoveryRequiredError, withDurableRun, durableToolSync } from '../electron/durable-run'

const dirs: string[] = []
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
// Windows forcefully terminates the child, but may report a numeric exit code.
const wasKilled = (code: number | null, signal: string | null) => signal === 'SIGKILL'
  || (process.platform === 'win32' && code !== null && code !== 0)
const session = () => ({ id: 'durable-fixture', messages: [{ role: 'user', content: 'Do the job' }], uiMessages: [] })
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-run-')); dirs.push(dir)
  const file = path.join(dir, 'journal.json'), journal = new DurableRunJournal(file)
  journal.claim(); journal.start('run-1', session())
  return { dir, file, journal }
}

it('recovers completed actions without re-executing effects after a real SIGKILL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-kill-')); dirs.push(dir)
  const bundle = path.join(dir, 'journal.cjs'), file = path.join(dir, 'state.json'), marker = path.join(dir, 'effect.txt')
  await build({ entryPoints: ['electron/durable-run.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs' })
  const code = `const fs=require('fs');const {DurableRunJournal}=require(${JSON.stringify(bundle)});
    const j=new DurableRunJournal(${JSON.stringify(file)});j.claim();j.start('killed',{id:'s',messages:[],uiMessages:[]});
    j.toolSync('append_file',{path:'effect.txt',content:'X'},()=>{fs.appendFileSync(${JSON.stringify(marker)},'X');return 'appended once'});
    process.kill(process.pid,'SIGKILL');`
  const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], { stdio: 'pipe' })
    child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  expect(wasKilled(exit.code, exit.signal), JSON.stringify(exit)).toBe(true)
  const recovered = new DurableRunJournal(file); recovered.claim()
  try {
    const restored = recovered.start('resumed', { id: 's', messages: [], uiMessages: [] })
    expect(restored.recovered).toBe(true)
    expect(JSON.stringify(restored.session.messages)).toContain('appended once')
    expect(recovered.toolSync('append_file', { content: 'X', path: 'effect.txt' }, () => {
      fs.appendFileSync(marker, 'X'); return 'WRONG duplicate'
    })).toBe('appended once')
    expect(fs.readFileSync(marker, 'utf8')).toBe('X')
    recovered.settle(restored.session)
  } finally { recovered.close() }
}, 15000)

it('blocks unknown unsafe outcomes until explicit review and supports either resolution', () => {
  const { file, journal } = fixture()
  expect(() => journal.toolSync('execute_command', { command: 'external effect' }, () => { throw new Error('lost result') })).toThrow('lost result')
  journal.close()
  const recovered = new DurableRunJournal(file); recovered.claim()
  try {
    expect(() => recovered.start('resume', session())).toThrow(RecoveryRequiredError)
    const action = recovered.inspect().active!.actions[0]
    recovered.resolve(action.id, 'completed', 'User verified that it completed')
    recovered.start('resume', session())
    const actionFn = vi.fn(() => 'duplicate')
    expect(recovered.toolSync('execute_command', { command: 'external effect' }, actionFn)).toContain('User verified')
    expect(actionFn).not.toHaveBeenCalled()
  } finally { recovered.close() }
})

it('permits a user-confirmed not-executed action and discards interrupted retry-safe work', () => {
  const { journal } = fixture()
  expect(() => journal.toolSync('write_file', { path: 'x' }, () => { throw new Error('stop') })).toThrow()
  journal.resolve(journal.inspect().active!.actions[0].id, 'not_executed', 'Checked file: no write happened')
  journal.start('resume', session())
  const action = vi.fn(() => 'written')
  expect(journal.toolSync('write_file', { path: 'x' }, action)).toBe('written')
  expect(action).toHaveBeenCalledTimes(1)
  expect(() => journal.toolSync('search_arxiv', {}, () => { throw new Error('network died') })).toThrow()
  journal.start('resume-safe', session())
  journal.settle(session()); journal.close()
})

it('repairs only a torn final record and rejects corruption in a committed record', () => {
  const { journal, file } = fixture()
  journal.close(); fs.appendFileSync(file + '.wal', '{"seq":2,"truncated":')
  const restored = new DurableRunJournal(file); restored.claim()
  restored.start('resume', session()); restored.settle(session()); restored.close()
  expect(new DurableRunJournal(file).inspect().active).toBeNull()
  fs.appendFileSync(file + '.wal', '{"seq":999,"type":"settled","data":{},"hash":"bad"}\n')
  expect(() => new DurableRunJournal(file)).toThrow('Corrupt journal')
})

it('persists inbox consumption atomically with the resulting session and deduplicates request IDs', () => {
  const { journal, file } = fixture()
  const input = { id: 'request-1', text: 'Change direction', mode: 'steer' as const, at: 1 }
  journal.enqueue(input); journal.enqueue(input)
  expect(journal.inspect().inbox).toHaveLength(1)
  expect(() => journal.enqueue({ ...input, text: 'different' })).toThrow('reused')
  const updated = session(); updated.messages.push({ role: 'user', content: input.text })
  journal.consume([input.id], updated); journal.close()
  const restored = new DurableRunJournal(file); restored.claim()
  try {
    const state = restored.start('recovered', session())
    expect(restored.inspect().inbox).toHaveLength(0)
    restored.enqueue(input)
    expect(restored.inspect().inbox).toHaveLength(0)
    expect(JSON.stringify(state.session)).toContain('Change direction')
  } finally { restored.close() }
})

it('stops effects when durability fails and prevents a second live owner', () => {
  const { journal, file } = fixture()
  const competing = new DurableRunJournal(file)
  expect(() => competing.claim()).toThrow('owned')
  const sync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw new Error('disk failure') })
  const effect = vi.fn(() => 'must not run')
  expect(() => journal.toolSync('write_file', {}, effect)).toThrow(DurabilityError)
  sync.mockRestore()
  expect(effect).not.toHaveBeenCalled()
  expect(() => journal.toolSync('read_file', {}, effect)).toThrow('execution stopped')
  journal.close()
})

it('journals nested sync tool adapters once and treats custom tools as unsafe even with a read-only name', () => {
  const { journal } = fixture()
  const result = withDurableRun(journal, () => durableToolSync('outer', {}, () => durableToolSync('inner', {}, () => 'ok')))
  expect(result).toBe('ok'); expect(journal.inspect().active!.actions.map(a => a.name)).toEqual(['outer'])
  expect(() => withDurableRun(journal, () => durableToolSync('read_file', {}, () => { throw new Error('custom effect') }, true))).toThrow()
  expect(journal.inspect().active!.actions[1]).toMatchObject({ name: 'read_file', retrySafe: false, status: 'running' })
  journal.close()
})

it('requires review after SIGKILL between the actual write and the durable result', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-uncertain-')); dirs.push(dir)
  const bundle = path.join(dir, 'journal.cjs'), file = path.join(dir, 'state.json'), marker = path.join(dir, 'effect.txt')
  await build({ entryPoints: ['electron/durable-run.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs' })
  const script = `const fs=require('fs');const {DurableRunJournal}=require(${JSON.stringify(bundle)});
    const j=new DurableRunJournal(${JSON.stringify(file)});j.claim();j.start('killed',{id:'s',messages:[],uiMessages:[]});
    j.toolSync('append_file',{path:'effect.txt',content:'X'},()=>{fs.appendFileSync(${JSON.stringify(marker)},'X');process.kill(process.pid,'SIGKILL');return 'unreachable'});`
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: 'pipe' })
    child.once('error', reject); child.once('exit', (code, signal) => wasKilled(code, signal) ? resolve() : reject(new Error('Expected forceful termination')))
  })
  expect(fs.readFileSync(marker, 'utf8')).toBe('X')
  const recovered = new DurableRunJournal(file); recovered.claim()
  try {
    expect(() => recovered.start('resume', { id: 's', messages: [] })).toThrow(RecoveryRequiredError)
    const pending = recovered.inspect().active!.actions[0]
    recovered.resolve(pending.id, 'completed', 'Inspected file: X is present')
    recovered.start('resume', { id: 's', messages: [] })
    const duplicate = vi.fn(() => { fs.appendFileSync(marker, 'X'); return 'WRONG' })
    expect(recovered.toolSync('append_file', { path: 'effect.txt', content: 'X' }, duplicate)).toContain('Inspected file')
    expect(duplicate).not.toHaveBeenCalled(); expect(fs.readFileSync(marker, 'utf8')).toBe('X')
  } finally { recovered.close() }
}, 15000)

it('starts a new follow-up task atomically and allows its intentionally repeated effect', () => {
  const { journal } = fixture()
  let count = 0
  journal.toolSync('append_file', { content: 'X' }, () => { count++; return 'done' })
  journal.start('recovered', session())
  expect(journal.toolSync('append_file', { content: 'X' }, () => { count++; return 'WRONG' })).toBe('done')
  journal.enqueue({ id: 'next', text: 'Append one more X', mode: 'followup', at: 2 })
  const next = session(); next.messages.push({ role: 'user', content: 'Append one more X' })
  journal.consume(['next'], next, true)
  journal.toolSync('append_file', { content: 'X' }, () => { count++; return 'second intentional append' })
  expect(count).toBe(2)
  expect(journal.inspect().inbox).toEqual([])
  journal.settle(next); journal.close()
})

it('releases only an exited worker lease and preserves the uncertain action for review', async () => {
  const { Worker } = await import('node:worker_threads')
  const { journalFile, releaseExitedWorkerJournals } = await import('../electron/durable-run')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-worker-exit-')); dirs.push(dir)
  const previous = process.env.OCA_DATA_DIR; process.env.OCA_DATA_DIR = path.join(dir, 'state')
  let worker: InstanceType<typeof Worker> | undefined
  try {
    const bundle = path.join(dir, 'journal.cjs'), workspace = path.join(dir, 'workspace')
    fs.mkdirSync(workspace)
    await build({ entryPoints: ['electron/durable-run.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs' })
    const file = journalFile(workspace, 'worker-exit')
    worker = new Worker(`const {DurableRunJournal}=require(${JSON.stringify(bundle)});
      const j=new DurableRunJournal(${JSON.stringify(file)});j.claim();j.start('worker',{id:'worker-exit',messages:[]});
      j.toolSync('execute_command',{},()=>process.exit(19));`, { eval: true, env: { ...process.env } })
    const id = worker.threadId
    const code = await new Promise<number>((resolve, reject) => { worker!.once('exit', resolve); worker!.once('error', reject) })
    expect(code).toBe(19)
    const journal = new DurableRunJournal(file)
    expect(() => journal.claim()).toThrow('owned')
    releaseExitedWorkerJournals(id)
    journal.claim()
    try { expect(() => journal.start('resume', { id: 'worker-exit', messages: [] })).toThrow(RecoveryRequiredError) }
    finally { journal.close() }
  } finally {
    if (worker) await worker.terminate()
    if (previous === undefined) delete process.env.OCA_DATA_DIR; else process.env.OCA_DATA_DIR = previous
  }
}, 15000)

it('cleans an exclusively created lease after initialization fsync fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-init-failure-')); dirs.push(dir)
  const file = path.join(dir, 'journal.json'), journal = new DurableRunJournal(file)
  const original = fs.fsyncSync.bind(fs); let syncs = 0
  const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (++syncs === 2) throw new Error('injected lease fsync failure')
    original(fd)
  })
  expect(() => journal.claim()).toThrow('injected lease fsync failure')
  sync.mockRestore()
  expect(fs.existsSync(file + '.lock')).toBe(false)
  expect(fs.existsSync(file + '.claim.lock')).toBe(false)
  const retry = new DurableRunJournal(file); retry.claim(); retry.start('retry', session()); retry.settle(session()); retry.close()
})

it('keeps inbox and recovery views bounded even when completed actions contain large payloads', () => {
  const { journal } = fixture()
  journal.toolSync('write_file', { content: 'X'.repeat(1024 * 1024) }, () => 'saved')
  journal.enqueue({ id: 'small-input', text: 'next', mode: 'followup', at: 1 })
  expect(journal.hasPendingInputs()).toBe(true)
  const inbox = journal.pendingInputs('followup')
  inbox[0].text = 'mutated outside'
  expect(journal.pendingInputs()[0].text).toBe('next')
  expect(JSON.stringify(journal.recoveryView()).length).toBeLessThan(1024)
  expect(journal.inspect().active!.actions[0].args.content.length).toBe(1024 * 1024)
  journal.settle(session()); journal.close()
})

it('appends only changed history, then recovers edits, truncation, metadata and queued guidance', () => {
  const { journal, file } = fixture()
  const current = { ...session(), title: 'История', sources: [{ id: 's0' }], obsolete: true as boolean | undefined }
  current.messages.push({role: 'assistant', content: 'Д'.repeat(256 * 1024)})
  journal.checkpoint(current)
  const size = () => fs.statSync(file + '.wal').size
  const base = size()
  journal.checkpoint(current)
  expect(size()).toBe(base)
  for (let i=0; i<40; i++) {
    current.messages.push({ role: 'user', content: 'уточнение ' + i })
    journal.checkpoint(current)
  }
  expect(size() - base).toBeLessThan(16000)
  current.messages[7].content = 'edited in place'
  current.messages.length = 12
  current.sources[0].id = 's1'
  current.obsolete = undefined
  journal.checkpoint(current)
  const input = { id: 'pending', text: 'добавь сравнение', at: 5, mode: 'steer' as const }
  journal.enqueue(input)
  journal.close()
  fs.appendFileSync(file + '.wal', '{"seq":')
  const resumed = new DurableRunJournal(file)
  resumed.claim()
  try {
    const restored = resumed.start('next', session()).session
    expect(restored.messages.slice(0,-1)).toEqual(current.messages)
    expect(restored.sources).toEqual(current.sources)
    expect(restored.title).toBe(current.title)
    expect(restored).not.toHaveProperty('obsolete')
    expect(resumed.pendingInputs()).toEqual([input])
    resumed.settle(restored)
  } finally { resumed.close() }
})
