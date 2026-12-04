import { it, expect, vi, afterEach, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
const scope = vi.hoisted(() => ({ data: '' }))
vi.mock('../electron/data-dir', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  scope.data = fs.mkdtempSync(path.join(os.tmpdir(), 'oca-runtime-'))
  return { appDataRoot: () => scope.data }
})
import { AgentEngine, type AgentBridge, type Session, createSession, getActiveSession,
  getSessionPathForWorker, updateSessionFromWorker } from '../electron/agent'
import { load, get, withRunConfig } from '../electron/config'
import type { AgentEvent } from '../electron/types'
import { getLlmBase } from '../electron/llm-endpoint'
import { getSourceTracker } from '../electron/sources'

const dirs: string[] = []
const engines: AgentEngine[] = []
// These run the production engine with real durable journal writes/fsync.
// A shared Windows runner can exceed Vitest's 5s unit-test default on cold I/O.
const REQUEST_FAILURE_TEST_TIMEOUT_MS = 20000
afterEach(async () => {
  const owned = engines.splice(0)
  for (const engine of owned) engine.cancel()
  const deadline = Date.now() + 2000
  while (owned.some(engine => engine.isRunning) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  vi.unstubAllGlobals()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  expect(owned.every(engine => !engine.isRunning), 'Canceled test engine did not settle during cleanup').toBe(true)
})
afterAll(() => fs.rmSync(scope.data, { recursive: true, force: true }))
function trackedEngine(bridge: AgentBridge): AgentEngine {
  const engine = new AgentEngine(bridge)
  engines.push(engine)
  return engine
}
function fixture(name: string) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), `agent-${name}-`)); dirs.push(ws)
  const session: Session = { id: name, title: 'Новый чат', messages: [], uiMessages: [], projectContextAdded: false, createdAt: 0, updatedAt: 0 }
  const events: AgentEvent[] = [], approvals: string[] = []
  const cfg = { ...load(), customTools: [], selectedPreset: 'default' as any, systemPrompt: `System ${name}`,
    appLanguage: 'en' as 'ru' | 'en', generationMode: 'instruct' as const, maxIterations: 6, webSearchProvider: 'disabled' as const,
    approvalForFileOps: true, approvalForCommands: true }
  const bridge: AgentBridge = {
    emit: e => events.push(e), requestApproval: async name => { approvals.push(name); return true },
    getSession: () => session, saveSession: saved => { Object.assign(session, saved) }, getConfig: () => cfg,
    getApiUrl: () => `http://${name}.invalid/v1/chat/completions`, getCtxSize: () => 65536,
    setCtxSize() {}, queryActualCtxSize: async () => {}, isCancelRequested: () => false, notifyWorkspaceChanged() {},
  }
  const engine = trackedEngine(bridge)
  return { ws, session, events, cfg, approvals, engine, bridge }
}
function stream(delta: unknown, finish = 'stop') {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`)
}
function call(name: string, args: unknown, id = 'call-1', index = 0) {
  return { index, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}
function transport(action: (url: string, body: any, signal: AbortSignal) => Response | Promise<Response>) {
  vi.stubGlobal('fetch', async (url: string, options: any) => {
    const body = JSON.parse(options.body)
    if (url.endsWith('/tokenize')) return Response.json({ tokens: Array(Math.max(1, Math.ceil(body.content.length / 4))).fill(1) })
    return action(url, body, options.signal)
  })
}

it('does not prune history or retry a grammar failure and projects bounded schemas before sending', async () => {
  const f=fixture('grammar-failure');f.cfg.appLanguage='ru'
  f.session.messages=[{role:'system',content:f.cfg.systemPrompt},{role:'user',content:'Сохрани важное ограничение проекта.'},{role:'assistant',content:'Историческое наблюдение NONCE_PRESERVED.'}]
  const original=structuredClone(f.session.messages)
  let requests=0
  transport((_url,body)=>{
    requests++
    const verify=body.tools.find((t:any)=>t.function.name==='verify_task')
    expect(verify.function.parameters.properties.checks.maxItems).toBeUndefined()
    expect(verify.function.parameters.properties.checks.items.properties.expected.maxLength).toBeUndefined()
    return Response.json({error:{code:400,message:'Failed to initialize samplers: failed to parse grammar',type:'invalid_request_error'}},{status:400})
  })
  expect(await f.engine.run('Продолжи проверку.',f.ws)).toContain('история сохранена')
  expect(requests).toBe(1)
  expect(f.session.messages).toEqual(expect.arrayContaining(original.filter(m=>m.role!=='system')))
  expect(f.events.filter(e=>e.type==='status').map(e=>e.content).join('\n')).not.toContain('Ошибка контекста')
  expect(f.session.task?.status).toBe('failed')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([400, 500])('does not prune or repeat unrelated HTTP %i failures', async status => {
    const f=fixture('request-failure-'+status)
    f.session.messages=[{role:'system',content:f.cfg.systemPrompt},{role:'user',content:'Prior constraint NONCE_HTTP_HISTORY'},{role:'assistant',content:'Acknowledged'}]
    let requests=0
    transport(()=>{requests++;return Response.json({error:{message:'Invalid sampler configuration'}},{status})})
    expect(await f.engine.run('Continue the task',f.ws)).toContain('LLM request failed: HTTP '+status)
    expect(requests).toBe(1)
    expect(f.session.messages.some(m=>String(m.content).includes('NONCE_HTTP_HISTORY'))).toBe(true)
    expect(f.events.filter(e=>e.type==='status').map(e=>e.content).join('\n')).not.toContain('Ошибка контекста')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('still recovers genuine context overflow using a recalculated output budget', async () => {
  const f=fixture('real-context-overflow')
  let context=65536,requests=0,firstMax=0
  f.bridge.getCtxSize=()=>context;f.bridge.setCtxSize=value=>{context=value}
  transport((_url,body)=>{
    if(++requests===1) {firstMax=body.max_tokens;return Response.json({error:{message:'request exceeds the available context size',n_ctx:8192}},{status:400})}
    expect(body.max_tokens).toBeLessThan(firstMax)
    expect(body.max_tokens).toBeLessThan(8192)
    return stream({content:'Recovered correctly.'})
  })
  expect(await f.engine.run('Answer briefly.',f.ws)).toBe('Recovered correctly.')
  expect(requests).toBe(2);expect(context).toBe(8192)
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('runs two production loops concurrently without mixing files, config, endpoints or events', async () => {
  const a = fixture('alpha'), b = fixture('bravo')
  a.session.id = 'copied-session'; b.session.id = 'copied-session'
  fs.writeFileSync(path.join(a.ws, 'input.txt'), 'NONCE_ALPHA'); fs.writeFileSync(path.join(b.ws, 'input.txt'), 'NONCE_BRAVO')
  a.cfg.temperature = 0.11; b.cfg.temperature = 0.89
  let arrived = 0, release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const snapshots: { url: string; temperature: number; endpoint: string }[] = []
  transport(async (url, body) => {
    if (!body.messages.some((m: any) => m.role === 'tool')) {
      if (++arrived === 2) release()
      await barrier
      snapshots.push({ url, temperature: get('temperature'), endpoint: getLlmBase() })
      getSourceTracker('copied-session').add({ title: url, url: getLlmBase(), sourceTool: 'fixture' })
      return stream({ tool_calls: [call('read_file', { path: 'input.txt' })] }, 'tool_calls')
    }
    const result = body.messages.findLast((m: any) => m.role === 'tool').content
    return stream({ content: result.includes('NONCE_ALPHA') ? 'Answer NONCE_ALPHA' : 'Answer NONCE_BRAVO' })
  })
  expect(await Promise.all([a.engine.run('Read input.txt', a.ws), b.engine.run('Read input.txt', b.ws)]))
    .toEqual(['Answer NONCE_ALPHA', 'Answer NONCE_BRAVO'])
  expect(snapshots).toContainEqual({ url: a.bridge.getApiUrl(), temperature: 0.11, endpoint: 'http://alpha.invalid' })
  expect(snapshots).toContainEqual({ url: b.bridge.getApiUrl(), temperature: 0.89, endpoint: 'http://bravo.invalid' })
  expect(JSON.stringify(a.events)).not.toContain('NONCE_BRAVO')
  expect(JSON.stringify(b.session.messages)).not.toContain('NONCE_ALPHA')
  expect(a.engine.isRunning || b.engine.isRunning).toBe(false)
  expect(getSourceTracker('copied-session', a.ws).getAll().map(s => s.url)).toEqual(['http://alpha.invalid'])
  expect(getSourceTracker('copied-session', b.ws).getAll().map(s => s.url)).toEqual(['http://bravo.invalid'])
})

it('cancels only its own pending stream and refuses a competing run of the same session', async () => {
  const a = fixture('cancelone'), b = fixture('survivor')
  let ready!: () => void; const started = new Promise<void>(resolve => { ready = resolve })
  transport((url, _body, signal) => {
    if (url.includes('survivor')) return stream({ content: 'Still running correctly' })
    ready()
    return new Promise((_resolve, reject) => {
      if (signal.aborted) reject(new DOMException('Aborted', 'AbortError'))
      else signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
  })
  const pending = a.engine.run('Wait', a.ws)
  await started
  await expect(trackedEngine(a.bridge).run('Race', a.ws)).rejects.toThrow('session is already running')
  a.engine.cancel()
  expect(await pending).toBe('Canceled')
  expect(await b.engine.run('Continue', b.ws)).toBe('Still running correctly')
})

it.each(['native', 'text'])('validates %s calls before approval or file effects and preserves call/result pairing', async mode => {
  const f = fixture(`invalid-${mode}`)
  let turn = 0
  transport((_url, body) => {
    if (turn++ === 0) return mode === 'native'
      ? stream({ tool_calls: [call('write_file', { path: 'no.txt', content: 42 })] }, 'tool_calls')
      : stream({ content: '{"name":"write_file","arguments":{"path":"no.txt","content":42}}' })
    expect(body.messages.some((m: any) => /must be string/.test(m.content ?? ''))).toBe(true)
    return stream({ content: 'Invalid call corrected.' })
  })
  await f.engine.run('Write', f.ws)
  expect(f.approvals).toEqual([])
  expect(fs.existsSync(path.join(f.ws, 'no.txt'))).toBe(false)
  expect(f.events.find(e => e.type === 'tool_outcome')?.toolOutcome).toMatchObject({ errorCode: 'invalid_arguments' })
})

it.each(['length', 'content_filter'])('never executes a tool call from a generation stopped by %s', async reason => {
  const f = fixture('truncated'); let turn = 0
  transport(() => turn++ === 0
    ? stream({ tool_calls: [call('write_file', { path: 'partial.txt', content: 'partial' })] }, reason)
    : stream({ content: 'Retry without writing.' }))
  expect(await f.engine.run('Do task', f.ws)).toBe('Retry without writing.')
  expect(fs.existsSync(path.join(f.ws, 'partial.txt'))).toBe(false)
  expect(f.approvals).toEqual([])
})

it('preserves string lexemes in schema-aware XML recovery instead of coercing IDs and document text', async () => {
  const f = fixture('xml-string'); let turn = 0
  transport(() => turn++ === 0
    ? stream({ content: '<tool_call><function=write_file><parameter=path>0012</parameter><parameter=content>{"count":42}</parameter></function></tool_call>' })
    : stream({ content: 'Written' }))
  expect(await f.engine.run('Write', f.ws)).toBe('Written')
  expect(fs.readFileSync(path.join(f.ws, '0012'), 'utf8')).toBe('{"count":42}')
})

it('cancels a pending approval without waiting for UI or executing a late-approved write', async () => {
  const f = fixture('approval-cancel')
  let ready!: () => void, approve!: (value: boolean) => void
  const pendingApproval = new Promise<void>(resolve => { ready = resolve })
  f.bridge.requestApproval = async () => {
    ready()
    return new Promise<boolean>(resolve => { approve = resolve })
  }
  transport(() => stream({ tool_calls: [call('write_file', { path: 'late.txt', content: 'must not write' })] }, 'tool_calls'))
  const result = f.engine.run('Write', f.ws)
  await pendingApproval
  f.engine.cancel()
  expect(await result).toBe('Canceled')
  approve(true)
  await Promise.resolve()
  expect(fs.existsSync(path.join(f.ws, 'late.txt'))).toBe(false)
  expect(f.events.find(e => e.type === 'tool_outcome')?.toolOutcome).toMatchObject({ errorCode: 'canceled' })
})

it('keeps enum and array constraints in compact model-facing tool schemas', async () => {
  const f = fixture('compact-schema'); f.bridge.getCtxSize = () => 8192
  transport((_url, body) => {
    if (!body.tools.some((t: any) => t.function.name === 'record_evidence')) return stream({ tool_calls: [call('discover_tools', { tool_names: ['record_evidence', 'plan_research'] })] }, 'tool_calls')
    const evidence = body.tools.find((t: any) => t.function.name === 'record_evidence').function.parameters
    expect(evidence.properties.confidence.enum).toContain('speculative')
    const report = body.tools.find((t: any) => t.function.name === 'plan_research').function.parameters
    expect(report.properties.sub_questions.items).toEqual({ type: 'string' })
    return stream({ content: 'Compact schema checked' })
  })
  expect(await f.engine.run('Check', f.ws)).toBe('Compact schema checked')
})

it('keeps duplicate native calls out of persisted call/result pairs', async () => {
  const f = fixture('duplicates'); let turn = 0
  fs.writeFileSync(path.join(f.ws, 'input.txt'), 'READ_ONCE')
  transport((_url, body) => {
    if (turn++ === 0) return stream({ tool_calls: [call('read_file', { path: 'input.txt' }, 'a'), call('read_file', { path: 'input.txt' }, 'b', 1)] }, 'tool_calls')
    const calls = body.messages.flatMap((m: any) => m.tool_calls ?? [])
    const results = body.messages.filter((m: any) => m.role === 'tool')
    expect(calls.map((c: any) => c.id).sort()).toEqual(results.map((m: any) => m.tool_call_id).sort())
    return stream({ content: 'Done' })
  })
  await f.engine.run('Read once', f.ws)
  expect(f.events.filter(e => e.type === 'tool_outcome')).toHaveLength(1)
})

it('persists concurrent debounced updates for both sessions instead of overwriting one pending slot', async () => {
  const a = fixture('savea'), b = fixture('saveb')
  createSession(a.ws); createSession(b.ws)
  const sa = getActiveSession(a.ws), sb = getActiveSession(b.ws)
  sa.title = 'PERSIST_ALPHA'; sb.title = 'PERSIST_BRAVO'
  updateSessionFromWorker(sa); updateSessionFromWorker(sb)
  await new Promise(resolve => setTimeout(resolve, 1150))
  expect(JSON.parse(fs.readFileSync(getSessionPathForWorker(a.ws, sa.id), 'utf8')).title).toBe('PERSIST_ALPHA')
  expect(JSON.parse(fs.readFileSync(getSessionPathForWorker(b.ws, sb.id), 'utf8')).title).toBe('PERSIST_BRAVO')
})

it('keeps nested asynchronous configuration snapshots separate', async () => {
  const base = load()
  const first = withRunConfig({ ...base, temperature: 0.1 }, async () => {
    await Promise.resolve()
    await withRunConfig({ ...base, temperature: 0.7 }, async () => { expect(get('temperature')).toBe(0.7) })
    return get('temperature')
  })
  expect(await first).toBe(0.1)
})

it('surfaces a failed production checkpoint and allows an explicit save retry', () => {
  const f = fixture('checkpoint-failure')
  createSession(f.ws)
  const session = getActiveSession(f.ws)
  const file = getSessionPathForWorker(f.ws, session.id)
  const previous = fs.readFileSync(file, 'utf8')
  session.title = 'Retry preserves this title'
  const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('injected checkpoint failure') })
  try {
    expect(() => updateSessionFromWorker(session, true)).toThrow('injected checkpoint failure')
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
  } finally { rename.mockRestore() }
  updateSessionFromWorker(session, true)
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).title).toBe(session.title)
})

it('persists steering and follow-up, applies steering only after the current tool batch, and drains follow-up at completion', async () => {
  const f = fixture('durable-queue')
  fs.writeFileSync(path.join(f.ws, 'input.txt'), 'QUEUE_SOURCE')
  let turn = 0
  transport((_url, body) => {
    if (turn++ === 0) {
      f.engine.enqueue('STEER_NEW_DIRECTION', 'steer', 'steer-id')
      f.engine.enqueue('FOLLOWUP_SECOND_TASK', 'followup', 'follow-id')
      f.engine.enqueue('FOLLOWUP_SECOND_TASK', 'followup', 'follow-id')
      expect(body.messages.some((m: any) => m.content === 'STEER_NEW_DIRECTION')).toBe(false)
      return stream({ tool_calls: [call('read_file', { path: 'input.txt' })] }, 'tool_calls')
    }
    if (turn === 2) {
      const roles = body.messages.filter((m: any) => m.role !== 'system')
      const resultIndex = roles.findIndex((m: any) => m.role === 'tool')
      const steerIndex = roles.findIndex((m: any) => m.content === 'STEER_NEW_DIRECTION')
      expect(resultIndex).toBeLessThan(steerIndex)
      expect(body.messages.some((m: any) => m.content === 'FOLLOWUP_SECOND_TASK')).toBe(false)
      return stream({ content: 'First task complete' })
    }
    expect(body.messages.filter((m: any) => m.content === 'FOLLOWUP_SECOND_TASK')).toHaveLength(1)
    return stream({ content: 'Second task complete' })
  })
  expect(await f.engine.run('Start', f.ws)).toBe('Second task complete')
  expect(f.events.filter(e => e.type === 'inbox_applied').flatMap(e => e.inbox ?? []).map(m => m.id))
    .toEqual(['steer-id', 'follow-id'])
})

it('keeps canceled queued input on disk for an explicit later continuation', async () => {
  const f = fixture('queue-cancel')
  transport((_url, _body, signal) => {
    f.engine.enqueue('PERSIST_AFTER_STOP', 'followup', 'saved-followup')
    f.engine.cancel()
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  })
  expect(await f.engine.run('Start', f.ws)).toBe('Canceled')
  const { inspectAgentJournal } = await import('../electron/durable-run')
  expect(inspectAgentJournal(f.ws, f.session.id).inbox.map(m => m.text)).toEqual(['PERSIST_AFTER_STOP'])
  let count = 0
  transport((_url, body) => {
    if (count++ === 0) return stream({ content: 'Resumed original task' })
    expect(body.messages.some((m: any) => m.content === 'PERSIST_AFTER_STOP')).toBe(true)
    return stream({ content: 'Follow-up recovered' })
  })
  expect(await f.engine.run('Continue', f.ws)).toBe('Follow-up recovered')
  expect(inspectAgentJournal(f.ws, f.session.id).inbox).toEqual([])
})

it.each(['eof', 'malformed', 'server-error', 'unknown-finish'])('rejects %s stream completion before executing accumulated tools and clears idle timers', async variant => {
  const f = fixture(`stream-${variant}`)
  const first = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [call('write_file', { path: 'must-not-exist.txt', content: 'partial' })] } }] })}\n\n`
  const tail = variant === 'eof' ? '' : variant === 'unknown-finish' ? 'data: {"choices":[{"delta":{},"finish_reason":"error"}]}\n\ndata: [DONE]\n\n' : variant === 'malformed' ? 'data: {malformed\n\ndata: [DONE]\n\n'
    : 'data: {"error":{"message":"backend failed"}}\n\ndata: [DONE]\n\n'
  transport(() => new Response(first + tail))
  vi.useFakeTimers()
  try {
    expect(await f.engine.run('Write safely', f.ws)).toMatch(/^Error:/)
    expect(f.approvals).toEqual([])
    expect(fs.existsSync(path.join(f.ws, 'must-not-exist.txt'))).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('finishes at DONE without waiting for an open connection and cancels its reader', async () => {
  const f = fixture('stream-done-open'); let canceled = false
  transport(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Terminal received"}}]}\n\ndata: [DONE]\n\n'))
    }, cancel() { canceled = true },
  })))
  expect(await f.engine.run('Answer', f.ws)).toBe('Terminal received')
  expect(canceled).toBe(true)
}, 3000)

it('parses a compact SSE final event without a trailing newline', async () => {
  const f = fixture('stream-final-no-lf')
  transport(() => new Response('data:{"choices":[{"delta":{"content":"Complete final event"},"finish_reason":"stop"}]}'))
  expect(await f.engine.run('Answer', f.ws)).toBe('Complete final event')
})

it.each(['missing', 'duplicate'])('assigns unique nonempty IDs to %s provider tool calls', async mode => {
  const f = fixture(`provider-ids-${mode}`); let turn = 0
  fs.writeFileSync(path.join(f.ws, 'a.txt'), 'NONCE_A'); fs.writeFileSync(path.join(f.ws, 'b.txt'), 'NONCE_B')
  transport((_url, body) => {
    if (turn++ === 0) {
      const calls: any[] = [call('read_file', { path: 'a.txt' }, 'same', 0), call('read_file', { path: 'b.txt' }, 'same', 1)]
      if (mode === 'missing') for (const c of calls) delete c.id
      return stream({ tool_calls: calls }, 'tool_calls')
    }
    const calls = body.messages.flatMap((m: any) => m.tool_calls ?? []), results = body.messages.filter((m: any) => m.role === 'tool')
    expect(calls).toHaveLength(2); expect(new Set(calls.map((c: any) => c.id)).size).toBe(2)
    for (const c of calls) {
      expect(c.id).toBeTruthy()
      const args = JSON.parse(c.function.arguments)
      expect(results.find((r: any) => r.tool_call_id === c.id)?.content).toContain(args.path === 'a.txt' ? 'NONCE_A' : 'NONCE_B')
    }
    return stream({ content: 'Both reads preserved' })
  })
  expect(await f.engine.run('Read both files', f.ws)).toBe('Both reads preserved')
})

it('writes a tool-shaped JSON example as content instead of executing it as a second action', async () => {
  const f = fixture('nested-call-data'); let turn = 0
  const embedded = JSON.stringify({ name: 'execute_command', arguments: { command: 'MUST_NEVER_EXECUTE' } })
  transport(() => turn++ === 0
    ? stream({ content: `<tool_call><function=write_file><parameter=path>example.txt</parameter><parameter=content>${embedded}</parameter></function></tool_call>` })
    : stream({ content: 'Example written' }))
  expect(await f.engine.run('Save the example', f.ws)).toBe('Example written')
  expect(fs.readFileSync(path.join(f.ws, 'example.txt'), 'utf8')).toBe(embedded)
  expect(f.events.filter(e => e.type === 'tool_call').map(e => e.name)).toEqual(['write_file'])
})

it('does not suppress reads of an existing file after its attempted overwrite was denied', async () => {
  const f = fixture('denied-write-read'); let turn = 0
  fs.writeFileSync(path.join(f.ws, 'existing.txt'), 'OLD_NOT_CREATED')
  f.bridge.requestApproval = async () => false
  transport((_url, body) => {
    if (turn++ === 0) return stream({ tool_calls: [call('write_file', { path: 'existing.txt', content: 'NEW' })] }, 'tool_calls')
    const results = body.messages.filter((m: any) => m.role === 'tool')
    if (turn > 2) expect(results.at(-1).content).toContain('OLD_NOT_CREATED')
    return turn <= 4 ? stream({ tool_calls: [call('read_file', { path: 'existing.txt', limit: turn }, `read-${turn}`)] }, 'tool_calls')
      : stream({ content: 'Old contents verified' })
  })
  expect(await f.engine.run('Check the file', f.ws)).toBe('Old contents verified')
  expect(f.events.filter(e => e.type === 'tool_result' && e.name === 'read_file')).toHaveLength(3)
  expect(fs.readFileSync(path.join(f.ws, 'existing.txt'), 'utf8')).toBe('OLD_NOT_CREATED')
})

it('requires discovery for deferred managed tools and retains approvals after activation', async () => {
  const f = fixture('phase-discovery'); const out = '.research/phase-test'
  const { ensureResearchRunSpec } = await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws, out, { state: 'EVIDENCE', thresholds: { requireQualityPass: true } })
  f.session.researchOutputDir = out; f.cfg.maxIterations = 4
  let turn = 0
  transport((_url, body) => {
    if (turn++ === 0) {
      expect(body.tools.length).toBeLessThan(30)
      expect(body.tools.some((t: any) => t.function.name === 'write_file')).toBe(false)
      return stream({ tool_calls: [call('write_file', { path: 'notes.txt', content: 'must be deferred' })] }, 'tool_calls')
    }
    if (turn === 2) {
      expect(body.messages.at(-1)?.content ?? '').not.toBe('must be deferred')
      expect(body.messages.some((m: any) => /deferred/.test(m.content ?? ''))).toBe(true)
      return stream({ tool_calls: [call('discover_tools', { tool_names: ['write_file'] })] }, 'tool_calls')
    }
    if (turn === 3) {
      expect(body.tools.some((t: any) => t.function.name === 'write_file')).toBe(true)
      return stream({ tool_calls: [call('write_file', { path: 'notes.txt', content: 'Activated with approval' })] }, 'tool_calls')
    }
    return stream({ content: 'Notes saved, research still incomplete.' })
  })
  await f.engine.run('Save independent notes for this managed task', f.ws)
  expect(fs.readFileSync(path.join(f.ws, 'notes.txt'), 'utf8')).toBe('Activated with approval')
  expect(f.approvals).toEqual(['write_file'])
  expect(f.events.find(e => e.type === 'tool_outcome' && e.toolOutcome?.errorCode === 'inactive_tool')).toBeTruthy()
})

it('keeps the previous managed research request as the next request prefix, including observed state',async()=>{
  const f=fixture('persistent-research-prefix'),out='.research/prefix'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'EVIDENCE',thresholds:{requireQualityPass:true}})
  f.session.researchOutputDir=out;f.cfg.maxIterations=2
  fs.writeFileSync(path.join(f.ws,'note.txt'),'Observed source text')
  let first:any[]|undefined,turn=0
  transport((_url,body)=>{
    if(turn++===0) {
      first=structuredClone(body.messages)
      expect(first!.at(-1).content).toContain('[Runtime observations')
      return stream({tool_calls:[call('read_file',{path:'note.txt'})]},'tool_calls')
    }
    expect(body.messages.slice(0,first!.length)).toEqual(first)
    expect(body.messages.some((m:any)=>m.role==='tool'&&m.content.includes('Observed source text'))).toBe(true)
    return stream({content:'Partial research; more evidence is needed.'})
  })
  await f.engine.run('Continue the managed research',f.ws)
  expect(turn).toBe(2)
})

it('pauses alternating read/check loops on unchanged citation blockers without fabricating a report',async()=>{
  const f=fixture('research-stagnation'),out='.research/stalled'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'GATES_FAILED'})
  writeQualityGateSnapshot(f.ws,out,[{gate:'claim_support',passed:false,score:0,blockers:['C-123: Quotation not found in linked source'],warnings:[]}])
  f.session.researchOutputDir=out;f.cfg.maxIterations=20
  for(let i=0;i<3;i++)fs.writeFileSync(path.join(f.ws,`source-${i}.txt`),'Read source but no supporting passage for the disputed claim.')
  let turn=0
  transport((_url,body)=>{
    expect(body.tools.some((t:any)=>t.function.name==='repair_evidence_quotes')).toBe(true)
    return stream({tool_calls:[call('read_file',{path:`source-${turn++%3}.txt`},'read-'+turn)]},'tool_calls')
  })
  const response=await f.engine.run('Continue the managed research',f.ws)
  expect(turn).toBe(6)
  expect(response).toContain('six iterations')
  expect(f.session.task?.status).toBe('blocked')
  expect(fs.existsSync(path.join(f.ws,out,'report.md'))).toBe(false)
})

it('refreshes the loadout after a successful phase-changing tool', async () => {
  const f = fixture('phase-transition'), out = '.research/transition'
  const { ensureResearchRunSpec } = await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws, out, { state: 'INIT' }); f.session.researchOutputDir = out; f.cfg.maxIterations = 2
  let turn = 0
  transport((_url, body) => {
    if (turn++ === 0) {
      expect(body.tools.some((t: any) => t.function.name === 'search_arxiv')).toBe(false)
      return stream({ tool_calls: [call('plan_research', { question: 'Controlled phase transition', sub_questions: ['Q1 compare methods'], output_dir: out })] }, 'tool_calls')
    }
    expect(body.tools.some((t: any) => t.function.name === 'search_arxiv')).toBe(true)
    expect(body.tools.some((t: any) => t.function.name === 'build_corpus')).toBe(true)
    return stream({ content: 'Next phase reached' })
  })
  await f.engine.run('Create a research plan', f.ws)
  expect(f.events.filter(e => e.type === 'tool_loadout').map(e => e.toolLoadout?.phase)).toContain('PLANNED')
})

it('fails before inference when protected instructions and input cannot fit, without trimming policy', async () => {
  const f = fixture('context-impossible'); f.bridge.getCtxSize = () => 8192
  const policy = 'KEEP THIS SYSTEM POLICY EXACT'
  f.session.messages = [{ role: 'system', content: policy }]; f.session.projectContextAdded = true
  let modelCalls = 0
  transport(() => { modelCalls++; return stream({ content: 'must not run' }) })
  await expect(f.engine.run('X'.repeat(100000), f.ws)).rejects.toThrow('Context too small')
  expect(modelCalls).toBe(0); expect(f.session.messages[0].content).toBe(policy)
})

it('preserves the system prefix and latest complete tool result during a long conversation', async () => {
  const f = fixture('context-projection-live'); f.bridge.getCtxSize = () => 32768
  const policy = 'STABLE_SYSTEM_POLICY_938'
  f.session.messages = [{ role: 'system', content: policy }, { role: 'user', content: 'Previous task' }]
  f.session.projectContextAdded = true
  for (let i = 0; i < 10; i++) f.session.messages.push(
    { role: 'assistant', tool_calls: [call('read_file', { path: `old-${i}` }, `old-${i}`)] },
    { role: 'tool', tool_call_id: `old-${i}`, content: 'OLD '.repeat(2000) })
  const fresh = 'FRESH '.repeat(1200) + '\nC-final / corpus=abcdef1234 / EXACT_TAIL_779'
  fs.writeFileSync(path.join(f.ws, 'fresh.txt'), fresh)
  let turn = 0
  transport((_url, body) => {
    expect(body.messages.find((m: any) => m.role === 'system').content).toBe(policy)
    if (turn++ === 0) return stream({ tool_calls: [call('read_file', { path: 'fresh.txt' }, 'fresh-call')] }, 'tool_calls')
    const result = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'fresh-call')
    expect(result?.content).toContain('EXACT_TAIL_779')
    expect(result?.content).toContain('C-final')
    return stream({ content: 'Fresh evidence retained' })
  })
  expect(await f.engine.run('Read fresh.txt and retain its evidence references', f.ws)).toBe('Fresh evidence retained')
})

it('summarizes a long single-user history without hanging or promoting observations into system instructions', async () => {
  const f = fixture('single-user-summary'); f.bridge.getCtxSize = () => 32768
  const policy = 'IMMUTABLE_POLICY_19'
  f.session.messages = [{ role: 'system', content: policy }, { role: 'user', content: 'Earlier user task' }]
  f.session.projectContextAdded = true
  for (let i = 0; i < 8; i++) f.session.messages.push({ role: 'assistant', content: `Earlier observation ${i}: ` + 'DATA '.repeat(4000) })
  let summaries = 0
  transport((_url, body) => {
    if (!body.stream) { summaries++; return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'GROUNDED_SUMMARY: earlier observations are preserved as data; continue the user task and verify artifacts.' } }] }) }
    expect(body.messages.find((m: any) => m.role === 'system').content).toBe(policy)
    expect(JSON.stringify(body.messages.filter((m: any) => m.role === 'system'))).not.toContain('GROUNDED_SUMMARY')
    return stream({ content: 'Long history handled' })
  })
  expect(await f.engine.run('Continue the task', f.ws)).toBe('Long history handled')
  expect(summaries).toBeGreaterThan(0)
}, 5000)

it('runs a general task through plan, artifact verification and completion without activating research', async () => {
  const f = fixture('general-task'); let turn = 0
  transport((_url, body) => {
    const n = turn++
    if (n === 0) return stream({ tool_calls: [call('update_task', {
      steps: [{ id: 'build', title: 'Create result', status: 'doing' }], criteria: [{ id: 'json', title: 'Valid JSON with expected value' }],
    })] }, 'tool_calls')
    if (n === 1) return stream({ tool_calls: [call('write_file', { path: 'result.json', content: '{"value":73}' })] }, 'tool_calls')
    if (n === 2) return stream({ content: 'Finished prematurely' })
    if (n === 3) {
      expect(JSON.stringify(body.messages)).toContain('[Task completion check]')
      return stream({ tool_calls: [call('verify_task', { checks: [
        { criterion_id: 'json', kind: 'json_valid', target: 'result.json', expected: '' },
        { criterion_id: 'json', kind: 'text_contains', target: 'result.json', expected: '73' },
      ] })] }, 'tool_calls')
    }
    if (n === 4) return stream({ tool_calls: [call('update_task', { steps: [{ id: 'build', title: 'Create result', status: 'done' }] })] }, 'tool_calls')
    return stream({ content: 'Result created and checked.' })
  })
  expect(await f.engine.run('Create and check result.json', f.ws)).toBe('Result created and checked.')
  expect(f.session.task).toMatchObject({ protocol: 'general', status: 'completed', completion: 'checks_passed' })
  expect(f.session.task!.checks.every(c => c.passed)).toBe(true)
  expect(f.session.researchOutputDir).toBeFalsy()
  expect(f.events.filter(e => e.type === 'task_state').length).toBeGreaterThan(2)
  expect(f.approvals).toEqual(['write_file'])
})
it('stops honestly after bounded ignored completion checks and resumes the same general task', async () => {
  const f = fixture('task-incomplete'); let turn = 0
  transport(() => turn++ === 0 ? stream({ tool_calls: [call('update_task', { criteria: [{ id: 'missing', title: 'Output exists' }] })] }, 'tool_calls') : stream({ content: 'Everything done' }))
  const text = await f.engine.run('Create output', f.ws)
  expect(turn).toBe(4)
  expect(text).toContain('Task remains incomplete')
  expect(f.session.task).toMatchObject({ status: 'blocked', completion: 'partial' })
  const id = f.session.task!.id
  transport(() => stream({ tool_calls: [call('update_task', { status: 'awaiting_input', reason: 'Which output format should be used?' })] }, 'tool_calls'))
  f.cfg.maxIterations = 1
  await f.engine.run('Продолжи', f.ws)
  expect(f.session.task!.id).toBe(id)
  expect(f.session.task!.criteria[0].id).toBe('missing')
})
it('handles simple answers without forcing plans, checks or an extra model call', async () => {
  const f = fixture('simple-answer'); let calls = 0
  transport(() => { calls++; return stream({ content: 'Four.' }) })
  expect(await f.engine.run('What is two plus two?', f.ws)).toBe('Four.')
  expect(calls).toBe(1)
  expect(f.session.task).toMatchObject({ status: 'completed', completion: 'answered' })
})
it('archives the previous task for an unrelated request and does not leak its criteria', async () => {
  const f = fixture('task-history')
  transport(() => stream({ content: 'First answer' }))
  await f.engine.run('First task', f.ws)
  const first = f.session.task!.id
  transport(() => stream({ content: 'Second answer' }))
  await f.engine.run('A different task', f.ws)
  expect(f.session.task!.id).not.toBe(first)
  expect(f.session.taskHistory).toHaveLength(1)
  expect(f.session.taskHistory![0].id).toBe(first)
})

it('repairs a failed real command and verifies the latest successful observation', async () => {
  const f = fixture('task-command'); let turn = 0
  const command = (code: string) => `"${process.execPath}" -e "${code}"`
  transport(() => {
    const n = turn++
    if (n === 0) return stream({ tool_calls: [call('update_task', { criteria: [{ id: 'test', title: 'Self-test passes' }] })] }, 'tool_calls')
    if (n === 1) return stream({ tool_calls: [call('execute_command', { command: command('process.exit(7)') })] }, 'tool_calls')
    if (n === 2) {
      expect(f.session.task!.observations.at(-1)).toMatchObject({ tool: 'execute_command', ok: false })
      return stream({ tool_calls: [call('execute_command', { command: command("console.log('SELFTEST_PASS')") })] }, 'tool_calls')
    }
    if (n === 3) return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'test', kind: 'tool_succeeded',
      target: f.session.task!.observations.at(-1)!.id, expected: 'SELFTEST_PASS' }] })] }, 'tool_calls')
    return stream({ content: 'Self-test repaired and checked.' })
  })
  expect(await f.engine.run('Run and verify the self-test', f.ws)).toBe('Self-test repaired and checked.')
  expect(f.session.task).toMatchObject({ status: 'completed', completion: 'checks_passed' })
  expect(f.events.filter(e => e.type === 'tool_outcome' && e.name === 'execute_command').map(e => e.toolOutcome!.isError)).toEqual([true, false])
})

it.each(['native', 'text'])('enforces a task review barrier for %s calls, including later tools in the same batch', async mode => {
  const f = fixture('task-pause-' + mode); let requests = 0
  f.cfg.maxIterations = 1
  transport(() => {
    requests++
    const args = { status: 'awaiting_input', reason: 'Which format should I use?' }
    return mode === 'native' ? stream({ tool_calls: [call('update_task', args, 'pause', 0), call('write_file', { path: 'too-late.txt', content: 'no' }, 'late', 1)] }, 'tool_calls')
      : stream({ content: JSON.stringify({ name: 'update_task', arguments: args }) + '\n' + JSON.stringify({ name: 'write_file', arguments: { path: 'too-late.txt', content: 'no' } }) })
  })
  expect(await f.engine.run('Prepare a deliverable', f.ws)).toBe('Which format should I use?')
  expect(f.session.task).toMatchObject({ status: 'awaiting_input', completion: 'partial' })
  expect(fs.existsSync(path.join(f.ws, 'too-late.txt'))).toBe(false)
  expect(f.approvals).toEqual([])
  expect(requests).toBe(1)
})

it('keeps acceptance criteria and objective when the user answers a clarification without saying continue', async () => {
  const f = fixture('task-answer'); let turn = 0
  transport(() => stream({ tool_calls: [call('update_task', { criteria: [{ id: 'output', title: 'The result exists' }], status: 'awaiting_input', reason: 'Which format?' })] }, 'tool_calls'))
  expect(await f.engine.run('Prepare a result file', f.ws)).toBe('Which format?')
  const id = f.session.task!.id
  transport(() => {
    if (turn++ === 0) {
      expect(f.session.task).toMatchObject({ id, objective: 'Prepare a result file', criteria: [{ id: 'output', title: 'The result exists' }], directions: ['JSON'] })
      return stream({ tool_calls: [call('write_file', { path: 'result.json', content: '{}' })] }, 'tool_calls')
    }
    if (turn === 2) return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'output', kind: 'json_valid', target: 'result.json', expected: '' }] })] }, 'tool_calls')
    return stream({ content: 'Result prepared.' })
  })
  expect(await f.engine.run('JSON', f.ws)).toBe('Result prepared.')
  expect(f.session.task).toMatchObject({ id, status: 'completed', completion: 'checks_passed' })
  expect(f.session.taskHistory ?? []).toHaveLength(0)
})

it('runs a new ordinary task after completed research without letting the old report satisfy it', async () => {
  const f = fixture('after-research'), out = '.research/finished'
  const { ensureResearchRunSpec } = await import('../electron/research-workflow')
  const { writeQualityGateSnapshot } = await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws, out, { state: 'REPORT_READY' })
  fs.writeFileSync(path.join(f.ws, out, 'report.md'), '# Finished report')
  writeQualityGateSnapshot(f.ws, out, [{ gate: 'claim_support', passed: true, blockers: [], warnings: [] }])
  f.session.researchOutputDir = out
  fs.writeFileSync(path.join(f.ws, 'audit.txt'), 'NEW_TASK_NONCE')
  let turn = 0
  transport((_url, body) => {
    expect(JSON.stringify(body.messages)).not.toContain('Research state —')
    if (turn++ === 0) return stream({ tool_calls: [call('read_file', { path: 'audit.txt' })] }, 'tool_calls')
    return stream({ content: 'NEW_TASK_NONCE' })
  })
  expect(await f.engine.run('Read the audit file as a separate task.', f.ws)).toBe('NEW_TASK_NONCE')
  expect(f.session.task).toMatchObject({ protocol: 'general', completion: 'answered' })
  transport(() => stream({ content: 'Audit follow-up.' }))
  await f.engine.run('Continue the audit task', f.ws)
  expect(f.session.task!.protocol).toBe('general')
  expect(f.session.researchOutputDir).toBe(out)
  expect(fs.readFileSync(path.join(f.ws, out, 'report.md'), 'utf8')).toBe('# Finished report')
})
it('honors explicit general protocol even when an unfinished research run is pinned', async () => {
  const f = fixture('explicit-general')
  f.session.researchOutputDir = '.research/unfinished'
  transport(() => stream({ content: 'An ordinary answer.' }))
  expect(await f.engine.run('Answer this question', f.ws, { protocol: 'general' })).toBe('An ordinary answer.')
  expect(f.session.task!.protocol).toBe('general')
})
it('does not allow passing research gates to bypass declared task criteria', async () => {
  const f = fixture('research-task-criteria'), out = '.research/finished'
  const { ensureResearchRunSpec } = await import('../electron/research-workflow')
  const { writeQualityGateSnapshot } = await import('../electron/quality-gates')
  const { beginTask, updateTask } = await import('../electron/task-state')
  ensureResearchRunSpec(f.ws, out, { state: 'REPORT_READY' })
  fs.writeFileSync(path.join(f.ws, out, 'report.md'), '# Finished report')
  writeQualityGateSnapshot(f.ws, out, [{ gate: 'claim_support', passed: true, blockers: [], warnings: [] }])
  f.session.researchOutputDir = out
  f.session.task = updateTask(beginTask(undefined, 'Inspect the new artifact', 'research'), { criteria: [{ id: 'new', title: 'The new artifact is checked' }] })
  transport(() => stream({ content: 'The old report is ready' }))
  expect(await f.engine.run('Continue the current run', f.ws, { protocol: 'research' })).toContain('Task remains incomplete')
  expect(f.session.task).toMatchObject({ protocol: 'research', status: 'blocked', completion: 'partial' })
})

it('renews completion recovery after actual progress instead of exhausting it across distinct gaps', async () => {
  const f = fixture('task-progress'); f.cfg.maxIterations = 12
  let turn = 0
  transport(() => {
    switch (turn++) {
      case 0: return stream({ tool_calls: [call('update_task', { criteria: [{ id: 'a', title: 'A exists' }, { id: 'b', title: 'B exists' }] })] }, 'tool_calls')
      case 1: case 2: return stream({ content: 'Done too early' })
      case 3: return stream({ tool_calls: [call('write_file', { path: 'a.txt', content: 'A' })] }, 'tool_calls')
      case 4: return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'a', kind: 'text_contains', target: 'a.txt', expected: 'A' }] })] }, 'tool_calls')
      case 5: return stream({ content: 'A is done; not B yet' })
      case 6: return stream({ tool_calls: [call('write_file', { path: 'b.txt', content: 'B' })] }, 'tool_calls')
      case 7: return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'b', kind: 'text_contains', target: 'b.txt', expected: 'B' }] })] }, 'tool_calls')
      default: return stream({ content: 'Both artifacts checked.' })
    }
  })
  expect(await f.engine.run('Create and verify both artifacts', f.ws)).toBe('Both artifacts checked.')
  expect(f.session.task).toMatchObject({ status: 'completed', completion: 'checks_passed' })
})
it('continues when actions passed but the final answer omits a required deliverable', async () => {
  const f = fixture('task-answer-contract'); let turn = 0
  transport(() => {
    switch (turn++) {
      case 0: return stream({ tool_calls: [call('update_task', { criteria: [{ id: 'answer', title: 'Return exact token' }] })] }, 'tool_calls')
      case 1: return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'answer', kind: 'response_contains', target: 'final_response', expected: 'TOKEN_42' }] })] }, 'tool_calls')
      case 2: return stream({ content: 'The old report is ready.' })
      default: return stream({ content: 'TOKEN_42' })
    }
  })
  expect(await f.engine.run('Return TOKEN_42', f.ws)).toBe('TOKEN_42')
  expect(f.session.task).toMatchObject({ status: 'completed', completion: 'checks_passed' })
})

it('requires Russian generated task metadata when Russian is selected, preserving exact data and IDs', async () => {
  const f = fixture('task-russian'); f.cfg.appLanguage = 'ru'; let turn = 0
  transport((_url, body) => {
    switch (turn++) {
      case 0:
        expect(body.tools.find((t: any) => t.function.name === 'update_task').function.description).toContain('по-русски')
        return stream({ tool_calls: [call('update_task', { title: 'Read source', steps: [{ id: 'read', title: 'Read input.json', status: 'doing' }] })] }, 'tool_calls')
      case 1:
        expect(f.session.task!.steps).toHaveLength(0)
        expect(body.messages.some((m: any) => m.role === 'tool' && m.content?.includes('по-русски'))).toBe(true)
        return stream({ tool_calls: [call('update_task', { title: 'Проверить точное значение', steps: [{ id: 'read', title: 'Прочитать input.json', status: 'done' }], criteria: [{ id: 'exact', title: 'Ответ содержит исходное значение' }] })] }, 'tool_calls')
      case 2: return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'exact', kind: 'response_contains', target: 'final_response', expected: 'EXACT_VALUE_42' }] })] }, 'tool_calls')
      default: return stream({ content: 'Исходное значение: EXACT_VALUE_42' })
    }
  })
  expect(await f.engine.run('Return the exact value EXACT_VALUE_42', f.ws)).toBe('Исходное значение: EXACT_VALUE_42')
  expect(f.session.task).toMatchObject({ language: 'ru', title: 'Проверить точное значение', status: 'completed', completion: 'checks_passed' })
  expect(f.session.task!.objective).toBe('Return the exact value EXACT_VALUE_42')
  expect(f.session.task!.steps[0]).toMatchObject({ id: 'read', title: 'Прочитать input.json' })
})
it('repairs English status prose in a Russian final answer without repeating actions', async () => {
  const f = fixture('task-russian-answer'); f.cfg.appLanguage = 'ru'; let turn = 0
  transport((_url, body) => {
    if(turn++ === 0) return stream({ content: 'Проверка: passed.' })
    expect(JSON.stringify(body.messages)).toContain('[Контроль языка]')
    return stream({ content: 'Проверка пройдена.' })
  })
  expect(await f.engine.run('Сообщи результат проверки', f.ws)).toBe('Проверка пройдена.')
  expect(turn).toBe(2)
  expect(f.events).toContainEqual(expect.objectContaining({ type: 'response', content: 'Подготавливаю ответ на русском языке…', done: false }))
  expect(f.events.filter(e => e.type === 'tool_call')).toHaveLength(0)
})

it('loads project instructions afresh and enforces mandatory gates when model declares nothing', async () => {
  const f = fixture('project-gates'); f.cfg.maxIterations = 6
  fs.mkdirSync(path.join(f.ws, '.agent'))
  fs.writeFileSync(path.join(f.ws, 'AGENTS.md'), 'PROJECT_ALPHA_INSTRUCTION')
  fs.writeFileSync(path.join(f.ws, '.agent/project.json'), JSON.stringify({ version: 1, gates: [{ id: 'artifact', title: 'Valid result', kind: 'json_valid', path: 'result.json' }] }))
  let turn = 0
  transport((_url, body) => {
    expect(body.messages.some((m: any) => m.role === 'system' && m.content?.includes('PROJECT_ALPHA_INSTRUCTION'))).toBe(true)
    if (turn++ === 0) return stream({ content: 'Done without writing' })
    if (!fs.existsSync(path.join(f.ws, 'result.json'))) return stream({ tool_calls: [call('write_file', { path: 'result.json', content: '{"exact":"NONCE"}' })] }, 'tool_calls')
    return stream({ content: 'Result repaired and checked.' })
  })
  expect(await f.engine.run('Create artifact', f.ws)).toBe('Result repaired and checked.')
  expect(f.session.task).toMatchObject({ status: 'completed', completion: 'checks_passed', projectGates: [{ id: 'artifact', result: { passed: true } }] })
  fs.writeFileSync(path.join(f.ws, 'AGENTS.md'), 'PROJECT_CHANGED_INSTRUCTION')
  transport((_url, body) => {
    const systems = body.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n')
    expect(systems).toContain('PROJECT_CHANGED_INSTRUCTION'); expect(systems).not.toContain('PROJECT_ALPHA_INSTRUCTION')
    return stream({ content: 'New policy loaded.' })
  })
  expect(await f.engine.run('Inspect again', f.ws)).toBe('New policy loaded.')
})
it('cannot complete with failed project gates and cannot bypass a tool deny with approval', async () => {
  const f = fixture('project-deny')
  fs.mkdirSync(path.join(f.ws, '.agent'))
  fs.writeFileSync(path.join(f.ws, '.agent/project.json'), JSON.stringify({ version: 1, deniedTools: ['write_file'], gates: [{ id: 'must-exist', title: 'Required file', kind: 'file_exists', path: 'blocked.txt' }] }))
  let turn = 0
  transport(() => turn++ === 0 ? stream({ tool_calls: [call('write_file', { path: 'blocked.txt', content: 'NO' })] }, 'tool_calls') : stream({ content: 'Done' }))
  await f.engine.run('Write file', f.ws)
  expect(f.approvals).toEqual([]); expect(fs.existsSync(path.join(f.ws, 'blocked.txt'))).toBe(false)
  expect(f.session.task).toMatchObject({ status: 'blocked', completion: 'partial' })
  expect(f.events.some(e => e.type === 'tool_outcome' && e.toolOutcome?.errorCode === 'denied')).toBe(true)
})
it('project approvalTools overrides global auto approval and rejection prevents a write', async () => {
  const f = fixture('project-approval'); f.cfg.approvalForFileOps = false
  fs.mkdirSync(path.join(f.ws, '.agent')); fs.writeFileSync(path.join(f.ws, '.agent/project.json'), JSON.stringify({ version: 1, approvalTools: ['write_file'] }))
  f.bridge.requestApproval = async name => { f.approvals.push(name); return false }
  let turn = 0
  transport(() => turn++ === 0 ? stream({ tool_calls: [call('write_file', { path: 'no.txt', content: 'NO' })] }, 'tool_calls') : stream({ content: 'Write denied.' }))
  await f.engine.run('Write', f.ws)
  expect(f.approvals).toEqual(['write_file']); expect(fs.existsSync(path.join(f.ws, 'no.txt'))).toBe(false)
})
it('malformed project contract stops before inference, approvals or effects', async () => {
  const f = fixture('bad-project'); fs.mkdirSync(path.join(f.ws, '.agent')); fs.writeFileSync(path.join(f.ws, '.agent/project.json'), '{')
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher)
  await expect(f.engine.run('Write', f.ws)).rejects.toThrow()
  expect(fetcher).not.toHaveBeenCalled(); expect(f.approvals).toEqual([])
})

it('preserves canonical citation IDs across a fresh engine and a serialized session', async () => {
  const f = fixture('source-restart')
  transport(() => {
    getSourceTracker(f.session.id).add({ title: 'Observed source A', url: 'https://example.invalid/a', sourceTool: 'fixture' })
    return stream({ content: 'Source A is [1].' })
  })
  await f.engine.run('Collect a source', f.ws)
  const saved = JSON.parse(JSON.stringify(f.session))
  expect(saved.sources).toMatchObject([{ idx: 1, title: 'Observed source A', url: 'https://example.invalid/a' }])
  const { clearSourceTracker } = await import('../electron/sources')
  clearSourceTracker(f.session.id, f.ws)
  Object.assign(f.session, saved)
  transport((_url, body) => {
    expect(body.messages.some((m: any) => m.content?.includes('[1] Observed source A') && m.content?.includes('https://example.invalid/a'))).toBe(true)
    const tracker = getSourceTracker(f.session.id)
    expect(tracker.find(1)?.url).toBe('https://example.invalid/a')
    expect(tracker.add({ title: 'Observed source B', url: 'https://example.invalid/b', sourceTool: 'fixture' })).toBe(2)
    return stream({ content: 'Sources [1] and [2] remain stable.' })
  })
  await trackedEngine(f.bridge).run('Continue with these sources', f.ws)
  expect((f.session as any).sources.map((s: any) => s.idx)).toEqual([1,2])
})
it('worker checkpoints do not overwrite newer renderer-owned UI messages', async () => {
  const f = fixture('ui-checkpoint')
  createSession(f.ws)
  const session = getActiveSession(f.ws), stale = structuredClone(session)
  const { saveUiMessages, getUiMessages } = await import('../electron/agent')
  saveUiMessages(f.ws, session.id, [{ id: '1', role: 'user', content: 'CURRENT_RENDERER_NONCE' }])
  stale.messages.push({ role: 'assistant', content: 'Engine progress' })
  stale.sources = [{ idx: 4, title: 'Persisted source', url: 'https://example.invalid/persisted', sourceTool: 'fixture' }]
  updateSessionFromWorker(stale, true)
  expect(getUiMessages(f.ws, session.id)).toEqual([{ id: '1', role: 'user', content: 'CURRENT_RENDERER_NONCE' }])
  expect(JSON.parse(fs.readFileSync(getSessionPathForWorker(f.ws, session.id),'utf8')).sources[0].idx).toBe(4)
  const { getSessionSources } = await import('../electron/agent')
  expect(getSessionSources(f.ws, session.id)[0].url).toBe('https://example.invalid/persisted')
})
it('refreshes project gate observations after a real write, before the next model turn', async () => {
  const f = fixture('live-project-gate')
  fs.mkdirSync(path.join(f.ws, '.agent')); fs.writeFileSync(path.join(f.ws,'.agent','project.json'),JSON.stringify({ version: 1, gates: [{ id: 'output', title: 'Valid JSON output', kind: 'json_valid', path: 'result.json' }] }))
  let turn = 0
  transport((_url, body) => {
    if (turn++ === 0) return stream({ tool_calls: [call('write_file', { path: 'result.json', content: '{"ok":true}' })] }, 'tool_calls')
    const tail = body.messages.map((m: any) => m.content ?? '').join('\n')
    expect(tail).toContain('"total":1,"failed":0')
    expect(f.session.task?.projectGates?.[0].result.passed).toBe(true)
    return stream({ content: 'Result checked.' })
  })
  expect(await f.engine.run('Create and check result.json',f.ws)).toBe('Result checked.')
  expect(f.session.task?.status).toBe('completed')
})
it('accepts a Russian answer with exact observed JSON field labels without a language-repair loop', async () => {
  const f = fixture('observed-labels'); f.cfg.appLanguage = 'ru'
  fs.writeFileSync(path.join(f.ws,'result.json'),'{"token":"EXACT_71","count":317}')
  const answer = 'Готово.\n- **token**: `EXACT_71`\n- **count**: `317`'
  let turns = 0
  transport(() => turns++ === 0 ? stream({ tool_calls: [call('read_file', { path: 'result.json' })] }, 'tool_calls') : stream({ content: answer }))
  expect(await f.engine.run('Прочитай result.json и сообщи точные значения.', f.ws)).toBe(answer)
  expect(turns).toBe(2)
})

it('cancels a real command promptly without executing later tools from its batch', async () => {
  const f=fixture('cancel-command'), ready=path.join(f.ws,'ready'), late=path.join(f.ws,'late.txt')
  const script=path.join(f.ws,'long.cjs'); fs.writeFileSync(script,`const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},'BAD'),1500);setInterval(()=>{},1000);`)
  transport(()=>stream({ tool_calls:[call('execute_command',{command:`"${process.execPath}" "${script}"`},'cmd',0),call('write_file',{path:'after.txt',content:'BAD'},'after',1)] },'tool_calls'))
  const pending=f.engine.run('Run a long command',f.ws)
  const end=Date.now()+5000
  while(!fs.existsSync(ready)){if(Date.now()>end)throw new Error('Command did not start');await new Promise(r=>setTimeout(r,10))}
  const start=Date.now();f.engine.cancel();expect(await pending).toBe('Canceled');expect(Date.now()-start).toBeLessThan(4000)
  expect(f.session.task?.status).toBe('canceled');expect(fs.existsSync(path.join(f.ws,'after.txt'))).toBe(false)
  await new Promise(r=>setTimeout(r,1700));expect(fs.existsSync(late)).toBe(false)
},10000)
it('enforces a real project test command and invalidates its result after watched input changes',async()=>{
  const f=fixture('command-gate');f.cfg.maxIterations=12
  fs.mkdirSync(path.join(f.ws,'.agent'));fs.writeFileSync(path.join(f.ws,'input.txt'),'READY')
  const script=path.join(f.ws,'verify.cjs');fs.writeFileSync(script,"if(require('node:fs').readFileSync('input.txt','utf8')!=='READY')process.exit(7);console.log('PROJECT_TEST_PASS')")
  const command=`"${process.execPath}" verify.cjs`
  fs.writeFileSync(path.join(f.ws,'.agent','project.json'),JSON.stringify({version:1,gates:[{id:'tests',title:'Project tests pass',kind:'command_succeeded',command,cwd:'.',inputs:['input.txt','verify.cjs'],expected:'PROJECT_TEST_PASS'}]}))
  let turn=0
  transport(()=>{
    const n=turn++
    if(n===0)return stream({tool_calls:[call('execute_command',{command})]},'tool_calls')
    if(n===1){expect(f.session.task?.projectGates?.[0].result.passed).toBe(true);return stream({tool_calls:[call('write_file',{path:'input.txt',content:'BROKEN'})]},'tool_calls')}
    if(n===2){expect(f.session.task?.projectGates?.[0].result.detail).toContain('changed after');return stream({tool_calls:[call('write_file',{path:'input.txt',content:'READY'})]},'tool_calls')}
    if(n===3)return stream({tool_calls:[call('execute_command',{command})]},'tool_calls')
    return stream({content:'Project command checked.'})
  })
  expect(await f.engine.run('Run project verification',f.ws)).toBe('Project command checked.')
  expect(f.session.task).toMatchObject({status:'completed',completion:'checks_passed',projectGates:[{result:{passed:true}}]})
  expect(f.approvals.filter(n=>n==='execute_command')).toHaveLength(2)
})
it('keeps multiple project command gates valid when each checks unchanged inputs',async()=>{
  const f=fixture('two-command-gates');fs.mkdirSync(path.join(f.ws,'.agent'));fs.writeFileSync(path.join(f.ws,'input.txt'),'stable')
  fs.writeFileSync(path.join(f.ws,'one.cjs'),"console.log('ONE_PASS')");fs.writeFileSync(path.join(f.ws,'two.cjs'),"console.log('TWO_PASS')")
  const commands=['one.cjs','two.cjs'].map(file=>`"${process.execPath}" ${file}`)
  fs.writeFileSync(path.join(f.ws,'.agent','project.json'),JSON.stringify({version:1,gates:commands.map((command,i)=>({id:'gate'+i,title:'Check '+i,kind:'command_succeeded',command,inputs:['input.txt','one.cjs','two.cjs']}))}))
  let turn=0;transport(()=>turn++===0?stream({tool_calls:commands.map((command,i)=>call('execute_command',{command},'check'+i,i))},'tool_calls'):stream({content:'Both checks passed.'}))
  expect(await f.engine.run('Verify both commands',f.ws)).toBe('Both checks passed.');expect(f.session.task?.projectGates?.every(g=>g.result.passed)).toBe(true)
})
it('routes custom shell tools through the same cancellable execution scope',async()=>{
  const f=fixture('custom-command-cancel'),ready=path.join(f.ws,'ready'),late=path.join(f.ws,'late')
  const script=path.join(f.ws,'custom.cjs');fs.writeFileSync(script,`const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},process.env.TOOL_TOKEN);setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},'BAD'),1500);setInterval(()=>{},1000);`)
  ;(f.cfg as any).customTools=[{id:'custom-fixture',name:'custom_wait',description:'Run a cancellable custom command',enabled:true,command:`"${process.execPath}" "${script}"`,parameters:[{name:'token',description:'Fixture token',required:true}]}]
  transport((_url,body)=>body.tools.some((t:any)=>t.function.name==='custom_wait')?stream({tool_calls:[call('custom_wait',{token:'CUSTOM_ENV_NONCE'})]},'tool_calls'):stream({tool_calls:[call('discover_tools',{tool_names:['custom_wait']})]},'tool_calls'))
  const pending=f.engine.run('Use the custom command',f.ws),end=Date.now()+5000
  while(!fs.existsSync(ready)){if(Date.now()>end)throw new Error('Custom command did not start');await new Promise(r=>setTimeout(r,10))}
  expect(fs.readFileSync(ready,'utf8')).toBe('CUSTOM_ENV_NONCE');f.engine.cancel();expect(await pending).toBe('Canceled')
  await new Promise(r=>setTimeout(r,1700));expect(fs.existsSync(late)).toBe(false)
},10000)

it('keeps a verified research result usable when repeated model summaries use English labels',async()=>{
  const f=fixture('research-summary-language'),out='.research/verified';f.cfg.appLanguage='ru'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'REPORT_READY'})
  fs.writeFileSync(path.join(f.ws,out,'report.md'),'# Проверенный отчёт\n')
  fs.writeFileSync(path.join(f.ws,out,'evidence-report.md'),'# Доказательства\n')
  writeQualityGateSnapshot(f.ws,out,[{gate:'final_report_structure',passed:true,score:100,blockers:[],warnings:[]}])
  f.session.researchOutputDir=out
  let requests=0
  transport(()=>{requests++;return stream({content:'Research completed. All quality gates passed.'})})
  const answer=await f.engine.run('Продолжи исследование',f.ws)
  expect(requests).toBe(2)
  expect(answer).toContain('Отчёт подготовлен, проверки качества пройдены')
  expect(answer).toContain(out+'/report.md')
  expect(f.session.task?.status).toBe('completed')
  expect(f.events.filter(e=>e.type==='error')).toHaveLength(0)
})
it('repairs incomplete research before attempting to translate an unsupported completion summary',async()=>{
  const f=fixture('research-gates-before-language'),out='.research/draft';f.cfg.appLanguage='ru';f.cfg.maxIterations=2
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'GATES_PASSED'})
  fs.writeFileSync(path.join(f.ws,out,'report.md'),'# Черновик\n')
  writeQualityGateSnapshot(f.ws,out,[{gate:'final_report_structure',passed:false,score:0,blockers:['Synthesis validation failed'],warnings:[]}])
  f.session.researchOutputDir=out
  let requests=0
  transport((_url,body)=>{requests++;if(requests===2){expect(JSON.stringify(body.messages)).toContain('[Research supervisor]');expect(JSON.stringify(body.messages)).not.toContain('[Контроль языка]')}return stream({content:'Research completed. All gates passed.'})})
  const answer=await f.engine.run('Продолжи исследование',f.ws)
  expect(requests).toBe(2);expect(answer).not.toContain('Отчёт подготовлен, проверки качества пройдены')
  expect(f.session.task?.status).not.toBe('completed')
})
