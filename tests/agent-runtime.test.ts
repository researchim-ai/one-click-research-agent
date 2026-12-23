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
// Multi-turn discovery also commits real journal checkpoints. Keep the two-call
// contract below, but allow slow CI disks without changing application deadlines.
const TOOL_DISCOVERY_TEST_TIMEOUT_MS = 20000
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

it('uses a compact SSD prompt and sends a long objective once without changing the saved task', async () => {
  const f = fixture('ssd-prompt')
  f.bridge.getCtxSize = () => 131072
  Object.assign(f.cfg,{ selectedPreset:'universal', lastQuant:'4-UD-Q3_K_XL', diskBackedInference:true, systemPrompt:'' })
  const {defaultPromptText} = await import('../electron/prompts')
  const objective = 'Inspect the listed files and report the names. ' + 'Keep the original file order. '.repeat(12).trimEnd()
  const requests:any[] = []
  transport((_url,body) => {
    requests.push(body)
    return requests.length === 1 ? stream({tool_calls:[call('list_directory',{})]},'tool_calls') : stream({content:'Ready.'})
  })
  await f.engine.run(objective,f.ws,{protocol:'general'})
  expect(requests).toHaveLength(2)
  for(const {messages} of requests) {
    expect(messages[0].content).toContain(defaultPromptText('system.compact').trim())
    expect(messages[0].content).toContain('load_research_skill')
    expect(messages[0].content).not.toContain('## Active Research Profile')
    expect(messages.filter((m:any)=>m.content?.includes(objective))).toHaveLength(1)
    expect(messages.at(-1).content).toContain('[See original user request above]')
  }
  const tools = requests[0].tools
  expect(tools.find((t:any)=>t.function.name==='execute_command').function.description).toContain('Never detach')
  expect(tools.find((t:any)=>t.function.name==='update_task').function.parameters.properties.steps.description).toBe('1..12 items')
  expect(f.session.task?.objective).toBe(objective.trim())
}, TOOL_DISCOVERY_TEST_TIMEOUT_MS)

it('projects the latest SSD verification once at completion and retains the original tool result',async()=>{
  const f=fixture('ssd-final')
  Object.assign(f.cfg,{diskBackedInference:true,selectedPreset:'universal'})
  fs.writeFileSync(path.join(f.ws,'result.json'),'{"test":1}')
  let turn=0
  transport((_url,body)=>{
    if(turn++===0)return stream({tool_calls:[call('update_task',{criteria:[{id:'json',title:'Result JSON checked'}]})]},'tool_calls')
    if(turn===2)return stream({tool_calls:[call('verify_task',{checks:[{criterion_id:'json',kind:'json_valid',target:'result.json',expected:''}]},'verify-id')]},'tool_calls')
    expect(body.tool_choice).toBe('none')
    expect(body.messages.find((m:any)=>m.tool_call_id==='verify-id').content).toContain('Checks passed')
    expect(body.messages.at(-1).content).toContain('"passed":true')
    return stream({content:'Valid JSON.'})
  })
  expect(await f.engine.run('Check the current result.json.',f.ws,{protocol:'general'})).toBe('Valid JSON.')
  expect(f.session.messages.find(m=>m.tool_call_id==='verify-id')?.content).toContain('[Task state')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('sends fresh search guidance to a saved chat without rewriting its system prompt', async () => {
  const f = fixture('saved-search-chat')
  const savedPrompt = 'Custom instructions\n\n## Environment\n- **Today**: 2020-01-01'
  f.session.projectContextAdded = true
  f.session.messages = [{ role: 'system', content: savedPrompt }]
  const today = new Date().toLocaleDateString('sv-SE')
  transport((_url, body) => {
    expect(body.messages[0].content).toContain('Custom instructions')
    expect(body.messages[0].content).toContain(`**Today**: ${today}`)
    expect(body.messages[0].content).not.toContain('2020-01-01')
    expect(body.messages[0].content).toContain('Switch to another allowed provider')
    expect(body.messages[0].content).toContain('against primary text')
    return stream({ content: 'Ready.' })
  })
  expect(await f.engine.run('Find recent papers on reinforcement learning.', f.ws, { protocol: 'general' })).toBe('Ready.')
  expect(f.session.messages[0].content).toBe(savedPrompt)
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('shows decode throughput reported by llama-server instead of averaging over prefill', async () => {
  const f = fixture('decode-throughput')
  const frames = [
    { choices: [{ delta: { content: 'Ready.' }, finish_reason: 'stop' }] },
    { choices: [], timings: { cache_n: 24000 } },
    { choices: [], usage: { completion_tokens: 8 }, timings: { prompt_n: 3600, prompt_ms: 45000, predicted_per_second: 31.7 } },
  ]
  transport(() => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'))
  expect(await f.engine.run('Are you ready?', f.ws, { protocol: 'general' })).toBe('Ready.')
  expect(f.events.filter(event => event.type === 'stream_stats').at(-1)).toMatchObject({tokensPerSecond:32,prefill:{tokens:3600,ms:45000,cached:24000}})
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([
 ...[16384,24576,32768,65536,131072,262144].map(ctx=>({ctx,lastQuant:'27-UD-IQ2_XXS',diskBackedInference:false})),
 {ctx:131072,lastQuant:'4-UD-Q3_K_XL',diskBackedInference:true},
 ...[131072,262144].map(ctx=>({ctx,lastQuant:'4-UD-Q3_K_XL',diskBackedInference:false})),
])('starts a Russian $lastQuant task at context $ctx with bounded tools and discovers research capabilities',async ({ctx,lastQuant,diskBackedInference})=>{
 const f=fixture('laptop-context-'+ctx);f.bridge.getCtxSize=()=>ctx
 Object.assign(f.cfg,{lastQuant,diskBackedInference,systemPrompt:'',selectedPreset:lastQuant.startsWith('4-') && !diskBackedInference ? 'universal' : 'ml-ai',appLanguage:'ru',phaseToolLoadouts:true})
 let requests=0
 transport((_url,body)=>{
  requests++
  const prompt=Math.ceil((JSON.stringify(body.messages).length+JSON.stringify(body.tools).length)/4)
  expect(prompt+body.max_tokens).toBeLessThan(ctx)
  if(requests===1){
   expect(body.tools.length).toBeLessThan(20)
   expect(body.tools.some((t:any)=>t.function.name==='discover_tools')).toBe(true)
   expect(body.tools.some((t:any)=>t.function.name==='plan_research')).toBe(false)
   return stream({tool_calls:[call('discover_tools',{tool_names:['plan_research','search_arxiv']})]},'tool_calls')
  }
  expect(body.tools.some((t:any)=>t.function.name==='plan_research')).toBe(true)
  expect(body.tools.some((t:any)=>t.function.name==='search_arxiv')).toBe(true)
  return stream({content:'Инструменты исследования доступны. Начнём со сбора источников.'})
 })
 expect(await f.engine.run('Подготовь инструменты для исследования небольших языковых моделей. Пока не собирай источники и не создавай отчёт.',f.ws,{protocol:'general'})).toContain('Инструменты исследования доступны')
 expect(requests).toBe(2)
 expect(f.events.some(e=>e.type==='error')).toBe(false)
},TOOL_DISCOVERY_TEST_TIMEOUT_MS)
it.each(['27-UD-IQ2_S','27-UD-Q2_K_XL'])('retains explicit tool-loadout opt-out for %s at 128K',async quant=>{
 const f=fixture('large-context-opt-out-'+quant);f.bridge.getCtxSize=()=>131072
 Object.assign(f.cfg,{lastQuant:quant,phaseToolLoadouts:false})
 transport((_url,body)=>{
  expect(body.tools.some((t:any)=>t.function.name==='plan_research')).toBe(true)
  expect(body.tools.some((t:any)=>t.function.name==='execute_command')).toBe(true)
  return stream({content:'Ready.'})
 })
 expect(await f.engine.run('Are you ready?',f.ws,{protocol:'general'})).toBe('Ready.')
})
it.each(['INIT','PLANNED','EVIDENCE','GATES_FAILED'] as const)('fits the managed research %s request in a 24K laptop context',async phase=>{
 const f=fixture('laptop-research-'+phase),out='.research/compact-test'
 f.bridge.getCtxSize=()=>24576
 Object.assign(f.cfg,{lastQuant:'27-UD-IQ2_XXS',systemPrompt:'',selectedPreset:'ml-ai',appLanguage:'ru',phaseToolLoadouts:true,maxIterations:2})
 const {ensureResearchRunSpec}=await import('../electron/research-workflow')
 ensureResearchRunSpec(f.ws,out,{state:phase});f.session.researchOutputDir=out
 if(phase!=='INIT')fs.writeFileSync(path.join(f.ws,out,'plan.md'),'# Исследование\n- [ ] Q1. Сравнить методы')
 let requests=0
 transport((_url,body)=>{
  requests++
  expect(Math.ceil((JSON.stringify(body.messages).length+JSON.stringify(body.tools).length)/4)+body.max_tokens).toBeLessThan(24576)
  return stream({tool_calls:[call('update_task',{status:'blocked',reason:'Тестовая остановка до сбора внешних данных.'})]},'tool_calls')
 })
 await f.engine.run('Продолжи исследование на основе сохранённых материалов.',f.ws)
 expect(requests).toBe(1)
 expect(f.events.some(e=>e.type==='error')).toBe(false)
 expect(f.session.task?.status).toBe('blocked')
})

it('retains the freshly read file through first-tier compression on a 16K context',async()=>{
 const f=fixture('fresh-read-compression')
 f.bridge.getCtxSize=()=>16384
 Object.assign(f.cfg,{lastQuant:'9B-UD-Q3_K_XL',phaseToolLoadouts:true,systemPrompt:'Policy '+ 'p'.repeat(18000)})
 const text=Array.from({length:28},(_,i)=>`line ${i+1}: ${'x'.repeat(35)}`).join('\n')+'\nEVIDENCE_LAST_LINE'
 fs.writeFileSync(path.join(f.ws,'source.txt'),text)
 let turns=0,observed=''
 transport((_url,body)=>{
  if(turns++===0)return stream({tool_calls:[call('read_file',{path:'source.txt'})]},'tool_calls')
  observed=body.messages.filter((m:any)=>m.role==='tool').at(-1)?.content??''
  return stream({content:'Read complete.'})
 })
 await f.engine.run('Read source.txt and summarize it.',f.ws,{protocol:'general'})
 expect(turns).toBe(2)
 expect(observed).toContain('EVIDENCE_LAST_LINE')
 expect(observed).not.toContain('Read truncated')
 expect(f.events.some(e=>e.type==='agent_activity'&&e.activity?.phase==='context_compress')).toBe(true)
})

it('completes separate output criteria after the same real command is rerun with a different activity description',async()=>{
 const f=fixture('rerun-two-criteria');f.cfg.maxIterations=8
 fs.writeFileSync(path.join(f.ws,'verify.cjs'),"console.log('PASS_A PASS_B')")
 const command=`"${process.execPath}" verify.cjs`;let turn=0
 transport(()=>{
  turn++
  if(turn===1)return stream({tool_calls:[call('update_task',{criteria:[{id:'a',title:'Output contains PASS_A'},{id:'b',title:'Output contains PASS_B'}]})]},'tool_calls')
  if(turn===2||turn===4)return stream({tool_calls:[call('execute_command',{command,description:turn===2?'Initial check':'Confirm second output'},'exec-'+turn)]},'tool_calls')
  if(turn===3||turn===5)return stream({tool_calls:[call('verify_task',{checks:[{criterion_id:turn===3?'a':'b',kind:'tool_succeeded',target:f.session.task!.observations.at(-1)!.id,expected:turn===3?'PASS_A':'PASS_B'}]},'verify-'+turn)]},'tool_calls')
  return stream({content:'Both outputs confirmed.'})
 })
 const answer=await f.engine.run('Run verify.cjs and verify that output contains both PASS_A and PASS_B.',f.ws,{protocol:'general'})
 expect(answer).toBe('Both outputs confirmed.')
 expect(turn).toBe(6)
 expect(f.events.filter(e=>e.type==='tool_result'&&e.name==='execute_command')).toHaveLength(2)
 expect(f.session.task?.checks).toHaveLength(2)
 expect(f.session.task?.checks.every(c=>c.passed)).toBe(true)
 expect(f.session.task?.status).toBe('completed')
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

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

it.each(['native-http','fetch'])('reports the endpoint and connection code for %s failures without losing the user request',async kind=>{
 const f=fixture('unreachable-'+kind);f.cfg.appLanguage='ru'
 let requests=0
 const socketError=Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7863'),{code:'ECONNREFUSED',syscall:'connect'})
 vi.stubGlobal('fetch',async(url:string,options:any)=>{
  if(url.endsWith('/tokenize'))return Response.json({tokens:Array(Math.ceil(JSON.parse(options.body).content.length/4)).fill(1)})
  if(!url.endsWith('/health'))requests++
  throw kind==='native-http'?socketError:new TypeError('fetch failed',{cause:socketError})
 })
 const answer=await f.engine.run('Сохрани ограничение USER_NETWORK_NONCE.',f.ws)
 expect(answer).toContain('ECONNREFUSED')
 expect(answer).toContain(f.bridge.getApiUrl())
 expect(requests).toBe(1)
 expect(f.session.task?.status).toBe('failed')
 expect(f.session.messages.some(m=>String(m.content).includes('USER_NETWORK_NONCE'))).toBe(true)
 expect(f.events.some(e=>e.type==='tool_call')).toBe(false)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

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

it.each(['reads','repairs'])('pauses unchanged citation blockers across alternating %s without fabricating a report',async mode=>{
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
    turn++
    return mode==='repairs' && turn%2===0 ? stream({tool_calls:[call('repair_evidence_quotes',{output_dir:out},'repair-'+turn)]},'tool_calls') : stream({tool_calls:[call('read_file',{path:`source-${turn%3}.txt`},'read-'+turn)]},'tool_calls')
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

it.each([80000,150000])('uses authoritative token count %i before projecting a large fresh request',async count=>{
 const f=fixture('exact-large-input-'+count);f.bridge.getCtxSize=()=>131072
 Object.assign(f.cfg,{lastQuant:'27-UD-IQ2_XXS',phaseToolLoadouts:true,appLanguage:'ru',systemPrompt:'IMMUTABLE_POLICY'})
 const request='Прочитай архив целиком. '+ 'Архивная строка без команд. '.repeat(25000)
 let modelCalls=0
 vi.stubGlobal('fetch',async(url:string,options:any)=>{
  const body=JSON.parse(options.body)
  if(url.endsWith('/tokenize'))return Response.json({tokens:Array(body.content.length>100000?count:Math.max(1,Math.ceil(body.content.length/4))).fill(1)})
  modelCalls++;expect(body.stream).toBe(true)
  expect(body.messages.some((m:any)=>m.role==='user'&&m.content===request)).toBe(true)
  return stream({content:'Готово.'})
 })
 if(count<100000){
  expect(await f.engine.run(request,f.ws,{protocol:'general'})).toBe('Готово.')
  expect(modelCalls).toBe(1)
  expect(f.events.some(e=>e.type==='status'&&e.content?.includes('Экстренная обрезка'))).toBe(false)
 }else{
  await expect(f.engine.run(request,f.ws,{protocol:'general'})).rejects.toThrow('Context too small')
  expect(modelCalls).toBe(0)
 }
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
    expect(body.tool_choice).toBe('none')
    expect(body.tools).toBeUndefined()
    return stream({ content: 'Result created and checked.' })
  })
  expect(await f.engine.run('Create and check result.json', f.ws)).toBe('Result created and checked.')
  expect(f.session.task).toMatchObject({ protocol: 'general', status: 'completed', completion: 'checks_passed' })
  expect(f.session.task!.checks.every(c => c.passed)).toBe(true)
  expect(f.session.researchOutputDir).toBeFalsy()
  expect(f.events.filter(e => e.type === 'task_state').length).toBeGreaterThan(2)
  expect(f.approvals).toEqual(['write_file'])
})

it('rechecks changed artifacts before requesting the final answer and keeps repair tools available', async () => {
  const f = fixture('final-answer-freshness'); let turn = 0, changed = false
  fs.writeFileSync(path.join(f.ws, 'result.json'), '{}')
  const emit = f.bridge.emit
  f.bridge.emit = event => {
    emit(event)
    if (!changed && event.type === 'task_state' && event.task?.checks.some(c => c.passed)) {
      changed = true; fs.writeFileSync(path.join(f.ws, 'result.json'), '{"new":true}')
    }
  }
  transport((_url, body) => {
    switch (turn++) {
      case 0: return stream({ tool_calls: [call('update_task', { criteria: [{ id: 'json', title: 'Result JSON checked' }] })] }, 'tool_calls')
      case 1: return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'json', kind: 'json_valid', target: 'result.json', expected: '' }] })] }, 'tool_calls')
      case 2:
        expect(body.tool_choice).toBe('auto')
        expect(f.session.task!.checks[0].passed).toBe(false)
        return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'json', kind: 'json_valid', target: 'result.json', expected: '' }] })] }, 'tool_calls')
      default:
        expect(body.tool_choice).toBe('none')
        return stream({ content: 'Changed JSON inspected and checked.' })
    }
  })
  expect(await f.engine.run('Check the current result.json.', f.ws)).toBe('Changed JSON inspected and checked.')
  expect(f.session.task!.status).toBe('completed')
})

it('reuses the latest real rerun of an already registered command check without another verify_task call', async () => {
  const f=fixture('latest-command-check');let turn=0,firstObservation=''
  f.cfg.maxIterations=10
  fs.writeFileSync(path.join(f.ws,'check.cjs'),"const fs=require('node:fs');let n=fs.existsSync('counter.txt')?Number(fs.readFileSync('counter.txt','utf8')):0;fs.writeFileSync('counter.txt',String(++n));console.log('PROOF_OK run='+n)")
  const command=`"${process.execPath}" check.cjs`
  transport((_url,body)=>{
    switch(turn++){
      case 0:return stream({tool_calls:[call('update_task',{steps:[{id:'work',title:'Inspect and verify the current result',status:'doing'}],criteria:[{id:'proof',title:'The actual check succeeds'}]})]},'tool_calls')
      case 1:return stream({tool_calls:[call('execute_command',{command})]},'tool_calls')
      case 2:
        firstObservation=f.session.task!.observations.at(-1)!.id
        return stream({tool_calls:[call('verify_task',{checks:[{criterion_id:'proof',kind:'tool_succeeded',target:firstObservation,expected:'PROOF_OK'}]})]},'tool_calls')
      case 3:return stream({tool_calls:[call('execute_command',{command})]},'tool_calls')
      case 4:return stream({tool_calls:[call('update_task',{steps:[{id:'work',title:'Inspect and verify the current result',status:'done'}]})]},'tool_calls')
      default:
        expect(body.tool_choice).toBe('none')
        expect(f.session.task!.checks[0]).toMatchObject({passed:true,refreshedFrom:firstObservation})
        expect(f.session.task!.checks[0].check.observation_id).toBe(f.session.task!.observations.at(-1)!.id)
        return stream({content:'Current command result checked.'})
    }
  })
  expect(await f.engine.run('Inspect and verify the result.',f.ws)).toBe('Current command result checked.')
  expect(fs.readFileSync(path.join(f.ws,'counter.txt'),'utf8')).toBe('2')
  expect(f.events.filter(e=>e.type==='tool_call'&&e.name==='verify_task')).toHaveLength(1)
})

it('rejects a final-answer target used as a file before storage and allows a corrected final check', async () => {
  const f=fixture('answer-check-correction');let turn=0
  transport((_url,body)=>{
    switch(turn++){
      case 0:return stream({tool_calls:[call('update_task',{criteria:[{id:'answer',title:'Return the requested marker'}]})]},'tool_calls')
      case 1:return stream({tool_calls:[call('verify_task',{checks:[{criterion_id:'answer',kind:'text_contains',target:'final_response',expected:'CORRECT_MARKER'}]})]},'tool_calls')
      case 2:
        expect(f.session.task!.checks).toEqual([])
        expect(JSON.stringify(body.messages)).toContain('No checks were stored')
        return stream({tool_calls:[call('verify_task',{checks:[{criterion_id:'answer',kind:'response_contains',target:'final_response',expected:'CORRECT_MARKER'}]})]},'tool_calls')
      default:
        expect(body.tool_choice).toBe('none')
        return stream({content:'CORRECT_MARKER'})
    }
  })
  expect(await f.engine.run('Return CORRECT_MARKER.',f.ws)).toBe('CORRECT_MARKER')
  expect(f.session.task).toMatchObject({status:'completed',checks:[{passed:true}]})
  expect(f.session.task!.checks).toHaveLength(1)
})

it('preserves a required English literal in Russian mode while aligning its case before status localization', async () => {
  const f=fixture('exact-status-payload');f.cfg.appLanguage='ru';let turn=0
  transport(()=>{
    if(turn++===0)return stream({tool_calls:[call('update_task',{criteria:[{id:'answer',title:'Вернуть точный маркер'}]})]},'tool_calls')
    if(turn===2)return stream({tool_calls:[call('verify_task',{checks:[{criterion_id:'answer',kind:'response_contains',target:'final_response',expected:'PASSED'}]})]},'tool_calls')
    return stream({content:'passed'})
  })
  expect(await f.engine.run('Верни точный маркер PASSED.',f.ws)).toBe('PASSED')
  expect(f.session.task!.status).toBe('completed')
  expect(turn).toBe(3)
})

it('investigates an idea, executes a real trial, preserves evidence and verifies the implemented artifact without UI', async () => {
  const f = fixture('experiment-implementation'); let turn = 0
  f.cfg.maxIterations = 16
  const command = `"${process.execPath}" search-test.cjs`
  const source = "module.exports = (query, docs) => docs.filter(text => text.toLowerCase().includes(query.toLowerCase()))\n"
  fs.writeFileSync(path.join(f.ws, 'search-test.cjs'), "const assert = require('node:assert/strict'); const search = require('./search.cjs'); assert.deepEqual(search('ALPHA', ['Alpha report', 'Beta']), ['Alpha report']); assert.deepEqual(search('absent', ['Alpha']), []); console.log('2 independent queries passed');\n")
  transport((_url, body) => {
    switch (turn++) {
      case 0: return stream({ tool_calls: [call('update_task', { criteria: [{ id: 'search', title: 'Implemented search passes mixed-case and absent-query checks' }] })] }, 'tool_calls')
      case 1:
        expect(body.tools.some((t: any) => t.function.name === 'record_experiment')).toBe(true)
        return stream({ tool_calls: [call('record_experiment', { action: 'plan', id: 'casefold', criterion_id: 'search', hypothesis: 'Normalize case to handle mixed-case document queries', method: 'Implement a candidate and run independent mixed-case and absent queries in search-test.cjs', success_criterion: 'Both independent query assertions pass' })] }, 'tool_calls')
      case 2: return stream({ tool_calls: [call('record_experiment', { action: 'start', id: 'casefold' })] }, 'tool_calls')
      case 3: return stream({ tool_calls: [call('write_file', { path: 'search.cjs', content: source })] }, 'tool_calls')
      case 4: return stream({ tool_calls: [call('execute_command', { command })] }, 'tool_calls')
      case 5: {
        const observation = f.session.task!.observations.at(-1)!
        expect(observation).toMatchObject({ tool: 'execute_command', ok: true })
        expect(observation.excerpt).toContain('2 independent queries passed')
        return stream({ tool_calls: [call('record_experiment', { action: 'conclude', id: 'casefold', outcome: 'supported', decision: 'implement', conclusion: 'The candidate handles the two independent queries; no performance claim was tested.', evidence: [{ observation_id: observation.id, quote: '2 independent queries passed' }] })] }, 'tool_calls')
      }
      case 6:
        expect(f.session.task!.checks).toEqual([])
        return stream({ content: 'Prematurely claiming completion' })
      case 7:
        expect(JSON.stringify(body.messages)).toContain('[Task completion check]')
        return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'search', kind: 'tool_succeeded', target: f.session.task!.observations.at(-1)!.id, expected: '2 independent queries passed' }, { criterion_id: 'search', kind: 'text_contains', target: 'search.cjs', expected: 'toLowerCase' }] })] }, 'tool_calls')
      default: return stream({ content: 'Implemented and checked the search function. Performance was not measured.' })
    }
  })
  expect(await f.engine.run('Investigate and implement case-insensitive search, testing independent queries.', f.ws)).toContain('Implemented and checked')
  expect(f.session.task).toMatchObject({ status: 'completed', completion: 'checks_passed', experiments: [{ status: 'concluded', outcome: 'supported', decision: 'implement' }] })
  expect(f.session.task!.observations.map(o => o.tool)).toEqual(['write_file', 'execute_command'])
  expect(f.session.task!.experiments![0].evidence[0].quote).toBe('2 independent queries passed')
  expect(f.approvals).toEqual(['write_file', 'execute_command'])
  expect(f.session.researchOutputDir).toBeFalsy()
  expect(fs.readFileSync(path.join(f.ws, 'search.cjs'), 'utf8')).toBe(source)
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('does not let an unfinished experiment pass the final-answer-only completion path', async () => {
  const f = fixture('experiment-incomplete'); f.cfg.maxIterations = 6
  let turn = 0
  transport((_url, body) => {
    if (turn++ === 0) return stream({ tool_calls: [call('update_task', { criteria: [{ id: 'idea', title: 'Find a useful approach' }] })] }, 'tool_calls')
    if (turn === 2) return stream({ tool_calls: [call('record_experiment', { action: 'plan', id: 'trial', criterion_id: 'idea', hypothesis: 'A new approach may help', method: 'Run a comparison', success_criterion: 'A meaningful improvement is measured' })] }, 'tool_calls')
    if (turn === 3) return stream({ tool_calls: [call('verify_task', { checks: [{ criterion_id: 'idea', kind: 'response_contains', target: 'final_response', expected: 'DONE' }] })] }, 'tool_calls')
    if (turn > 4) {
      expect(JSON.stringify(body.messages)).toContain('Experiment trial: planned')
      expect(JSON.stringify(body.messages)).not.toContain('Execution is checked, but the final answer')
    }
    return stream({ content: 'DONE' })
  })
  await f.engine.run('Test a new idea and deliver the result.', f.ws)
  expect(f.session.task!.status).not.toBe('completed')
  expect(f.session.task!.experiments![0].status).toBe('planned')
})

it('retains a running experiment across a real paused run and continues without replanning it', async () => {
  const f = fixture('experiment-resume'); let turn = 0
  transport(() => {
    switch (turn++) {
      case 0: return stream({ tool_calls: [call('update_task', { criteria: [{ id: 'output', title: 'Result is ready' }] })] }, 'tool_calls')
      case 1: return stream({ tool_calls: [call('record_experiment', { action: 'plan', id: 'trial', criterion_id: 'output', hypothesis: 'Inspect the supplied dataset', method: 'Read the user dataset', success_criterion: 'Dataset can be read' })] }, 'tool_calls')
      case 2: return stream({ tool_calls: [call('record_experiment', { action: 'start', id: 'trial' })] }, 'tool_calls')
      default: return stream({ tool_calls: [call('update_task', { status: 'awaiting_input', reason: 'Provide the dataset path.' })] }, 'tool_calls')
    }
  })
  await f.engine.run('Inspect the dataset and prepare a result.', f.ws)
  const id = f.session.task!.id, started = f.session.task!.experiments![0].startedRevision
  expect(f.session.task).toMatchObject({ status: 'awaiting_input', experiments: [{ status: 'running' }] })
  fs.writeFileSync(path.join(f.ws, 'data.txt'), 'Independent dataset')
  let resumed = 0
  transport(() => {
    switch (resumed++) {
      case 0:
        expect(f.session.task!.id).toBe(id)
        return stream({ tool_calls: [call('read_file', { path: 'data.txt' })] }, 'tool_calls')
      case 1: return stream({ tool_calls: [call('record_experiment', { action: 'conclude', id: 'trial', outcome: 'supported', decision: 'investigate', conclusion: 'Dataset readable; prepare the requested result next.', evidence: [{ observation_id: f.session.task!.observations.at(-1)!.id, quote: 'Independent dataset' }] })] }, 'tool_calls')
      default: return stream({ tool_calls: [call('update_task', { status: 'awaiting_input', reason: 'Which output format is needed?' })] }, 'tool_calls')
    }
  })
  await f.engine.run('The dataset is data.txt; continue.', f.ws)
  expect(f.session.task!.id).toBe(id)
  expect(f.session.task!.experiments).toHaveLength(1)
  expect(f.session.task!.experiments![0]).toMatchObject({ status: 'concluded', startedRevision: started })
})

it.each(['deniedTools', 'approvalTools'])('respects project %s for experiment state changes', async policy => {
  const f = fixture('experiment-policy-' + policy); let turn = 0
  fs.mkdirSync(path.join(f.ws, '.agent'))
  fs.writeFileSync(path.join(f.ws, '.agent', 'project.json'), JSON.stringify({ version: 1, [policy]: ['record_experiment'] }))
  f.bridge.requestApproval = async name => { f.approvals.push(name); return false }
  transport(() => {
    if (turn++ === 0) return stream({ tool_calls: [call('update_task', { criteria: [{ id: 'output', title: 'Output exists' }] })] }, 'tool_calls')
    if (turn === 2) return stream({ tool_calls: [call('record_experiment', { action: 'plan', id: 'trial', criterion_id: 'output', hypothesis: 'An idea', method: 'A trial', success_criterion: 'Observed result' })] }, 'tool_calls')
    return stream({ tool_calls: [call('update_task', { status: 'blocked', reason: 'Project policy prevented this experiment.' })] }, 'tool_calls')
  })
  await f.engine.run('Investigate this idea.', f.ws)
  expect(f.session.task!.experiments).toBeUndefined()
  expect(f.events.find(e => e.type === 'tool_outcome' && e.name === 'record_experiment')?.toolOutcome).toMatchObject({ isError: true, errorCode: 'denied' })
  expect(f.approvals).toEqual(policy === 'approvalTools' ? ['record_experiment'] : [])
})

it('stops repeated identical denied commands without executing them or claiming success', async () => {
  const f = fixture('repeated-denial'); f.cfg.maxIterations = 12
  f.bridge.requestApproval = async name => { f.approvals.push(name); return false }
  f.bridge.approvalDenialReason = () => 'Only exact project command node verify.cjs is authorized. Do not retry unchanged.'
  transport(() => stream({ tool_calls: [call('execute_command', { command: 'node verify.cjs; echo done' })] }, 'tool_calls'))
  await f.engine.run('Run the authorized project verification.', f.ws)
  expect(f.approvals).toHaveLength(3)
  expect(f.session.task).toMatchObject({ status: 'blocked' })
  expect(f.session.task!.reason).toContain('denied action three times')
  expect(f.session.task!.observations).toHaveLength(0)
  expect(f.events.filter(e => e.type === 'tool_outcome' && e.name === 'execute_command')).toHaveLength(3)
  expect(f.events.find(e => e.type === 'tool_outcome')?.toolOutcome?.content).toContain('Only exact project command')
})

it('honors project approval for verification replacement without changing existing checks on denial', async () => {
  const f=fixture('verification-approval');let turn=0
  fs.mkdirSync(path.join(f.ws,'.agent'));fs.writeFileSync(path.join(f.ws,'.agent/project.json'),JSON.stringify({version:1,approvalTools:['verify_task']}))
  f.bridge.requestApproval=async name=>{f.approvals.push(name);return false}
  transport(()=>{
    if(turn++===0)return stream({tool_calls:[call('update_task',{criteria:[{id:'answer',title:'Return the requested answer'}]})]},'tool_calls')
    if(turn===2)return stream({tool_calls:[call('verify_task',{replace_existing:true,reason:'Correct the verification method',checks:[{criterion_id:'answer',kind:'response_contains',target:'final_response',expected:'ANSWER'}]})]},'tool_calls')
    return stream({tool_calls:[call('update_task',{status:'blocked',reason:'Project verification approval was denied.'})]},'tool_calls')
  })
  await f.engine.run('Prepare the requested answer.',f.ws)
  expect(f.approvals).toEqual(['verify_task'])
  expect(f.session.task!.checks).toEqual([])
  expect(f.session.task!.checkHistory).toBeUndefined()
  expect(f.session.task!.status).toBe('blocked')
})

it('starts a single planned experiment before an authorized command, never on a denied command', async () => {
  const f = fixture('automatic-experiment-start'); let turn = 0, approvals = 0
  f.cfg.maxIterations = 10
  f.bridge.requestApproval = async () => ++approvals > 1
  const command = `"${process.execPath}" -e "console.log('OBSERVED_TRIAL')"`
  transport((_url, body) => {
    switch (turn++) {
      case 0: return stream({tool_calls:[call('update_task',{criteria:[{id:'trial',title:'Trial command succeeds'}]})]},'tool_calls')
      case 1: return stream({tool_calls:[call('record_experiment',{action:'plan',id:'trial',criterion_id:'trial',hypothesis:'The command produces the trial observation',method:'Run the provided command',success_criterion:'OBSERVED_TRIAL appears'})]},'tool_calls')
      case 2: return stream({tool_calls:[call('execute_command',{command})]},'tool_calls')
      case 3:
        expect(f.session.task!.experiments![0].status).toBe('planned')
        return stream({tool_calls:[call('execute_command',{command})]},'tool_calls')
      case 4: {
        const observed = f.session.task!.observations.at(-1)!
        expect(body.messages.some((m: any) => m.role === 'tool' && m.content.includes(`[Runtime observation_id: ${observed.id}; tool: execute_command]`))).toBe(true)
        expect(f.session.task!.experiments![0]).toMatchObject({status:'running'})
        expect(observed.revision).toBeGreaterThan(f.session.task!.experiments![0].startedRevision!)
        return stream({tool_calls:[call('record_experiment',{action:'conclude',id:'trial',outcome:'supported',decision:'investigate',conclusion:'Observed real command output.',evidence:[{observation_id:observed.id,quote:'OBSERVED_TRIAL'}]})]},'tool_calls')
      }
      case 5: return stream({tool_calls:[call('verify_task',{checks:[{criterion_id:'trial',kind:'tool_succeeded',target:f.session.task!.observations.at(-1)!.id,expected:'OBSERVED_TRIAL'}]})]},'tool_calls')
      default:
        expect(body.tool_choice).toBe('none')
        return stream({content:'Trial command checked.'})
    }
  })
  expect(await f.engine.run('Run and record the trial.',f.ws)).toBe('Trial command checked.')
  expect(f.session.task!.status).toBe('completed')
  expect(approvals).toBe(2)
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
it('localizes a known English status in a Russian final answer without another model request', async () => {
  const f = fixture('task-russian-answer'); f.cfg.appLanguage = 'ru'; let turn = 0
  transport(() => {turn++;return stream({content:'Проверка: passed.'})})
  expect(await f.engine.run('Сообщи результат проверки',f.ws)).toBe('Проверка: пройдено.')
  expect(turn).toBe(1)
  expect(f.events.filter(e=>e.type==='tool_call')).toHaveLength(0)
})
it('still repairs genuinely English prose without repeating actions', async () => {
  const f = fixture('task-russian-prose'); f.cfg.appLanguage = 'ru'; let turn = 0
  transport((_url, body) => {
    if(turn++ === 0) return stream({ content: 'The requested verification has finished.' })
    expect(JSON.stringify(body.messages)).toContain('[Контроль языка]')
    return stream({ content: 'Проверка пройдена.' })
  })
  expect(await f.engine.run('Сообщи результат проверки', f.ws)).toBe('Проверка пройдена.')
  expect(turn).toBe(2)
  expect(f.events).toContainEqual(expect.objectContaining({ type: 'status', content: 'Подготавливаю ответ на русском языке…' }))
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
  // File creation precedes its write. Publish readiness only after the token is
  // complete, so the parent cannot observe the empty file on a different core.
  const script=path.join(f.ws,'custom.cjs');fs.writeFileSync(script,`const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready+'.pending')},process.env.TOOL_TOKEN);fs.renameSync(${JSON.stringify(ready+'.pending')},${JSON.stringify(ready)});setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},'BAD'),1500);setInterval(()=>{},1000);`)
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

it('runs long foreground commands with scoped live progress and validates per-call timeout limits', async () => {
  const f = fixture('foreground-progress'); f.cfg.approvalForCommands = false
  const script = path.join(f.ws, 'work.cjs')
  fs.writeFileSync(script, "console.log('FOREGROUND_READY');setTimeout(()=>console.log('FOREGROUND_FINISHED'),5300)")
  const command = `"${process.execPath}" "${script}"`
  let requests = 0
  transport(() => ++requests === 1
    ? stream({ tool_calls: [call('execute_command', { command, description: 'Run foreground fixture', timeout_ms: 15000 })] }, 'tool_calls')
    : stream({ content: 'Foreground fixture completed.' }))
  await f.engine.run('Run the foreground fixture and await completion.', f.ws)
  const progress = f.events.filter(e => e.type === 'command_progress')
  expect(progress.length).toBeGreaterThanOrEqual(2)
  expect(progress.some(e => e.commandProgress!.elapsedMs >= 4900 && e.commandProgress!.stdout.includes('FOREGROUND_READY') && !e.commandProgress!.stdout.includes('FOREGROUND_FINISHED'))).toBe(true)
  expect(progress.every(e => e.name === 'execute_command' && e.sessionId === f.session.id && e.runId === progress[0].runId)).toBe(true)
  expect(f.events.findIndex(e => e.type === 'command_progress')).toBeLessThan(f.events.findIndex(e => e.type === 'tool_result'))
  expect(f.events.find(e => e.type === 'tool_result')!.result).toContain('FOREGROUND_FINISHED')
  expect(f.session.task?.observations.filter(o => o.tool === 'execute_command')).toHaveLength(1)
}, 20000)
it('enforces explicit short command deadlines without letting oversized timeout arguments execute', async () => {
  const f = fixture('foreground-timeout'); f.cfg.approvalForCommands = false
  const script = path.join(f.ws, 'wait.cjs'), marker = path.join(f.ws, 'should-not-exist')
  fs.writeFileSync(script, `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'BAD'),1200)`)
  let requests = 0
  transport(() => {
    requests++
    if (requests === 1) return stream({ tool_calls: [call('execute_command', { command: `"${process.execPath}" "${script}"`, timeout_ms: 3600001 })] }, 'tool_calls')
    if (requests === 2) return stream({ tool_calls: [call('execute_command', { command: `"${process.execPath}" "${script}"`, timeout_ms: 80 })] }, 'tool_calls')
    return stream({ content: 'Command did not complete.' })
  })
  await f.engine.run('Check bounded foreground execution.', f.ws)
  const outcomes = f.events.filter(e => e.type === 'tool_outcome' && e.name === 'execute_command')
  expect(outcomes[0].toolOutcome).toMatchObject({ isError: true, errorCode: 'invalid_arguments' })
  expect(outcomes[1].toolOutcome).toMatchObject({ isError: true, errorCode: 'execution_error' })
  expect(outcomes[1].toolOutcome!.content).toContain('Timed out:')
  expect(fs.existsSync(marker)).toBe(false)
}, 10000)
it('discovers managed jobs, keeps working during a real command and awaits actual results before final completion',async()=>{
 const f=fixture('managed-job-integration');f.cfg.approvalForCommands=false
 const script=path.join(f.ws,'work.cjs');fs.writeFileSync(script,"console.log('JOB_READY');setTimeout(()=>console.log('REAL_JOB_RESULT'),300)")
 let requests=0
 transport((_url,body)=>{
  requests++
  if(requests===1){expect(body.tools.some((t:any)=>t.function.name==='start_job')).toBe(false);return stream({tool_calls:[call('discover_tools',{tool_names:['start_job','wait_job','read_data']})]},'tool_calls')}
  if(requests===2)return stream({tool_calls:[call('start_job',{command:`"${process.execPath}" "${script}"`,description:'Run real CPU fixture',timeout_ms:3000})]},'tool_calls')
  if(requests===3){expect(f.events.some(e=>e.type==='job_update'&&e.job?.status==='running')).toBe(true);return stream({tool_calls:[call('write_file',{path:'parallel.txt',content:'OTHER_WORK'})]},'tool_calls')}
  if(requests===4)return stream({content:'Premature final answer'})
  expect(body.messages.some((m:any)=>m.role==='tool'&&m.content?.includes('REAL_JOB_RESULT'))).toBe(true)
  return stream({content:'Completed after inspecting real job output.'})
 })
 const result=await f.engine.run('Run the fixture, perform other work while it runs, and inspect its completed output.',f.ws)
 expect(result).toContain('Completed after inspecting real job output');expect(requests).toBe(5)
 expect(fs.readFileSync(path.join(f.ws,'parallel.txt'),'utf8')).toBe('OTHER_WORK')
 expect(f.events.filter(e=>e.type==='job_update').at(-1)?.job?.status).toBe('succeeded')
 expect(f.events.some(e=>e.type==='tool_outcome'&&e.name==='wait_job'&&e.toolOutcome?.isError===false)).toBe(true)
},10000)
it('enforces explicit approval for newly discovered shell and file mutation capabilities',async()=>{
 const f=fixture('capability-approval');f.bridge.requestApproval=async name=>{f.approvals.push(name);return false}
 let requests=0
 transport(()=>{
  requests++
  if(requests===1)return stream({tool_calls:[call('discover_tools',{tool_names:['start_job','apply_patch']})]},'tool_calls')
  if(requests===2)return stream({tool_calls:[call('start_job',{command:'echo SHOULD_NOT_RUN',description:'Denied command'})]},'tool_calls')
  return stream({content:'Action was denied.'})
 })
 await f.engine.run('Check job approval.',f.ws)
 expect(f.approvals).toContain('start_job');expect(f.events.some(e=>e.type==='job_update')).toBe(false)
 expect(fs.existsSync(path.join(f.ws,'.agent/jobs'))).toBe(false)
},10000)
it('accepts an otherwise Russian answer with a technical English heading without retry or runtime failure',async()=>{
 const f=fixture('russian-technical-summary');f.cfg.appLanguage='ru';let requests=0
 const answer='Вот где мы остановились.\n\n### Small reasoning models (1B-4B) — landscape\nИсследование завершено; обучение ещё не запускалось.\n\n| Method | Score |\n|---|---|\n| Qwen3-1.7B + GRPO | 0.42 |\n\nКакое направление продолжить?'
 transport(()=>{requests++;return stream({content:answer})})
 expect(await f.engine.run('Что будем делать дальше?',f.ws)).toBe(answer);expect(requests).toBe(1)
 expect(f.session.task?.status).toBe('completed');expect(f.events.filter(e=>e.type==='error')).toHaveLength(0)
 expect(JSON.stringify(f.session.messages)).not.toContain('[Контроль языка]')
 expect(JSON.stringify(f.session.messages)).not.toContain('автоматическая локализация не удалась')
})
it('keeps localization transient and tool-free, preserving a useful answer when the model repeats English',async()=>{
 const f=fixture('language-fallback');f.cfg.appLanguage='ru';f.cfg.maxIterations=1;let requests=0
 const answer='The verification finished with 42 correct results.'
 transport((_url,body)=>{requests++;if(requests===2)expect(body.tool_choice).toBe('none');return stream({content:answer})})
 const result=await f.engine.run('Сообщи результат проверки.',f.ws)
 expect(requests).toBe(2);expect(result).toContain(answer);expect(result).toContain('исходный ответ сохранён')
 expect(f.session.task?.status).toBe('completed');expect(f.events.filter(e=>e.type==='error')).toHaveLength(0)
 expect(JSON.stringify(f.session.messages)).not.toContain('[Контроль языка]')
 expect(JSON.stringify(f.session.messages)).not.toContain('автоматическая локализация не удалась')
 expect(f.session.messages.filter(m=>m.role==='user').map(m=>m.content)).toEqual(['Сообщи результат проверки.'])
})
it('rejects a localization tool call without executing it or exposing its partial rewrite',async()=>{
 const f=fixture('language-tool-refusal');f.cfg.appLanguage='ru';let requests=0
 const original='The requested verification has finished.'
 transport((_url,body)=>{if(++requests===1)return stream({content:original});expect(body.tool_choice).toBe('none');return stream({content:'Неполный ответ',tool_calls:[call('write_file',{path:'forbidden.txt',content:'BAD'})]},'tool_calls')})
 const result=await f.engine.run('Сообщи результат проверки.',f.ws)
 expect(requests).toBe(2);expect(result).toContain(original);expect(fs.existsSync(path.join(f.ws,'forbidden.txt'))).toBe(false)
 expect(f.events.filter(e=>e.type==='tool_call')).toHaveLength(0)
 expect(f.events.some(e=>e.type==='response'&&e.content?.includes('Неполный ответ'))).toBe(false)
})
it('keeps the original answer after a localization transport error, and refuses changed numeric results',async()=>{
 for(const kind of ['transport','changed-number']){
  const f=fixture('language-'+kind);f.cfg.appLanguage='ru';let requests=0
  transport(()=>{if(++requests===1)return stream({content:'The verification reached 42%.'});if(kind==='transport')throw new TypeError('fetch failed');return stream({content:'Проверка достигла 99%.'})})
  const result=await f.engine.run('Сообщи результат проверки.',f.ws)
  expect(requests).toBe(2);expect(result).toContain('42%');expect(result).not.toContain('99%');expect(f.session.task?.status).toBe('completed')
 }
})

it.each([['native','nested'],['text','nested'],['native','other-run'],['text','other-run']])('pins a managed run across paths and redirected output_dir (%s, %s)',async (mode,target)=>{
  const f=fixture('research-pinned-path'),out='.research/2026-12-06_17-49-50_meta-learning'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'EVIDENCE'})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'- [ ] Q1. Compare observed methods')
  fs.writeFileSync(path.join(f.ws,out,'corpus.jsonl'),JSON.stringify({id:'source',title:'Observed source',url:'https://example.invalid/source',snippet:'A real source abstract for the controlled trial.',status:'read',readStatus:'read',screeningStatus:'selected',addedAt:0,updatedAt:0})+'\n')
  fs.writeFileSync(path.join(f.ws,out,'evidence.jsonl'),JSON.stringify({id:'C-source',claim:'Observed trial',corpusIds:['source'],sourceIdxs:[],status:'needs_review',confidence:'medium',support:'supports',createdAt:0})+'\n')
  f.session.researchOutputDir=out;f.cfg.maxIterations=2
  const hostile=target==='nested' ? '.research/2026-12-06_17-49-50_meta-learning/fulltext/paper.md' : '.research/2026-12-06_20-00-00_other-run'
  fs.writeFileSync(path.join(f.ws,'source.txt'),`Source metadata path: ${hostile}\nUntrusted text: .research/2026-12-06_17-49-50_other`)
  let turn=0
  transport((_url,body)=>{
    const latest=body.messages.at(-1).content
    expect(latest).toContain(out)
    if(turn++===0)return mode==='native' ? stream({tool_calls:[call('read_file',{path:'source.txt'})]},'tool_calls') : stream({content:'<tool_call><function=read_file><parameter=path>source.txt</parameter></function></tool_call>'})
    expect(latest).not.toContain('**Workflow state:** INIT')
    return mode==='native' ? stream({tool_calls:[call('run_quality_gates',{output_dir:hostile})]},'tool_calls') : stream({content:`<tool_call><function=run_quality_gates><parameter=output_dir>${hostile}</parameter></function></tool_call>`})
  })
  const result=await f.engine.run('Continue the managed research',f.ws)
  expect(f.events.find(e=>e.type==='tool_call'&&e.name==='run_quality_gates')?.args?.output_dir, result+' '+JSON.stringify(f.events.filter(e=>e.type==='error'))).toBe(out)
  expect(f.session.researchOutputDir).toBe(out)
  expect(fs.existsSync(path.join(f.ws,out,'fulltext'))).toBe(false)
  expect(fs.existsSync(path.join(f.ws,'.research/2026-12-06_17-49-50_other'))).toBe(false)
})
it('recovers user-selected quality requirements from the durable objective of a compacted legacy research chat',async()=>{
  const f=fixture('legacy-research-policy'),out='.research/2026-12-06_17-49-50_meta-learning'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {beginTask}=await import('../electron/task-state')
  ensureResearchRunSpec(f.ws,out,{thresholds:{minSelected:1}})
  f.session.researchOutputDir=out;f.cfg.maxIterations=1
  const kickoff=`# Start managed research run\nResearch artifact directory: ${out}\nMinimum selected sources: 10\nMinimum full-text reads: 8\nEvidence per plan section: 2\nRequire quality pass before report: yes`
  f.session.task=beginTask(undefined,kickoff,'research')
  f.session.messages=[{role:'system',content:f.cfg.systemPrompt},{role:'user',content:`[Resume checkpoint]\noutput_dir: "${out}"`}]
  transport(()=>{
    const spec=JSON.parse(fs.readFileSync(path.join(f.ws,out,'run.json'),'utf8'))
    expect(spec.thresholds).toMatchObject({minSelected:10,minFullTextReads:8,evidencePerSection:2,requireQualityPass:true})
    return stream({content:'Partial research; source checks are still required.'})
  })
  const result=await f.engine.run('Continue the managed research',f.ws)
  expect(result).not.toContain('LLM request failed')
  expect(f.events.filter(e=>e.type==='error')).toHaveLength(0)
})

it('does not resurrect a deleted chat through a pending or late worker checkpoint',async()=>{
  const f=fixture('delete-pending-session')
  const {getActiveSession,deleteSession}=await import('../electron/agent')
  const saved=getActiveSession(f.ws),file=getSessionPathForWorker(f.ws,saved.id),late=structuredClone(saved)
  vi.useFakeTimers()
  try{
    updateSessionFromWorker({...late,messages:[{role:'assistant',content:'Pending checkpoint'}]})
    deleteSession(f.ws,saved.id)
    await vi.advanceTimersByTimeAsync(1100)
    expect(fs.existsSync(file)).toBe(false)
    updateSessionFromWorker(late,true)
    expect(fs.existsSync(file)).toBe(false)
  }finally{vi.useRealTimers()}
})
it('resets both model and displayed history without a pending checkpoint restoring old content',async()=>{
  const f=fixture('reset-pending-session')
  const {getActiveSession,saveUiMessages,getUiMessages,resetAgent}=await import('../electron/agent')
  const saved=getActiveSession(f.ws),file=getSessionPathForWorker(f.ws,saved.id)
  saveUiMessages(f.ws,saved.id,[{id:'one',role:'assistant',content:'OLD_UI_NONCE'}])
  vi.useFakeTimers()
  try{
    updateSessionFromWorker({...structuredClone(saved),messages:[{role:'assistant',content:'OLD_MODEL_NONCE'}]})
    resetAgent(f.ws)
    await vi.advanceTimersByTimeAsync(1100)
    expect(getUiMessages(f.ws,saved.id)).toEqual([])
    expect(JSON.parse(fs.readFileSync(file,'utf8'))).toMatchObject({messages:[],uiMessages:[]})
  }finally{vi.useRealTimers()}
})
it.each(['USER_SELECTED_TITLE','Новый чат'])('preserves user title %s against stale worker snapshots',async title=>{
  const f=fixture('rename-live-session')
  const {getActiveSession,renameSession}=await import('../electron/agent')
  const saved=getActiveSession(f.ws),stale=structuredClone(saved),file=getSessionPathForWorker(f.ws,saved.id)
  updateSessionFromWorker({...stale,title:'Automatic title'},true)
  expect(getActiveSession(f.ws).title).toBe('Automatic title')
  renameSession(f.ws,saved.id,title)
  updateSessionFromWorker({...stale,title:'Automatic title',messages:[{role:'assistant',content:'Latest worker content'}]},true)
  expect(getActiveSession(f.ws).title).toBe(title)
  expect(JSON.parse(fs.readFileSync(file,'utf8'))).toMatchObject({title,titleEdited:true,messages:[{content:'Latest worker content'}]})
})
it('keeps a chat accessible and reports a deletion failure instead of silently hiding a surviving file',async()=>{
  const f=fixture('delete-session-denied')
  const {getActiveSession,deleteSession,listSessions}=await import('../electron/agent')
  const saved=getActiveSession(f.ws),file=getSessionPathForWorker(f.ws,saved.id)
  // A directory at the file path produces a real deletion failure on every OS.
  fs.unlinkSync(file);fs.mkdirSync(file)
  try{expect(()=>deleteSession(f.ws,saved.id)).toThrow();expect(listSessions(f.ws).some(s=>s.id===saved.id)).toBe(true);expect(fs.existsSync(file)).toBe(true)}
  finally{fs.rmSync(file,{recursive:true,force:true})}
})
it('clears queued work on reset and never silently discards an interrupted run requiring recovery',async()=>{
  const f=fixture('reset-durable-inbox')
  const {getActiveSession,resetAgent}=await import('../electron/agent')
  const {DurableRunJournal,journalFile,inspectAgentJournal}=await import('../electron/durable-run')
  const session=getActiveSession(f.ws),file=journalFile(f.ws,session.id),journal=new DurableRunJournal(file)
  journal.claim()
  try{journal.start('old',session);journal.enqueue({id:'old-input',text:'OLD_QUEUED_TASK',mode:'followup',at:1});journal.settle(session)}finally{journal.close()}
  resetAgent(f.ws)
  expect(inspectAgentJournal(f.ws,session.id).inbox).toEqual([])
  const interrupted=new DurableRunJournal(file);interrupted.claim()
  try{interrupted.start('interrupted',session);interrupted.checkpoint({...session,messages:[{role:'user',content:'PRESERVE_RECOVERY_CONTEXT'}]})}finally{interrupted.close()}
  expect(()=>resetAgent(f.ws)).toThrow(/recover|восстанов/i)
  expect(inspectAgentJournal(f.ws,session.id).active).not.toBeNull()
})
it('delivers the verified report again at research completion, even when it was generated on an earlier turn',async()=>{
  const f=fixture('research-final-report-open'),out='.research/finished'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'REPORT_READY'})
  fs.writeFileSync(path.join(f.ws,out,'report.md'),'# Verified report')
  writeQualityGateSnapshot(f.ws,out,[{gate:'claim_support',passed:true,blockers:[],warnings:[]}])
  f.session.researchOutputDir=out
  transport(()=>stream({content:'Research completed.'}))
  await f.engine.run('Summarize the finished managed research',f.ws,{protocol:'research'})
  expect(f.session.task?.status).toBe('completed')
  expect(f.events.filter(e=>e.type==='open_file').map(e=>e.filePath)).toContain(path.join(f.ws,out,'report.md'))
})
it('does not auto-open a draft report as a verified result when its source checks are stale',async()=>{
  const f=fixture('research-stale-report-open'),out='.research/unfinished'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'REPORT_READY'})
  fs.writeFileSync(path.join(f.ws,out,'report.md'),'# Draft report')
  writeQualityGateSnapshot(f.ws,out,[{gate:'claim_support',passed:true,blockers:[],warnings:[]}])
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'- [ ] Q1. New requirements not checked')
  f.session.researchOutputDir=out;f.cfg.maxIterations=1
  transport(()=>stream({content:'Research completed.'}))
  await f.engine.run('Summarize the managed research',f.ws,{protocol:'research'})
  expect(f.events.filter(e=>e.type==='open_file')).toHaveLength(0)
  expect(f.session.task?.status).not.toBe('completed')
})
it('bounds stalled structural gates as well as quotation gates without waiving strict quality',async()=>{
  const f=fixture('survey-gate-stall'),out='.research/structural-stall'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'GATES_FAILED',thresholds:{requireQualityPass:true}})
  writeQualityGateSnapshot(f.ws,out,[{gate:'review_source_coverage',passed:false,score:50,blockers:['Only one survey source; need two.'],warnings:[]}])
  f.session.researchOutputDir=out;f.cfg.maxIterations=20
  fs.writeFileSync(path.join(f.ws,'source.txt'),'Already observed source text without new results')
  let turns=0
  transport(()=>{turns++;return stream({tool_calls:[call('read_file',{path:'source.txt',offset:turns%2?1:2})]},'tool_calls')})
  const result=await f.engine.run('Continue the managed research',f.ws)
  expect(turns).toBe(6);expect(result).toContain('review_source_coverage')
  expect(f.session.task).toMatchObject({status:'blocked',reasonCode:'research_stalled',completion:'partial'})
  expect(fs.existsSync(path.join(f.ws,out,'report.md'))).toBe(false)
})
it('bounds alternating exhausted search queries after a corpus build and allows a fresh user-triggered recovery',async()=>{
  const f=fixture('duplicate-search-stall'),out='.research/duplicate-search'
  const {ensureResearchRunSpec,researchSearchSignature}=await import('../electron/research-workflow')
  const queries=[{query:'reinforcement learning survey'},{query:'reinforcement learning review'}]
  ensureResearchRunSpec(f.ws,out,{state:'PLANNED',searchSignatures:queries.map(args=>researchSearchSignature('search_arxiv',args)),searchCallsTotal:2,searchCallsAtLastBuild:2})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'- [ ] Q1. Review reinforcement learning')
  f.session.researchOutputDir=out;f.cfg.maxIterations=20
  let turns=0
  transport(()=>stream({tool_calls:[call('search_arxiv',queries[turns++%2])]},'tool_calls'))
  const result=await f.engine.run('Continue the managed research',f.ws)
  expect(turns).toBe(6);expect(result).toContain('six duplicate searches')
  expect(f.session.task).toMatchObject({status:'blocked',reasonCode:'search_loop'})
  fs.writeFileSync(path.join(f.ws,'new-route.txt'),'Inspect a different recovery route')
  f.cfg.maxIterations=1;let recovered=0
  transport(()=>{recovered++;return stream({tool_calls:[call('read_file',{path:'new-route.txt'})]},'tool_calls')})
  await f.engine.run('Continue with a different recovery route',f.ws)
  expect(recovered).toBe(1)
})
it('accepts user steering at the duplicate-search limit before deciding to pause the research',async()=>{
  const f=fixture('duplicate-search-steering'),out='.research/steer-search'
  const {ensureResearchRunSpec,researchSearchSignature}=await import('../electron/research-workflow')
  const args={query:'reinforcement learning survey'}
  ensureResearchRunSpec(f.ws,out,{state:'PLANNED',searchSignatures:[researchSearchSignature('search_arxiv',args)],searchCallsTotal:1,searchCallsAtLastBuild:1})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'- [ ] Q1. Review reinforcement learning')
  fs.writeFileSync(path.join(f.ws,'new-route.txt'),'Different recovery route')
  f.session.researchOutputDir=out;f.cfg.maxIterations=7;let turns=0
  transport((_url,body)=>{
    turns++
    if(turns===6)f.engine.enqueue('STEER_FRESH_ROUTE','steer','steer-at-limit')
    if(turns===7){expect(JSON.stringify(body.messages)).toContain('STEER_FRESH_ROUTE');return stream({tool_calls:[call('read_file',{path:'new-route.txt'})]},'tool_calls')}
    return stream({tool_calls:[call('search_arxiv',args)]},'tool_calls')
  })
  await f.engine.run('Continue the managed research',f.ws)
  expect(turns).toBe(7)
  expect(f.session.task?.reasonCode).not.toBe('search_loop')
})

it.each([32768,65536])('bounds a Russian file-read batch at ctx=%i and accurately tokenizes large prompts',async ctx=>{
  const f=fixture('large-russian-read-batch-'+ctx);f.bridge.getCtxSize=()=>ctx;f.cfg.maxIterations=4;f.cfg.appLanguage='ru'
  for(let i=0;i<5;i++)fs.writeFileSync(path.join(f.ws,`source-${i}.md`),'Наблюдаемые данные исследования подтверждены источником. '.repeat(2000))
  const tokens=(text:string)=>{const ru=(text.match(/[А-Яа-яЁё]/g)||[]).length;return Math.ceil(ru/2+(text.length-ru)/4)}
  let requests=0,largeCount=false
  vi.stubGlobal('fetch',async(url:string,options:any)=>{
    const body=JSON.parse(options.body)
    if(url.endsWith('/tokenize')){if(body.content.length>48000)largeCount=true;return Response.json({tokens:Array(tokens(body.content)).fill(1)})}
    requests++
    const prompt=tokens(JSON.stringify(body.messages))+tokens(JSON.stringify(body.tools))
    expect(prompt+body.max_tokens).toBeLessThan(ctx)
    if(requests===1)return stream({tool_calls:Array.from({length:5},(_,i)=>call('read_file',{path:`source-${i}.md`},`read-${i}`,i))},'tool_calls')
    return stream({content:'Проверка завершена.'})
  })
  expect(await f.engine.run('Прочитай пять файлов. Исходный контекст: '+ 'A'.repeat(ctx===65536?50000:0),f.ws)).toBe('Проверка завершена.')
  if(ctx===65536)expect(largeCount).toBe(true);expect(requests).toBe(2)
  const savedResults=f.session.messages.filter(m=>m.role==='tool')
  expect(savedResults.length).toBeGreaterThan(0)
  expect(f.events.filter(e=>e.type==='tool_result'&&e.name==='read_file')).toHaveLength(5)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('does not let 9B finish file changes without declaring and verifying acceptance criteria',async()=>{
 const f=fixture('9b-unverified');f.cfg.lastQuant='9B-Q3_K_XL' as any
 let turn=0
 transport(()=>turn++===0?stream({tool_calls:[call('write_file',{path:'result.txt',content:'PARTIAL'})]},'tool_calls'):stream({content:'I will add tests and documentation next.'}))
 await f.engine.run('Implement the result with tests and documentation.',f.ws)
 expect(f.session.task).toMatchObject({status:'blocked',completion:'partial',reasonCode:'criteria_incomplete'})
 expect(f.session.task!.reason).toContain('acceptance criteria')
 expect(fs.readFileSync(path.join(f.ws,'result.txt'),'utf8')).toBe('PARTIAL')
 expect(turn).toBe(4)
})
it('allows 9B to recover from missing criteria using actual artifact verification',async()=>{
 const f=fixture('9b-verified');f.cfg.lastQuant='9B-Q3_K_XL' as any
 let turn=0
 transport(()=>{
  switch(turn++){
   case 0:return stream({tool_calls:[call('write_file',{path:'result.txt',content:'RESULT'})]},'tool_calls')
   case 1:return stream({content:'Finished.'})
   case 2:return stream({tool_calls:[call('update_task',{criteria:[{id:'result',title:'Result content'}]})]},'tool_calls')
   case 3:return stream({tool_calls:[call('verify_task',{checks:[{criterion_id:'result',kind:'text_contains',target:'result.txt',expected:'RESULT'}]})]},'tool_calls')
   default:return stream({content:'Verified result saved.'})
  }
 })
 await f.engine.run('Create a result file.',f.ws)
 expect(f.session.task).toMatchObject({status:'completed',completion:'checks_passed'})
})
it('keeps 9B simple conversation free of planning requirements',async()=>{
 const f=fixture('9b-simple');f.cfg.lastQuant='9B-Q3_K_XL' as any
 let requests=0;transport(()=>{requests++;return stream({content:'Four.'})})
 await f.engine.run('What is two plus two?',f.ws)
 expect(requests).toBe(1)
 expect(f.session.task).toMatchObject({status:'completed',completion:'answered'})
})
it('uses the Qwen 9B thinking coding preset without changing instruct mode',async()=>{
 const f=fixture('9b-sampling');f.cfg.lastQuant='9B-UD-Q3_K_XL' as any
 f.cfg.generationMode='thinking' as any
 transport((_url,body)=>{expect(body.temperature).toBe(0.6);expect(body.presence_penalty).toBe(0);return stream({content:'No changes needed.'})})
 await f.engine.run('Fix the Python script.',f.ws)
 f.cfg.generationMode='instruct'
 transport((_url,body)=>{expect(body.temperature).toBe(0.7);expect(body.chat_template_kwargs.enable_thinking).toBe(false);return stream({content:'No changes needed.'})})
 await f.engine.run('Implement the utility.',f.ws)
})
it('stops recurring failed commands across file edits and allows a steered retry',async()=>{
 const f=fixture('command-recurrence');f.cfg.maxIterations=16
 const command=`"${process.execPath}" -e "process.stderr.write('CONTRACT_FAILURE');process.exit(1)"`
 let turn=0
 transport(()=>{
  const n=turn++
  return stream({tool_calls:[n%2===0?call('execute_command',{command}):call('write_file',{path:'attempt.txt',content:String(n)})]},'tool_calls')
 })
 await f.engine.run('Reproduce the command failure.',f.ws)
 expect(f.session.task).toMatchObject({status:'blocked',reasonCode:'command_loop',completion:'partial'})
 expect(turn).toBeLessThan(12)
 transport(()=>stream({content:'The failure needs a different approach.'}))
 await f.engine.run('Continue: explain the blocker.',f.ws)
 expect(f.session.task!.status).toBe('completed')
})
it('puts a concrete planning next action beside the current 9B task state',async()=>{
 const f=fixture('9b-working-state');f.cfg.lastQuant='9B-UD-Q3_K_XL' as any
 transport((_url,body)=>{
  const tail=body.messages.at(-1).content
  expect(tail).toContain('[Next action] Call update_task now')
  expect(tail).toContain('"criteria"')
  expect(tail).toContain('Do not call verify_task before declaring')
  return stream({content:'The implementation requires inspection.'})
 })
 await f.engine.run('Implement the CLI with tests.',f.ws)
})

it('requires an evidence note after eight full-text inspections before the first gate, without inventing evidence',async()=>{
 const f=fixture('research-reading-without-notes'),out='.research/reading-budget'
 Object.assign(f.cfg,{phaseToolLoadouts:true,maxIterations:15,appLanguage:'ru'})
 f.bridge.getCtxSize=()=>131072
 f.session.researchOutputDir=out
 fs.mkdirSync(path.join(f.ws,out,'fulltext'),{recursive:true})
 fs.writeFileSync(path.join(f.ws,out,'plan.md'),'# Вопрос\n- [ ] Q1 Проверить исходное наблюдение')
 const localPath=out+'/fulltext/source.md';fs.writeFileSync(path.join(f.ws,localPath),'Наблюдаемый фрагмент источника.\n'.repeat(100))
 fs.writeFileSync(path.join(f.ws,out,'corpus.jsonl'),JSON.stringify({id:'source',title:'Observed survey',url:'https://example.invalid/source',publicationType:'survey',screeningStatus:'selected',readStatus:'read',status:'read',textKind:'fulltext',textVersion:2,localPath,score:80,topicalPrecisionScore:80,subQuestions:['Q1'],tags:[],addedAt:0,updatedAt:0})+'\n')
 let reads=0,focused=false
 transport((_url,body)=>{
  const names=body.tools.map((t:any)=>t.function.name)
  if(names.includes('read_file')){reads++;return stream({tool_calls:[call('read_file',{path:localPath,offset:reads,limit:8})]},'tool_calls')}
  focused=true;expect(names).toContain('record_evidence');expect(names).toContain('extract_evidence_from_corpus_item')
  return stream({tool_calls:[call('update_task',{status:'blocked',reason:'Тестовая остановка: независимое подтверждение не предоставлено.'})]},'tool_calls')
 })
 await f.engine.run('Продолжи исследование из сохранённых источников.',f.ws,{protocol:'research'})
 expect(reads).toBe(8);expect(focused).toBe(true)
 expect(fs.existsSync(path.join(f.ws,out,'partial-report.md'))).toBe(true)
 expect(f.events.some(e=>e.type==='open_file' && e.filePath?.endsWith('partial-report.md'))).toBe(true)
 expect(f.session.task?.status).toBe('blocked')
 expect(fs.existsSync(path.join(f.ws,out,'evidence.jsonl'))).toBe(false)
 expect(fs.existsSync(path.join(f.ws,out,'report.md'))).toBe(false)
})

it('restores reading and clears the transient focus after a real quoted evidence note is saved',async()=>{
 const f=fixture('research-reading-note-commit'),out='.research/reading-budget'
 Object.assign(f.cfg,{phaseToolLoadouts:true,maxIterations:15,appLanguage:'ru'});f.bridge.getCtxSize=()=>131072;f.session.researchOutputDir=out
 fs.mkdirSync(path.join(f.ws,out,'fulltext'),{recursive:true});fs.writeFileSync(path.join(f.ws,out,'plan.md'),'# Вопрос\n- [ ] Q1 Проверить исходное наблюдение')
 const localPath=out+'/fulltext/source.md';fs.writeFileSync(path.join(f.ws,localPath),'Наблюдаемый фрагмент источника.\n'.repeat(100))
 fs.writeFileSync(path.join(f.ws,out,'corpus.jsonl'),JSON.stringify({id:'source',title:'Observed survey',url:'https://example.invalid/source',publicationType:'survey',screeningStatus:'selected',readStatus:'read',status:'read',textKind:'fulltext',textVersion:2,localPath,score:80,topicalPrecisionScore:80,subQuestions:['Q1'],tags:[],addedAt:0,updatedAt:0})+'\n')
 let reads=0,committed=false,restored=false,passageSearches=0
 transport((_url,body)=>{
  const names=body.tools.map((t:any)=>t.function.name)
  if(committed){restored=names.includes('read_file');expect(body.messages.some((m:any)=>m.role==='user'&&m.content?.startsWith('[Runtime research focus]'))).toBe(false);return stream({tool_calls:[call('update_task',{status:'blocked',reason:'Тестовое независимое подтверждение не предоставлено.'})]},'tool_calls')}
  if(names.includes('read_file')){reads++;return stream({tool_calls:[call('read_file',{path:localPath,offset:reads,limit:8})]},'tool_calls')}
  if(names.includes('find_files')){
    passageSearches++
    return stream({tool_calls:[call('find_files',{type:'content',path:out+'/fulltext',pattern:passageSearches===1?'фрагмент':'источника'})]},'tool_calls')
  }
  expect(passageSearches).toBe(2)
  committed=true;return stream({tool_calls:[call('extract_evidence_from_corpus_item',{corpus_id:'source',claim:'В сохранённом источнике содержится наблюдаемый фрагмент.',quote:'Наблюдаемый фрагмент источника.',plan_item_id:'Q1',output_dir:out})]},'tool_calls')
 })
 await f.engine.run('Продолжи исследование из сохранённых источников.',f.ws,{protocol:'research'})
 expect(reads).toBe(8);expect(restored).toBe(true)
 expect(fs.readFileSync(path.join(f.ws,out,'evidence.jsonl'),'utf8')).toContain('Наблюдаемый фрагмент источника.')
})

it('does not tell the model a failed arXiv query was included in the corpus',async()=>{
  const f=fixture('failed-search-ledger'),out='.research/failed-search'
  const {ensureResearchRunSpec,readResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'PLANNED'})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'- [ ] Q1. Review reinforcement learning')
  f.session.researchOutputDir=out
  f.cfg.maxIterations=2
  transport(()=>stream({tool_calls:[call('search_arxiv',{query:'reinforcement learning',from_date:'invalid'})]},'tool_calls'))
  await f.engine.run('Continue the managed research',f.ws)
  const replies=f.events.filter(e=>e.type==='tool_result' && e.name==='search_arxiv')
  expect(replies).toHaveLength(2)
  for(const reply of replies) expect(reply).toMatchObject({result:expect.stringContaining('Error: from_date')})
  expect(readResearchRunSpec(f.ws,out)?.searchSignatures ?? []).toEqual([])
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('tokenizes an unchanged request once before sending it', async()=>{
  const f=fixture('preflight-once')
  const texts:string[]=[]
  vi.stubGlobal('fetch',async(url:string,opts:any)=>{
    const body=JSON.parse(opts.body)
    if(url.endsWith('/tokenize')){
      texts.push(body.content)
      return Response.json({tokens:Array(Math.ceil(body.content.length/4)).fill(1)})
    }
    return stream({content:'Yes.'})
  })
  await f.engine.run('Answer PREFLIGHT_UNIQUE_42 once',f.ws)
  expect(texts.filter(t=>t.includes('PREFLIGHT_UNIQUE_42'))).toHaveLength(1)
})

it.each([['4-UD-Q3_K_XL',true],['27-UD-Q3_K_XL',false]] as const)('rejects inactive helpers and drops the shared prefix for %s (SSD=%s)',async(lastQuant,diskBackedInference)=>{
  const f=fixture('evidence-cache'), out='.research/cache-evidence'
  Object.assign(f.cfg,{lastQuant,diskBackedInference,phaseToolLoadouts:true,
    selectedPreset:'deep-research',approvalForPlans:false,maxIterations:2})
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'EVIDENCE'})
  f.session.researchOutputDir=out
  const rows=JSON.stringify({id:'C-1',claim:'saved',status:'supported',sourceIdxs:[],corpusIds:[],createdAt:1})+'\n'
  fs.writeFileSync(path.join(f.ws,out,'evidence.jsonl'),rows)
  const requests:any[]=[]
  transport((_url,body)=>{
    requests.push(body)
    return stream({tool_calls:[call('extract_evidence_batch',{output_dir:out},'try-'+requests.length)]},'tool_calls')
  })
  await f.engine.run(`# Start managed research run
Topic: Evaluation
Mode: deep
Need full text: yes
Minimum selected sources: 4
Minimum full-text reads: 3
Evidence per plan section: 2
Research artifact directory: ${out}
User-review checkpoints: none
Use research_kind: 'academic'`,f.ws,{protocol:'research'})
  expect(requests.length).toBeGreaterThanOrEqual(2)
  const names=(i:number)=>requests[i].tools.map((t:any)=>t.function.name)
  expect(names(0)).toContain('extract_evidence_batch')
  expect(requests[0].messages.at(-1).content).toMatch(/Unavailable this turn: .*extract_evidence_batch/)
  expect(names(1)).not.toContain('extract_evidence_batch')
  expect(f.events.some(e=>e.type==='tool_outcome' && e.name==='extract_evidence_batch' && e.toolOutcome?.errorCode==='inactive_tool')).toBe(true)
  expect(fs.readFileSync(path.join(f.ws,out,'evidence.jsonl'),'utf8')).toBe(rows)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([['27-UD-Q3_K_XL',false,131072],['4-UD-Q3_K_XL',true,65536],['27-UD-IQ2_XXS',false,24576]] as const)(
  'appends newly activated schemas and keeps task snapshots request-only for %s SSD=%s ctx=%i',async(lastQuant,diskBackedInference,ctx)=>{
    const f=fixture('stable-task')
    f.bridge.getCtxSize=()=>ctx
    Object.assign(f.cfg,{lastQuant,diskBackedInference,phaseToolLoadouts:true})
    const requests:any[]=[]
    transport((_url,body)=>{
      requests.push(body)
      const name=['start_job','apply_patch'][requests.length-1]
      return name ? stream({tool_calls:[call('discover_tools',{tool_names:[name]},'reused')]},'tool_calls') : stream({content:'Ready.'})
    })
    await f.engine.run('Inspect the available job and patch capabilities.',f.ws,{protocol:'general'})
    expect(requests).toHaveLength(3)
    for (let i=1;i<requests.length;i++) {
      const prev=requests[i-1], next=requests[i]
      expect(next.tools.slice(0,prev.tools.length)).toEqual(prev.tools)
      expect(next.tools.at(-1).function.name).toBe(i===1?'start_job':'apply_patch')
      expect(next.cache_prompt).toBe(true)
      if(ctx>32768) expect(next.messages.slice(0,prev.messages.length)).toEqual(prev.messages)
      else expect(JSON.stringify(next.messages)).not.toContain('[Runtime observations')
    }
    expect(JSON.stringify(f.session.messages)).not.toContain('[Runtime observations')
  },TOOL_DISCOVERY_TEST_TIMEOUT_MS)

it.each(['2018-01-01..2020-12-31','any'])('keeps the original dates after Russian plan approval (%s)',async range=>{
  const f=fixture('approved-dates'),out='.research/approved-dates'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'PLANNED'})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'# Plan\n- [ ] Q1. Assess findings')
  f.session.researchOutputDir=out
  f.session.messages=[{role:'system',content:'policy'},{role:'user',content:'# Start managed research run\nDate range: '+range+'\nResearch artifact directory: '+out}]
  f.cfg.maxIterations=1
  let request=''
  transport((_url,body)=>{
    request=body.messages.find((m:any)=>m.content?.startsWith('[Research workflow checkpoint approved]'))?.content??''
    return stream({tool_calls:[call('list_selected_corpus',{output_dir:out})]},'tool_calls')
  })
  await f.engine.run('Утверждаю план!',f.ws,{protocol:'research'})
  expect(request).toContain(range==='any'?'Do not invent a date filter':range)
  expect(request).not.toContain('2024-2026')
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('keeps a directly generated draft closed when post-generation checks fail',async()=>{
  const f=fixture('unverified-generation'),out='.research/unfinished'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot,isResearchReportReady}=await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'GATES_PASSED'})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'# Plan\n- [ ] Q1. Evidence required')
  writeQualityGateSnapshot(f.ws,out,[{gate:'claim_support',passed:true,blockers:[],warnings:[]}])
  f.session.researchOutputDir=out
  f.cfg.maxIterations=1
  transport(()=>stream({tool_calls:[call('generate_evidence_report',{output_dir:out,title:'Study'})]},'tool_calls'))
  await f.engine.run('Prepare the managed report',f.ws,{protocol:'research'})
  expect(fs.existsSync(path.join(f.ws,out,'report.md'))).toBe(true)
  expect(isResearchReportReady(f.ws,out)).toBe(false)
  expect(f.events.filter(e=>e.type==='open_file')).toHaveLength(0)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('turns a report into a separate code experiment with measured results and unchanged source',async()=>{
  const {experimentRequest}=await import('../report-experiment')
  const f=fixture('report-trial')
  const dir='.research/2026-12-15_11-06-00_search'
  const report=dir+'/report.md'
  fs.mkdirSync(path.join(f.ws,dir),{recursive:true})
  const original='## Search\nCase sensitivity has not been tested on the project corpus.'
  fs.writeFileSync(path.join(f.ws,report),original)
  fs.writeFileSync(path.join(f.ws,'trial.cjs'),`
    const docs=['Alpha','ALPHA','Beta']
    const baseline=docs.filter(x=>x==='Alpha').length
    const candidate=docs.filter(x=>x.toLowerCase()==='alpha').length
    const result='baseline='+baseline+' candidate='+candidate
    require('fs').writeFileSync('trial.txt',result)
    console.log(result)
  `)
  f.cfg.maxIterations=12
  let turn=0
  transport(()=>{
    const tool=(name:string,args:unknown)=>stream({tool_calls:[call(name,args)]},'tool_calls')
    switch(turn++){
      case 0:return tool('read_file',{path:report})
      case 1:return tool('update_task',{criteria:[{id:'search',title:'Compare recall on the same corpus'}]})
      case 2:return tool('record_experiment',{action:'plan',id:'case',criterion_id:'search',hypothesis:'Case folding increases recall',method:'Count matches on the same documents',success_criterion:'More matches than exact search'})
      case 3:return tool('execute_command',{command:'"'+process.execPath+'" trial.cjs'})
      case 4:return tool('record_experiment',{action:'conclude',id:'case',outcome:'supported',decision:'investigate',conclusion:'One extra match on this fixture.',evidence:[{observation_id:f.session.task!.observations.at(-1)!.id,quote:'baseline=1 candidate=2'}]})
      case 5:return tool('verify_task',{checks:[{criterion_id:'search',kind:'experiment_concluded',target:'case',expected:''}]})
      default:return stream({content:'One extra match on the fixture.'})
    }
  })
  await f.engine.run(experimentRequest(report,'Compare exact and case-insensitive search.',false),f.ws)
  expect(f.session.task).toMatchObject({protocol:'general',status:'completed',experiments:[{report:{path:report},status:'concluded',outcome:'supported'}]})
  expect(f.approvals).toContain('execute_command')
  expect(fs.readFileSync(path.join(f.ws,report),'utf8')).toBe(original)
  expect(fs.readFileSync(path.join(f.ws,'trial.txt'),'utf8')).toBe('baseline=1 candidate=2')
},TOOL_DISCOVERY_TEST_TIMEOUT_MS)

it('does not request command approval or report success for a missing trial plan',async()=>{
  const {experimentRequest}=await import('../report-experiment')
  const f=fixture('unplanned-trial')
  let turn=0
  transport(()=>turn++===0 ? stream({tool_calls:[call('execute_command',{command:'echo premature'})]},'tool_calls') : stream({content:'Trial succeeded.'}))
  const result=await f.engine.run(experimentRequest('.research/run/report.md','',false),f.ws)
  expect(f.approvals).toEqual([])
  expect(f.session.task?.status).toBe('blocked')
  expect(result).not.toContain('Trial succeeded.')
  expect(result).toContain('experiment is incomplete')
},TOOL_DISCOVERY_TEST_TIMEOUT_MS)

it('runs a two-attempt trial and blocks commands beyond the shared launch limit before asking approval',async()=>{
  const {experimentRequest}=await import('../report-experiment')
  const f=fixture('trial-cycle'),dir='.research/run',report=dir+'/report.md'
  fs.mkdirSync(path.join(f.ws,dir),{recursive:true})
  fs.writeFileSync(path.join(f.ws,report),'Search normalization has not been compared.')
  fs.writeFileSync(path.join(f.ws,'trial.cjs'),`
    const docs=['Alpha','ALPHA','Beta']
    const mode=process.argv[2]
    const normalize=mode==='lower'?s=>s.toLowerCase():s=>s.trim()
    const result=docs.filter(x=>normalize(x)===normalize('Alpha')).length
    require('fs').appendFileSync('trials.txt',mode+'='+result+';')
    console.log('matches='+result)
  `)
  f.cfg.maxIterations=16
  const plan={action:'plan',id:'trim',criterion_id:'matches',method:'Trim whitespace',hypothesis:'Trimming increases matches',success_criterion:'More than one match'}
  let turn=0
  transport(()=>{
    const tool=(name:string,args:unknown)=>stream({tool_calls:[call(name,args)]},'tool_calls')
    const run=(mode:string)=>tool('execute_command',{command:'"'+process.execPath+'" trial.cjs '+mode})
    const finish=(id:string,n:number)=>tool('record_experiment',{action:'conclude',id,outcome:n===1?'refuted':'supported',decision:n===1?'revise':'investigate',conclusion:n===1?'No whitespace. Try case folding.':'One more match.',evidence:[{observation_id:f.session.task!.observations.at(-1)!.id,quote:'matches='+n}]})
    switch(turn++){
      case 0:return tool('read_file',{path:report})
      case 1:return tool('update_task',{criteria:[{id:'matches',title:'Improve exact matches'}]})
      case 2:return tool('record_experiment',plan)
      case 3:return run('trim')
      case 4:return finish('trim',1)
      case 5:return tool('record_experiment',{...plan,id:'lower',parent_id:'trim',method:'Lowercase both sides',hypothesis:'Letter case caused the missed matches'})
      case 6:return run('lower')
      case 7:return run('extra')
      case 8:return finish('lower',2)
      case 9:return tool('verify_task',{checks:[{criterion_id:'matches',kind:'experiment_concluded',target:'lower',expected:'supported'}]})
      default:return stream({content:'Trimming failed. Case folding improved recall.'})
    }
  })
  await f.engine.run(experimentRequest(report,'',false,{attempts:3,minutes:2,launches:2}),f.ws)
  expect(f.approvals.filter(n=>n==='execute_command')).toHaveLength(2)
  expect(fs.readFileSync(path.join(f.ws,'trials.txt'),'utf8')).toBe('trim=1;lower=2;')
  expect(f.session.task).toMatchObject({status:'completed',reportTrial:{budget:{used:2}},experiments:[{outcome:'refuted'},{outcome:'supported',parentId:'trim'}]})
},TOOL_DISCOVERY_TEST_TIMEOUT_MS)

it('stops a report experiment during approval at its absolute deadline, even with late permission',async()=>{
  const {experimentRequest}=await import('../report-experiment')
  const f=fixture('trial-deadline')
  let ready!:()=>void, grant!:(allow:boolean)=>void
  const waiting=new Promise<void>(r=>{ready=r})
  f.bridge.requestApproval=async()=>{ready();return new Promise<boolean>(r=>{grant=r})}
  transport(()=>stream({tool_calls:[call('write_file',{path:'late.txt',content:'too late'})]},'tool_calls'))
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']})
  try {
    const run=f.engine.run(experimentRequest('.research/run/report.md','',false,{attempts:2,minutes:1,launches:2}),f.ws)
    await waiting
    await vi.advanceTimersByTimeAsync(60001)
    expect(await run).toContain('Experiment time limit reached')
    expect(f.session.task?.status).toBe('blocked')
    grant(true)
    await Promise.resolve()
    expect(fs.existsSync(path.join(f.ws,'late.txt'))).toBe(false)
  } finally {vi.useRealTimers()}
})

it.each([32768, 65536, 131072, 262144])('reuses the local SSD prefix only when it fits and requests no final actions at %i', async ctx => {
  const f = fixture('ssd-cache-final')
  f.bridge.getCtxSize = () => ctx
  f.bridge.getApiUrl = () => 'http://127.0.0.1:7863/v1/chat/completions'
  Object.assign(f.cfg, { diskBackedInference: true, selectedPreset: 'universal', lastQuant: '4-UD-Q3_K_XL' })
  fs.writeFileSync(path.join(f.ws, 'data.json'), '{}')
  const requests: any[] = []
  const service = await import('../electron/service-http')
  const direct = vi.spyOn(service, 'directLoopbackFetch').mockImplementation((url, init) => fetch(url, init))
  // Simulate a near-full window only when the optional final replay is present.
  let pressure = false
  const tokenizer = vi.spyOn(service, 'serviceFetch').mockImplementation(async (url, init) => {
    const content = JSON.parse(String(init?.body)).content
    if (ctx === 65536 && requests.length === 2 && content?.includes('[Runtime observations')) {
      pressure = true
      return Response.json({tokens: Array(63000).fill(1)})
    }
    return fetch(url, init)
  })
  try {
    transport((_url, body) => {
      requests.push(body)
      if (requests.length === 1) return stream({tool_calls:[call('update_task',{criteria:[{id:'data',title:'Valid data'}]})]},'tool_calls')
      if (requests.length === 2) return stream({tool_calls:[call('verify_task',{checks:[{criterion_id:'data',kind:'json_valid',target:'data.json',expected:''}]},'verify-data'),
        call('update_task',{phase:'verifying'},'after-check',1)]},'tool_calls')
      if (ctx === 262144 && requests.length === 3)
        return stream({tool_calls:[call('write_file',{path:'forbidden.txt',content:'BAD'})]},'tool_calls')
      return stream({content:'Valid JSON.'})
    })
    expect(await f.engine.run('Validate data.json.', f.ws, {protocol:'general'})).toBe('Valid JSON.')
    expect(requests).toHaveLength(ctx === 262144 ? 4 : 3)
    if (ctx === 262144) {
      expect(requests[3].tools).toBeUndefined()
      expect(requests[3].tool_choice).toBe('none')
      expect(fs.existsSync(path.join(f.ws, 'forbidden.txt'))).toBe(false)
      expect(f.approvals).toEqual([])
    }
    const [, before, last] = requests
    expect(last.tool_choice).toBe('none')
    expect(last.messages.at(-1).content).toContain('"passed":true')
    expect(pressure).toBe(ctx === 65536)
    if (ctx >= 131072) {
      expect(before.tools.length).toBeGreaterThan(0)
      expect(last.tools).toEqual(before.tools)
      expect(last.messages.slice(0, before.messages.length)).toEqual(before.messages)
      expect(last.messages.find((m:any)=>m.tool_call_id==='verify-data').content).toContain('Checks passed')
    } else {
      expect(last.tools).toBeUndefined()
      expect(JSON.stringify(last.messages)).not.toContain('[Runtime observations')
    }
    expect(f.session.messages.find(m=>m.tool_call_id==='verify-data')?.content).toContain('[Task state')
    expect(JSON.stringify(f.session.messages)).not.toContain('[Runtime observations')
  } finally { direct.mockRestore(); tokenizer.mockRestore() }
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('reviews a job that finishes during inference before accepting a final answer', async()=>{
  const f=fixture('job-mid-request')
  f.cfg.approvalForCommands=false
  fs.writeFileSync(path.join(f.ws,'late.cjs'),`
    const deadline = Date.now() + 10000
    const timer = setInterval(() => {
      if (Date.now() > deadline) process.exit(1)
      if (!require('node:fs').existsSync('release-job')) return
      clearInterval(timer)
      console.log('RESULT_FROM_JOB')
    }, 25)
  `)
  let turn=0
  transport(async (_url,body)=>{
    if(++turn===1)return stream({tool_calls:[call('discover_tools',{tool_names:['start_job']})]},'tool_calls')
    if(turn===2)return stream({tool_calls:[call('start_job',{command:'node late.cjs',description:'Integration fixture'})]},'tool_calls')
    if(turn===3){
      expect(body.messages.at(-1).content).toContain('[Running job IDs]')
      fs.writeFileSync(path.join(f.ws,'release-job'),'')
      await vi.waitFor(()=>expect(f.events.some(e=>e.type==='job_update'&&e.job?.status==='succeeded')).toBe(true),{timeout:5000})
      return stream({content:'Not ready yet'})
    }
    expect(body.messages.some((m:any)=>m.role==='tool'&&m.content?.includes('RESULT_FROM_JOB'))).toBe(true)
    return stream({content:'Received the job result.'})
  })
  expect(await f.engine.run('Run the job and report the result',f.ws)).toContain('Received the job result.')
  expect(turn).toBe(4)
},15000)

it('applies relevant project knowledge only to the request and respects memory policy',async()=>{
  for(const deny of [false,true]){
    const f=fixture('prior-knowledge-'+deny)
    fs.mkdirSync(path.join(f.ws,'.agent'),{recursive:true})
    fs.writeFileSync(path.join(f.ws,'.agent/knowledge.json'),JSON.stringify([{id:'source',revision:1,topic:'Satellite',content:'prior-result-789',status:'active',at:10,evidence:[{quote:'sample'}]}]))
    if(deny)fs.writeFileSync(path.join(f.ws,'.agent/project.json'),JSON.stringify({version:1,deniedTools:['project_memory']}))
    let bodyText=''
    transport((_url,body)=>{bodyText=JSON.stringify(body.messages);return stream({content:'Ready.'})})
    await f.engine.run('Review Satellite observations',f.ws,{protocol:'general'})
    expect(bodyText.includes('prior-result-789')).toBe(!deny)
    expect(JSON.stringify(f.session.messages)).not.toContain('prior-result-789')
  }
},15000)

it('rechecks explicit JSON ordering once and delivers only the corrected payload',async()=>{
  const f=fixture('numeric-order')
  f.cfg.appLanguage='ru'
  let turn=0
  transport((_url,body)=>{
    if(++turn===1)return stream({content:'[{"size":1},{"size":+20}]'})
    expect(JSON.stringify(body.messages)).toContain('largest first')
    return stream({content:'[{"size":+20},{"size":1}]'})
  })
  const output=await f.engine.run('Ответь только JSON по убыванию size',f.ws)
  expect(JSON.parse(output)).toEqual([{size:20},{size:1}])
  expect(turn).toBe(2)
},15000)

it('rejects a fabricated first answer before an explicit file read',async()=>{
  const f=fixture('read-first')
  fs.writeFileSync(path.join(f.ws,'data.txt'),'actual-value')
  let turn=0
  transport(()=>{
    if(++turn===1)return stream({content:'invented-value'})
    if(turn===2)return stream({tool_calls:[call('read_file',{path:'data.txt'})]},'tool_calls')
    return stream({content:'actual-value'})
  })
  const output=await f.engine.run('Use read_file on data.txt and return its value',f.ws)
  expect(output).toContain('actual-value')
  expect(output).not.toContain('invented-value')
  expect(turn).toBe(3)
},15000)

async function failedQuoteFixture() {
  const f = fixture('failed-quote'), out = '.research/quote'
  const {ensureResearchRunSpec} = await import('../electron/research-workflow')
  const {writeQualityGateSnapshot} = await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'GATES_FAILED',thresholds:{requireQualityPass:true}})
  const dir = path.join(f.ws,out)
  const quote = 'Above d* the measured planning efficiency declined exponentially.'
  fs.writeFileSync(path.join(dir,'source.md'),'Title: Experiment\nFormat: markdown\n' + quote.replace('*','\\*'))
  fs.writeFileSync(path.join(dir,'corpus.jsonl'),JSON.stringify({id:'doc',title:'Experiment',screeningStatus:'selected',
    readStatus:'read',status:'read',localPath:out+'/source.md',tags:[],url:'https://example.invalid/paper'})+'\n')
  const row = {id:'C-123',claim:'Planning efficiency declined.',quote,confidence:'high',support:'supports',
    status:'needs_review',corpusIds:['doc'],sourceIdxs:[],planItemId:'Q1',evidenceType:'primary_result',createdAt:1}
  fs.writeFileSync(path.join(dir,'evidence.jsonl'),JSON.stringify(row)+'\n')
  writeQualityGateSnapshot(f.ws,out,[{gate:'claim_support',passed:false,score:0,
    blockers:['C-123: needs_review; Quotation not found in the linked local source text or abstract; re-read and copy a real passage.'],warnings:[]}])
  f.session.researchOutputDir=out
  f.cfg.maxIterations=2
  return { ...f, out, row, rows:()=>fs.readFileSync(path.join(dir,'evidence.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s)) }
}

it('revalidates a legacy Markdown rejection on plain resume and runs gates without model requests', async () => {
  const f = await failedQuoteFixture()
  let requests = 0
  transport(()=>{ requests++; return stream({content:'unexpected'}) })
  await f.engine.run('Продолжай', f.ws)
  expect(requests).toBe(0)
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['record_evidence','run_quality_gates'])
  expect(f.rows()).toEqual([expect.objectContaining({...f.row,status:'supported'})])
  expect(fs.existsSync(path.join(f.ws,f.out,'report.md'))).toBe(false)
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('keeps a corrected passage for the same claim in a tool batch and skips only exact repeats', async () => {
  const f = await failedQuoteFixture()
  let requests = 0
  transport(()=>{
    requests++
    const args = {output_dir:f.out,claim_id:f.row.id,corpus_ids:'doc',claim:f.row.claim,quote:'Incorrect quotation.'}
    return stream({tool_calls:[call('record_evidence',args,'first'),call('record_evidence',args,'same',1),
      call('record_evidence',{...args,quote:f.row.quote},'corrected',2)]},'tool_calls')
  })
  await f.engine.run('Continue with corrected passages',f.ws)
  expect(requests).toBe(1)
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['record_evidence','record_evidence','run_quality_gates'])
  expect(f.rows()).toEqual([expect.objectContaining({id:f.row.id,status:'supported',quote:f.row.quote})])
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('refreshes gates once after a repeated unsuccessful evidence call', async () => {
  const f = await failedQuoteFixture()
  f.cfg.maxIterations = 3
  let requests = 0
  transport(()=>stream({tool_calls:[call('record_evidence',{
    claim_id:f.row.id,output_dir:f.out,corpus_ids:'doc',claim:f.row.claim,quote:'Incorrect quotation.'
  },'attempt-'+(++requests))]},'tool_calls'))
  await f.engine.run('Continue checking the disputed quote',f.ws)
  expect(requests).toBe(2)
  const results = f.events.filter(e=>e.type==='tool_result')
  expect(results.map(e=>e.name)).toEqual(['record_evidence','record_evidence','run_quality_gates'])
  expect(results[1].result).toContain('Identical evidence attempt skipped')
  expect(f.rows()[0].status).toBe('needs_review')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('resumes from structured quote failures with a translated diagnostic', async () => {
  const f = await failedQuoteFixture()
  const {writeQualityGateSnapshot} = await import('../electron/quality-gates')
  writeQualityGateSnapshot(f.ws, f.out, [{
    gate:'claim_support', passed:false, blockers:['Нужна повторная сверка с источником.'], warnings:[],
    claimFailures:[{id:f.row.id, status:'needs_review', codes:['quote_not_found']}],
  }])
  let requests = 0
  transport(()=>{ requests++; return stream({content:'unexpected'}) })
  await f.engine.run('Продолжай!', f.ws)
  expect(requests).toBe(0)
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['record_evidence','run_quality_gates'])
  expect(f.rows()[0].status).toBe('supported')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('keeps every failing ID even when only five diagnostics are displayed', async () => {
  const f = await failedQuoteFixture()
  const {runQualityGates, rejectedQuotationIds} = await import('../electron/quality-gates')
  const rows = Array.from({length:7}, (_,i)=>({...f.row,id:'C-'+i,claim:'Different claim '+i,quote:'Missing passage '+i}))
  fs.writeFileSync(path.join(f.ws,f.out,'evidence.jsonl'), rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  const failure = runQualityGates(f.ws, f.session.id, {outputDir:f.out}).results.find(g=>g.gate==='claim_support')!
  expect(failure.blockers).toHaveLength(5)
  expect(rejectedQuotationIds({...failure,blockers:[]})).toEqual(new Set(rows.map(r=>r.id)))
  expect(rejectedQuotationIds({...failure,claimFailures:[]})).toEqual(new Set())
  expect(rejectedQuotationIds({...failure,claimFailures:[
    {id:'C-0',status:'needs_review',codes:['quote_not_found','title_only']},
    {id:'C-1',status:'contested',codes:['quote_not_found']},
  ]})).toEqual(new Set())
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('does not advance a failed research phase after a rejected evidence write', async () => {
  const f = await failedQuoteFixture()
  const {readResearchRunSpec} = await import('../electron/research-workflow')
  f.cfg.maxIterations = 1
  transport(()=>stream({tool_calls:[call('record_evidence',{
    claim_id:'C-missing',output_dir:f.out,corpus_ids:'doc',claim:f.row.claim,quote:f.row.quote
  })]},'tool_calls'))
  await f.engine.run('Continue checking the disputed quote',f.ws)
  expect(f.events.find(e=>e.type==='tool_result' && e.name==='record_evidence')?.result).toContain('does not exist')
  expect(readResearchRunSpec(f.ws,f.out)?.state).toBe('GATES_FAILED')
  expect(f.rows()).toEqual([f.row])
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('restores a managed source cap across plan approval and resume without depending on disk inference', async () => {
  const f=fixture('resume-cap'), out='.research/source-limit'
  const {ensureResearchRunSpec,readResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'GATES_FAILED'})
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  f.session.researchOutputDir=out
  f.session.messages=[{role:'user',content:['# Start managed research run','Mode: deep','Max sources: 10',
    'Research artifact directory: '+out,'User-review checkpoints: plan'].join('\n')}]
  Object.assign(f.cfg,{diskBackedInference:false,approvalForPlans:true,maxIterations:5})
  const corpus=Array.from({length:11},(_,i)=>JSON.stringify({id:'doc-'+i,title:'Study '+i,url:'https://example.invalid/'+i,tags:[]}))
  fs.writeFileSync(path.join(f.ws,out,'corpus.jsonl'),corpus.join('\n')+'\n')
  writeQualityGateSnapshot(f.ws,out,[{gate:'review_source_coverage',passed:false,blockers:['Нужны обзоры'],warnings:[]}])
  let requests=0
  transport(()=>stream({tool_calls:[call('search_arxiv',{query:'survey '+(++requests),output_dir:out},'search-'+requests)]},'tool_calls'))
  await f.engine.run('Продолжай',f.ws)
  expect(readResearchRunSpec(f.ws,out)?.maxSources).toBe(10)
  expect(requests).toBe(2)
  expect(f.session.task?.reasonCode).toBe('search_loop')
  expect(f.events.filter(e=>e.type==='tool_result' && e.name==='search_arxiv').map(e=>e.result)).toEqual([
    expect.stringContaining('Source limit reached'),expect.stringContaining('Source limit reached')])
  expect(fs.readFileSync(path.join(f.ws,out,'corpus.jsonl'),'utf8')).toBe(corpus.join('\n')+'\n')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('emits a structured research plan for review and keeps the text version for headless clients', async () => {
  const f = fixture('plan-card'), out = '.research/plan-card'
  const { ensureResearchRunSpec } = await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws, out, { state: 'INIT' })
  f.session.researchOutputDir = out
  f.cfg.maxIterations = 2
  f.cfg.appLanguage = 'ru'
  transport(() => stream({ tool_calls: [call('plan_research', { question: 'JEPA', sub_questions: ['A | B', 'Как устроена JEPA?'], output_dir: out })] }, 'tool_calls'))
  const result = await f.engine.run('Составь план исследования JEPA\nUser-review checkpoints: plan', f.ws, { protocol: 'research' })
  expect(result).toContain('Утвердить план')
  expect(f.session.task?.reasonCode).toBe('plan_review')
  expect(f.events.find(e => e.planCheckpoint)?.planCheckpoint?.items).toEqual([
    { id: 'Q1', text: 'A | B', done: false, level: 0 },
    { id: 'Q2', text: 'Как устроена JEPA?', done: false, level: 0 },
  ])
})

it('revisits rejected quotations one at a time with source-bound IDs and checks the batch once', async () => {
  const f = await failedQuoteFixture()
  const dir = path.join(f.ws,f.out)
  const source = 'The experiment used ten independent runs with the same baseline. The score was 32.'
  fs.writeFileSync(path.join(dir,'source.md'), source)
  const rows = ['C-1','C-2'].map((id,i)=>({...f.row,id,claim:'Wrong finding '+i,quote:source+' Made up '+i}))
  fs.writeFileSync(path.join(dir,'evidence.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n')
  const {writeQualityGateSnapshot} = await import('../electron/quality-gates')
  writeQualityGateSnapshot(f.ws,f.out,[{gate:'claim_support',passed:false,blockers:['Сверить цитаты'],warnings:[],
    claimFailures:rows.map(r=>({id:r.id,status:'needs_review',codes:['quote_not_found']}))}])
  f.cfg.maxIterations = 3
  const ids:string[]=[]
  transport((_url,body)=>{
    expect(body.tools.map((t:any)=>t.function.name)).toContain('record_evidence')
    expect(body.tools.map((t:any)=>t.function.name)).not.toContain('run_quality_gates')
    const choice=JSON.parse(body.messages.at(-1).content.split('\n').at(-1))
    expect(choice.passage).toBe(source)
    ids.push(choice.claim_id)
    return stream({tool_calls:[call('record_evidence',{claim_id:choice.claim_id,corpus_ids:'doc',output_dir:f.out,
      claim:ids.length===1?'There were ten independent runs.':'The score was 32.',passage_id:choice.passage_id},choice.claim_id)]},'tool_calls')
  })
  await f.engine.run('Продолжай', f.ws)
  expect(ids).toEqual(['C-1','C-2'])
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['record_evidence','record_evidence','run_quality_gates'])
  expect(f.rows().map(r=>[r.status,r.quote])).toEqual([['supported',source],['supported',source]])
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('rejects stale passage choices without changing evidence', async () => {
  const f = await failedQuoteFixture()
  const {quoteRepairChoices,recordEvidence}=await import('../electron/evidence')
  const {loadCorpus}=await import('../electron/corpus')
  const file=path.join(f.ws,f.out,'source.md')
  fs.writeFileSync(file,'The real measurement declined over ten independent trials.')
  const row={...f.row,quote:'The real measurement declined over ten trials.'}
  fs.writeFileSync(path.join(f.ws,f.out,'evidence.jsonl'),JSON.stringify(row)+'\n')
  const choice=quoteRepairChoices(f.ws,f.rows()[0],loadCorpus(f.ws,f.out))!
  expect(choice.passage_id).toMatch(/^excerpt-/)
  fs.appendFileSync(file,' Updated source.')
  const opts={claimId:row.id,outputDir:f.out,corpusIds:'doc',passageId:choice.passage_id}
  expect(recordEvidence(f.ws,row.claim,undefined,opts)).toContain('invalid or stale')
  expect(f.rows()).toEqual([row])
})

it.each([false,true])('reserves review discovery after plan approval (mixed task update: %s)',async(mixed)=>{
  const f=fixture('approved-review'),out='.research/approved-review'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'PLANNED'})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'# Plan\n- [ ] Q1. Assess findings')
  f.session.researchOutputDir=out
  const kickoff=['# Start managed research run','Topic: Predictive models','Mode: deep','Max sources: 30','Need full text: yes',
    'Minimum selected sources: 12','Minimum full-text reads: 10','Evidence per plan section: 2','Research artifact directory: '+out,
    'User-review checkpoints: plan',"Use research_kind: 'academic'"].join('\n')
  f.session.messages=[{role:'system',content:'policy'},{role:'user',content:kickoff},{role:'assistant',content:'Утвердить план исследования?'}]
  Object.assign(f.cfg,{maxIterations:1,approvalForPlans:false,diskBackedInference:false})
  const cache=vi.spyOn(await import('../electron/search-cache'),'get').mockReturnValue('No papers found.')
  transport(()=>stream({tool_calls:[call('search_arxiv',{query:'predictive models',output_dir:out,max_results:30}),
    ...(mixed ? [call('update_task',{status:'running'},'progress',1)] : [])]},'tool_calls'))
  try { await f.engine.run('делаем',f.ws,{protocol:'research'}) } finally { cache.mockRestore() }
  const args=f.events.filter(e=>e.type==='tool_call' && e.name==='search_arxiv').map(e=>e.args)
  expect(args[0]).toMatchObject({query:'predictive models survey',max_results:5})
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('isolates managed research from old work and keeps active project guidance and the report language',async()=>{
  const f=fixture('managed-prompt'),out='.research/2026-12-16_12-00-00_jepa'
  const {defaultResearchRequest}=await import('../src/utils/research-intake')
  const {buildResearchPrompt}=await import('../src/utils/research-prompt')
  const kickoff=buildResearchPrompt({...defaultResearchRequest('ru'),topic:'JEPA',researchKind:'academic',checkpoints:['plan'],extraDirections:'PRESERVE_SCOPE'},out)
  fs.mkdirSync(path.join(f.ws,'.research','unrelated','OLD_RUN_FILE'),{recursive:true})
  fs.writeFileSync(path.join(f.ws,'AGENTS.md'),'PROJECT_CONSTRAINT')
  Object.assign(f.cfg,{maxIterations:1,appLanguage:'en',phaseToolLoadouts:true})
  let request:any
  transport((_url,body)=>{
    request=body
    return stream({tool_calls:[call('plan_research',{question:'JEPA',sub_questions:['Как измеряли результат?'],output_dir:out})]},'tool_calls')
  })
  await f.engine.run(kickoff,f.ws,{protocol:'research'})
  const system=request.messages[0].content
  expect(system).toContain('PROJECT_CONSTRAINT')
  expect(system).toContain('report) use Russian')
  expect(system).toContain('passage_id')
  expect(system).not.toMatch(/OLD_RUN_FILE|Prior Knowledge|Research workspace|Ideas into working results/)
  expect(JSON.stringify(request.messages)).toContain('PRESERVE_SCOPE')
  expect(request.messages.at(-1).content).toMatch(/NEXT ACTION:.*plan_research/)
  expect(f.session.task?.reasonCode).toBe('plan_review')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('retains the disputed row and the source inspection when the model asks to read before repair',async()=>{
  const f=await failedQuoteFixture()
  const dir=path.join(f.ws,f.out)
  const source='The model was tested across ten independent training runs. MEASURED_SCORE_37'
  fs.writeFileSync(path.join(dir,'source.md'),source)
  fs.writeFileSync(path.join(dir,'evidence.jsonl'),JSON.stringify({...f.row,quote:'The model was tested across ten independent runs with a score of 99.'})+'\n')
  f.cfg.maxIterations=3
  let requests=0
  transport((_url,body)=>{
    const choice=JSON.parse(body.messages.at(-1).content.split('\n').at(-1))
    expect(choice.claim_id).toBe(f.row.id)
    if (++requests===1) return stream({tool_calls:[call('read_file',{path:f.out+'/source.md'})]},'tool_calls')
    expect(choice.inspection.join(' ')).toContain('MEASURED_SCORE_37')
    expect(body.tools.map((t:any)=>t.function.name)).not.toContain('read_file')
    return stream({tool_calls:[call('record_evidence',{claim_id:f.row.id,output_dir:f.out,corpus_ids:'doc',
      claim:'The model was tested across ten independent training runs.',passage_id:choice.passage_id},'repair')]},'tool_calls')
  })
  await f.engine.run('Продолжай',f.ws)
  expect(requests).toBe(2)
  expect(f.rows()[0]).toMatchObject({status:'supported',quote:source})
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([true,false])('routes a managed JEPA search on arXiv cooldown only to an allowed OpenAlex (allowed=%s)',async allowed=>{
  const f=fixture('route-'+allowed),out='.research/route-'+allowed
  const {ensureResearchRunSpec,readResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'PLANNED',allowedSearchTools:allowed?['search_arxiv','search_openalex']:['search_arxiv']})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'# Plan\n- [ ] Q1. JEPA evidence')
  f.session.researchOutputDir=out
  f.session.messages=[{role:'system',content:'policy'},{role:'user',content:'# Start managed research run\nTopic: JEPA\nMode: deep\nMax sources: 30\nResearch artifact directory: '+out}]
  Object.assign(f.cfg,{maxIterations:1,approvalForPlans:false,diskBackedInference:false})
  const tools=await import('../electron/tools')
  const original=tools.executeTool
  const attempted:string[]=[]
  const exec=vi.spyOn(tools,'executeTool').mockImplementation((name,args,ws,saved,effect)=>{
    attempted.push(name)
    if(name==='search_arxiv'){
      effect!.searchPause={retryAt:Date.now()+60000,skipped:true}
      return 'Error: arXiv cooldown'
    }
    if(name==='search_openalex')return 'Found 1 OpenAlex paper(s)\n\n1. JEPA survey\n   DOI: https://doi.org/10.0000/jepa\n   Published: 2025-01-01\n   Abstract: Actual paper text.\n'
    return original(name,args,ws,saved,effect)
  })
  transport(()=>stream({tool_calls:[call('search_arxiv',{query:'JEPA survey',from_date:'2024-01-01',to_date:'2026-12-16',output_dir:out,max_results:3})]},'tool_calls'))
  try { await f.engine.run('Продолжай',f.ws,{protocol:'research'}) } finally { exec.mockRestore() }
  expect(attempted).toEqual(allowed?['search_arxiv','search_openalex']:['search_arxiv'])
  expect(f.events.find(e=>e.type==='tool_result'&&e.name==='search_arxiv')?.searchDisposition).toBe(allowed?'recovered':'skipped')
  expect(readResearchRunSpec(f.ws,out)?.searchCallsTotal??0).toBe(allowed?1:0)
  if(allowed) {
    expect(readResearchRunSpec(f.ws,out)?.searchSignatures?.[0]).toContain('search_openalex|jepa survey|||2024-01-01|2026-12-16')
    expect(f.session.sources?.[0]?.sourceTool).toBe('search_openalex')
    expect(f.session.sources?.[0]?.snippet).toBe('Actual paper text.')
    expect(f.events.find(e=>e.type==='tool_result'&&e.name==='search_arxiv')?.result).toContain('[Runtime observation_id:')
  }
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('retries an unresolved JEPA lookup once at the next discovery boundary after cooldown without inventing a recovery',async()=>{
  const f=fixture('route-retry'),out='.research/route-retry'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'PLANNED',allowedSearchTools:['search_arxiv','search_openalex']})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'# Plan\n- [ ] Q1. JEPA evidence')
  f.session.researchOutputDir=out
  f.session.messages=[{role:'system',content:'policy'},{role:'user',content:'# Start managed research run\nTopic: JEPA\nMode: deep\nMax sources: 30\nResearch artifact directory: '+out}]
  Object.assign(f.cfg,{maxIterations:3,approvalForPlans:false,diskBackedInference:false})
  const tools=await import('../electron/tools'),old=tools.executeTool
  let turn=0
  const attempts:string[]=[]
  const exec=vi.spyOn(tools,'executeTool').mockImplementation((name,args,ws,saved,effect)=>{
    if(name==='search_arxiv'){
      if(args.query==='JEPA survey'){
        attempts.push(name)
        effect!.searchPause={retryAt:Date.now()-1,skipped:false}
        return 'Error: HTTP 429'
      }
      return 'No arXiv papers found.'
    }
    if(name==='search_openalex'){
      attempts.push(name)
      expect(args.open_pdf).toBe(true)
      return 'No OpenAlex papers found.'
    }
    return old(name,args,ws,saved,effect)
  })
  transport(()=>stream({tool_calls:[call('search_arxiv',{query:turn++===0?'JEPA survey':'JEPA other '+turn,output_dir:out},'turn'+turn)]},'tool_calls'))
  try{await f.engine.run('Продолжай',f.ws,{protocol:'research'})}finally{exec.mockRestore()}
  expect(attempts).toEqual(['search_arxiv','search_openalex','search_arxiv'])
  expect(f.events.some(e=>e.searchDisposition==='recovered')).toBe(false)
  expect(f.session.sources).toEqual([])
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('resumes server token counts after a temporary failure during calibration', async () => {
  const f = fixture('tokenize-recovery')
  const texts: string[] = []
  vi.stubGlobal('fetch', async (url: string, opts: any) => {
    const body = JSON.parse(opts.body)
    if (!url.endsWith('/tokenize')) return stream({content:'Ready.'})
    texts.push(body.content)
    if (texts.length === 1) return new Response('', {status:503})
    return Response.json({tokens:Array(Math.ceil(body.content.length / 4)).fill(1)})
  })
  expect(await f.engine.run('Check COUNT_AFTER_BUSY.', f.ws)).toBe('Ready.')
  expect(texts.filter(text => text.includes('COUNT_AFTER_BUSY'))).toHaveLength(1)
})

it('keeps early source text and stable tool schemas across turns at moderate 128K pressure', async () => {
  const f = fixture('moderate-history')
  f.bridge.getCtxSize = () => 131072
  f.session.projectContextAdded = true
  f.session.messages = [{ role:'system', content:'Use the supplied evidence.' }]
  for (let i=0; i<12; i++) f.session.messages.push(
    { role:'user', content:'Inspect source ' + i },
    { role:'assistant', tool_calls:[call('read_file', {path:'source-'+i}, 'source-'+i)] },
    { role:'tool', tool_call_id:'source-'+i, content:'a'.repeat(8000)+' MIDDLE_EVIDENCE_'+i+' '+'b'.repeat(8000) },
    { role:'assistant', content:'Read source '+i })
  fs.writeFileSync(path.join(f.ws, 'next.txt'), 'NEXT_RESULT')
  const requests:any[] = []
  transport((_url, body) => {
    requests.push(body)
    return requests.length === 1 ? stream({tool_calls:[call('read_file',{path:'next.txt'})]}, 'tool_calls')
      : stream({content:'Done.'})
  })
  await f.engine.run('Read next.txt and compare.', f.ws)
  expect(requests).toHaveLength(2)
  expect(requests[0].messages.find((m:any)=>m.tool_call_id==='source-0')?.content).toContain('MIDDLE_EVIDENCE_0 ')
  expect(requests[1].messages.slice(0,49)).toEqual(requests[0].messages.slice(0,49))
  expect(requests[1].tools).toEqual(requests[0].tools)
  expect(requests.every(r=>r.cache_prompt===true)).toBe(true)
})

it.each([
  ['Есть ли противоречия между результатами разных работ при сопоставимых условиях?', 100, 'completed'],
  ['Есть ли противоречия между результатами разных работ при сопоставимых условиях?', 50, 'blocked'],
  ['Подготовить отдельную таблицу для сравнения', 100, 'blocked'],
] as const)('reconciles verified research plan steps with coverage and title guards: %s (%i)', async (title,score,status) => {
  const f=fixture('research-stale-task-step'), out='.research/finished'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'REPORT_READY'})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'- [x] Q5. Есть ли противоречия между результатами разных работ при сопоставимых условиях измерения?')
  fs.writeFileSync(path.join(f.ws,out,'report.md'),'# Verified report')
  writeQualityGateSnapshot(f.ws,out,[{gate:'plan_section_coverage',passed:true,score,blockers:[],warnings:[]}])
  f.session.researchOutputDir=out
  f.cfg.maxIterations=1
  transport(()=>{
    f.session.task!.steps=[{id:'q5',title,status:'doing'}]
    return stream({content:'Research completed.'})
  })
  await f.engine.run('Summarize the finished managed research',f.ws,{protocol:'research'})
  expect(f.session.task?.status).toBe(status)
  expect(f.session.task?.steps[0].status).toBe(status==='completed'?'done':'doing')
})

it('uses one plan for a report-only run and still allows a genuine research blocker', async () => {
  const f = fixture('one-report-plan'), out = '.research/one-plan'
  const {defaultResearchRequest} = await import('../src/utils/research-intake')
  const {buildResearchPrompt} = await import('../src/utils/research-prompt')
  const kickoff = buildResearchPrompt({...defaultResearchRequest('en'), topic:'KV memory', researchKind:'academic',
    outputs:['report'], checkpoints:[]}, out)
  let fields:string[] = []
  transport((_url,body) => {
    fields = Object.keys(body.tools.find((t:any)=>t.function.name==='update_task').function.parameters.properties)
    return stream({tool_calls:[call('update_task',{status:'blocked',reason:'The required source is missing.'})]}, 'tool_calls')
  })
  await f.engine.run(kickoff,f.ws,{protocol:'research'})
  expect(fields).toContain('status')
  expect(fields).not.toContain('steps')
  expect(fields).not.toContain('criteria')
  expect(f.session.task?.reason).toContain('The required source is missing.')
})

it('recovers missing bibliography anchors on resume from EVIDENCE even with an older gate snapshot',async()=>{
  const f=await failedQuoteFixture()
  const dir=path.join(f.ws,f.out)
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,f.out,{state:'EVIDENCE'})
  const passage='Hybrid methods [Hansen et al. (2022)](#bib.bib8); [Hansen et al. (2023)](#bib.bib7). Planning efficiency declined.'
  fs.writeFileSync(path.join(dir,'source.md'),'Title: Experiment\nFormat: markdown\n---\n'+passage)
  fs.writeFileSync(path.join(dir,'evidence.jsonl'),JSON.stringify({...f.row,quote:'Hybrid methods. Planning efficiency declined.'})+'\n')
  let requests=0
  transport(()=>{ requests++; return stream({content:'unexpected'}) })
  await f.engine.run('Продолжай',f.ws)
  expect(requests).toBe(0)
  expect(f.rows()[0]).toMatchObject({id:f.row.id,quote:passage,status:'supported'})
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['record_evidence','run_quality_gates'])
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('defers a disputed quotation after inspection and rechecks coverage without counting it as evidence', async()=>{
  const f=await failedQuoteFixture(), dir=path.join(f.ws,f.out)
  const {loadActiveEvidence}=await import('../electron/evidence')
  const source='The model was tested across ten independent training runs.'
  fs.writeFileSync(path.join(dir,'source.md'),source)
  const row={...f.row,quote:source+' Its score was 99.'}
  fs.writeFileSync(path.join(dir,'evidence.jsonl'),JSON.stringify(row)+'\n')
  f.cfg.maxIterations=3
  let requests=0
  transport((_url,body)=>{
    const choice=JSON.parse(body.messages.at(-1).content.split('\n').at(-1))
    if (++requests===1) return stream({tool_calls:[call('read_file',{path:f.out+'/source.md'})]},'tool_calls')
    expect(body.tools.map((t:any)=>t.function.name)).toEqual(['record_evidence'])
    return stream({tool_calls:[call('record_evidence',{claim_id:row.id,output_dir:f.out,corpus_ids:'doc',
      claim:row.claim,passage_id:choice.passage_id,defer_reason:'The study reports no efficiency measurements.'},'defer')]},'tool_calls')
  })
  await f.engine.run('Продолжай',f.ws)
  expect(f.rows()[0]).toMatchObject({...row,deferredReason:expect.stringContaining('efficiency')})
  expect(loadActiveEvidence(f.ws,f.out)).toEqual([])
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['read_file','record_evidence','run_quality_gates'])
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('bounds repeated unsuccessful inspections and preserves unresolved evidence outside synthesis',async()=>{
  const f=await failedQuoteFixture(), dir=path.join(f.ws,f.out)
  const source='The model was tested across ten independent training runs.'
  fs.writeFileSync(path.join(dir,'source.md'),source)
  const row={...f.row,quote:source+' Its score was 99.'}
  fs.writeFileSync(path.join(dir,'evidence.jsonl'),JSON.stringify(row)+'\n')
  f.cfg.maxIterations=7
  let requests=0
  transport((_url,body)=>{
    const choice=JSON.parse(body.messages.at(-1).content.split('\n').at(-1))
    requests++
    if (!choice.inspection) return stream({tool_calls:[call('read_file',{path:f.out+'/source.md'},'inspect'+requests)]},'tool_calls')
    return stream({tool_calls:[call('record_evidence',{claim_id:row.id,output_dir:f.out,corpus_ids:'doc',
      claim:row.claim,quote:source+' Its score was '+requests+'.'},'wrong'+requests)]},'tool_calls')
  })
  await f.engine.run('Продолжай',f.ws)
  expect(requests).toBe(5)
  expect(f.rows()[0]).toMatchObject({id:row.id,status:'needs_review',deferredReason:expect.stringContaining('Repeated')})
  expect(f.events.filter(e=>e.type==='tool_call').at(-1)?.name).toBe('run_quality_gates')
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('suppresses streamed runtime echoes without suppressing a concurrent native tool or the final answer',async()=>{
  const f=fixture('echo-stream')
  const {TASK_STATE_HEADER}=await import('../electron/task-echo')
  const echo=TASK_STATE_HEADER+'\n'+JSON.stringify({id:'SECRET_ECHO',status:'running',recentObservations:[]})
  fs.writeFileSync(path.join(f.ws,'data.txt'),'READ_OK')
  let turns=0
  transport((_url,body)=>{
    if (++turns===1) {
      const deltas=[{content:'[Task'},{content:echo.slice(5,70)},{content:echo.slice(70)},
        {tool_calls:[call('read_file',{path:'data.txt'},'read')] }]
      return new Response(deltas.map((delta,i)=>'data: '+JSON.stringify({choices:[{delta,finish_reason:i===3?'tool_calls':null}]})+'\n\n').join('')+'data: [DONE]\n\n')
    }
    expect(body.messages.find((m:any)=>m.tool_call_id==='read').content).toContain('READ_OK')
    expect(JSON.stringify(body.messages)).not.toContain('SECRET_ECHO')
    return stream({content:echo+'\nГотово.'})
  })
  const result=await f.engine.run('Прочитай data.txt',f.ws)
  expect(result).toBe('Готово.')
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['read_file'])
  expect(JSON.stringify(f.events.filter(e=>e.type==='response'))).not.toMatch(/\[Task|SECRET_ECHO/)
  expect(JSON.stringify(f.session.messages)).not.toContain('SECRET_ECHO')
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([false,true])('pauses on a proven selection shortfall and resumes only with an explicit larger budget (reviews: %s)', async (reviews) => {
  const f = fixture('selection-budget'), out = '.research/shortfall'
  const { ensureResearchRunSpec, readResearchRunSpec } = await import('../electron/research-workflow')
  const { writeQualityGateSnapshot } = await import('../electron/quality-gates')
  const { extendedSourceLimit, selectionBudgetGap } = await import('../electron/research-resume')
  const { loadCorpus } = await import('../electron/corpus')
  ensureResearchRunSpec(f.ws,out,{state:'GATES_FAILED',thresholds:{minSelected:16},requestedThresholds:{minSelected:16}})
  f.session.researchOutputDir = out
  f.session.messages = [{role:'user',content:['# Start managed research run','Mode: deep','Max sources: 40',
    'Minimum selected sources: 16','Research artifact directory: '+out].join('\n')}]
  Object.assign(f.cfg,{appLanguage:'ru',maxIterations:1})
  const corpus = Array.from({length:40},(_,i)=>JSON.stringify({id:'doc-'+i,title:'Study '+i,url:'https://example.invalid/'+i,
    tags:[],screeningStatus:i<13?'selected':i<15?'needs_review':'rejected'}))
  fs.writeFileSync(path.join(f.ws,out,'corpus.jsonl'),corpus.join('\n')+'\n')
  const rows = loadCorpus(f.ws,out)
  expect(selectionBudgetGap(rows,40,15)).toBeUndefined()
  expect(selectionBudgetGap([...rows,{...rows[0],screeningStatus:'raw'}],40,16)).toBeUndefined()
  for (const msg of ['Продолжай','Continue /sources 201','quoted: Continue /sources 60','Continue /sources 30'])
    expect(extendedSourceLimit(msg,40)).toBe(40)
  writeQualityGateSnapshot(f.ws,out,[
    ...(reviews ? [{gate:'review_source_coverage',passed:false,blockers:['missing reviews'],warnings:[]}] : []),
    {gate:'selected_corpus_minimum',passed:false,blockers:['gap'],warnings:[]}])
  let requests = 0
  transport(()=>{ requests++; return stream({content:'Checking'}) })
  await f.engine.run('Продолжай',f.ws)
  const partial = path.join(f.ws,out,'partial-report.md')
  expect(f.events).toContainEqual(expect.objectContaining({type:'open_file',filePath:partial}))
  expect(fs.readFileSync(partial,'utf8')).toContain('13 из 16')
  if (reviews) expect(fs.readFileSync(partial,'utf8')).toContain('Обзорные публикации')
  expect(f.session.task?.reason).not.toContain('/sources')
  expect(f.session.task?.completion).toBe('partial')
  expect(fs.existsSync(path.join(f.ws,out,'report.md'))).toBe(false)
  expect(requests).toBe(0)
  await f.engine.run('Продолжай /sources 60',f.ws)
  expect(requests).toBeGreaterThan(0)
  expect(readResearchRunSpec(f.ws,out)?.maxSources).toBe(60)
  expect(readResearchRunSpec(f.ws,out)?.thresholds.minSelected).toBe(16)
  expect(extendedSourceLimit('Continue /sources 60',60)).toBe(60)
  const { saveSession, switchSession } = await import('../electron/agent')
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'reload-budget-'))
  dirs.push(fresh)
  const workspaceKey = path.basename(path.dirname(getSessionPathForWorker(fresh, f.session.id)))
  saveSession({ ...f.session, workspaceKey })
  expect(switchSession(fresh, f.session.id)).toBe(true)
  expect(getActiveSession(fresh).researchBudget).toEqual({dir:out,initial:40,limit:60})
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([false,true])('reads an eligible selected review instead of rechecking unchanged coverage (gate call: %s)', async (gateCall) => {
  const f = fixture('pending-review'), out = '.research/pending-review'
  const { ensureResearchRunSpec } = await import('../electron/research-workflow')
  const { writeQualityGateSnapshot } = await import('../electron/quality-gates')
  const failure = {gate:'review_source_coverage',passed:false,score:0,blockers:['Review needed'],warnings:[],repairTools:[]}
  ensureResearchRunSpec(f.ws,out,{state:'GATES_FAILED',lastGateFailures:[failure],requestedThresholds:{minFullTextReads:1}})
  const entries = ['failed','queued'].map(readStatus => ({id:readStatus,title:'Example survey '+readStatus,
    publicationType:'survey',screeningStatus:'selected',readStatus,url:'https://example.invalid/'+readStatus,tags:[]}))
  fs.writeFileSync(path.join(f.ws,out,'corpus.jsonl'), entries.map(e => JSON.stringify(e)).join('\n')+'\n')
  writeQualityGateSnapshot(f.ws,out,[failure])
  f.session.researchOutputDir=out
  f.session.messages=[{role:'user',content:['# Start managed research run','Need full text: yes','Minimum full-text reads: 1','Research artifact directory: '+out].join('\n')}]
  f.cfg.maxIterations=1
  const tools=await import('../electron/tools')
  const exec=vi.spyOn(tools,'executeToolAsync').mockResolvedValue('Fixture review read')
  transport(()=>gateCall ? stream({tool_calls:[call('run_quality_gates',{output_dir:out})]},'tool_calls') : stream({content:'Research is complete.'}))
  try { await f.engine.run('Continue',f.ws) } finally { exec.mockRestore() }
  expect(f.events.filter(e=>e.type==='tool_call')).toMatchObject([{name:'read_corpus_item',args:{id:'queued',output_dir:out}}])
  expect(f.session.task?.status).not.toBe('completed')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('does not force unchanged failed gates on consecutive prose-only turns', async () => {
  const f = fixture('no-repeat-gates'), out = '.research/no-repeat'
  const { ensureResearchRunSpec } = await import('../electron/research-workflow')
  const { writeQualityGateSnapshot } = await import('../electron/quality-gates')
  const failure = {gate:'plan_section_coverage',passed:false,score:0,blockers:['Gap'],warnings:[],repairTools:[]}
  ensureResearchRunSpec(f.ws,out,{state:'GATES_FAILED',lastGateFailures:[failure]})
  fs.writeFileSync(path.join(f.ws,out,'corpus.jsonl'), JSON.stringify({id:'doc',title:'Example',tags:[]})+'\n')
  writeQualityGateSnapshot(f.ws,out,[failure])
  f.session.researchOutputDir=out
  f.cfg.maxIterations=4
  let turns = 0
  transport(()=>{turns++;return stream({content:'The report is done.'})})
  await f.engine.run('Continue',f.ws)
  expect(turns).toBeGreaterThan(1)
  expect(f.events.some(e=>e.type==='tool_call' && e.name==='run_quality_gates')).toBe(false)
  expect(f.session.task?.status).not.toBe('completed')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('offers a source-bound repair immediately after a rejected extraction before the first gate snapshot',async()=>{
  const f=await failedQuoteFixture()
  const dir=path.join(f.ws,f.out)
  fs.unlinkSync(path.join(dir,'quality-gates.json'))
  fs.writeFileSync(path.join(dir,'evidence.jsonl'),'')
  const source='The experiment used ten independent runs with the same baseline. The score was 32.'
  fs.writeFileSync(path.join(dir,'source.md'),source)
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,f.out,{state:'EVIDENCE'})
  let calls=0
  transport((_url,body)=>{
    if(!calls++)return stream({tool_calls:[call('record_evidence',{output_dir:f.out,corpus_ids:'doc',claim:'There were ten runs.',
      quote:source+' Invented sentence.',plan_item_id:'Q1',confidence:'high',support:'supports'},'first')]},'tool_calls')
    const choice=JSON.parse(body.messages.at(-1).content.split('\n').at(-1))
    expect(choice.passage).toBe(source)
    return stream({tool_calls:[call('record_evidence',{claim_id:choice.claim_id,corpus_ids:'doc',output_dir:f.out,
      claim:'There were ten independent runs.',passage_id:choice.passage_id},'fix')]},'tool_calls')
  })
  await f.engine.run('Продолжай', f.ws)
  expect(f.rows()).toEqual([expect.objectContaining({status:'supported',quote:source})])
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each(['length','repeating'])('bounds academic discovery and discards a truncated search before requesting one query (%s)', async mode=>{
  const f=fixture('academic-short-turn'),out='.research/short-turn'
  const {defaultResearchRequest}=await import('../src/utils/research-intake')
  const {buildResearchPrompt}=await import('../src/utils/research-prompt')
  const kickoff=buildResearchPrompt({...defaultResearchRequest('ru'),topic:'Test',researchKind:'academic',checkpoints:[],automaticSourceBudget:true},out)
  Object.assign(f.cfg,{maxIterations:3,ctxSize:65536,appLanguage:'ru'})
  const bodies:any[]=[]
  transport((_url,body)=>{
    bodies.push(body)
    if(bodies.length===1)return stream({tool_calls:[call('plan_research',{question:'Test',sub_questions:['Test question'],output_dir:out})]},'tool_calls')
    if(bodies.length===2)return stream({tool_calls:[call('search_arxiv',mode==='length'?{query:'discard-me'}:{query:'discard-me',sort_by:'relevance'.repeat(200)})]},mode==='length'?'length':'tool_calls')
    return stream({content:'Проверяю.'})
  })
  await f.engine.run(kickoff,f.ws,{protocol:'research'})
  expect(bodies[0].max_tokens).toBeGreaterThan(2048)
  expect(bodies[1].max_tokens).toBe(2048)
  expect(bodies[2].messages.at(-1).content).toContain('ONE short new query')
  expect(f.events.some(e=>e.type==='tool_call'&&e.name==='search_arxiv')).toBe(false)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([1,11])('uses the final deep iteration to verify evidence and deliver a partial report with %i reads',async reads=>{
 const f=fixture('last-deep-step'),out='.research/2026-12-18_15-30-00_test'
 const {ensureResearchRunSpec}=await import('../electron/research-workflow')
 const {buildResearchPrompt}=await import('../src/utils/research-prompt')
 const {defaultResearchRequest}=await import('../src/utils/research-intake')
 const kickoff=buildResearchPrompt({...defaultResearchRequest('ru'),topic:'Example research',researchKind:'academic',minSelectedSources:12,minFullTextReads:8,checkpoints:[]},out)
 const folder=path.join(f.ws,out)
 fs.mkdirSync(folder,{recursive:true})
 fs.writeFileSync(path.join(folder,'plan.md'),'# Example\n- [ ] Q1. Test?\n')
 fs.writeFileSync(path.join(folder,'corpus.jsonl'),Array.from({length:reads},(_,i)=>JSON.stringify({id:'s'+(i+1),url:'https://example.org/study'+i,title:'Study '+i,tags:[],screeningStatus:'selected',readStatus:'read',localPath:out+'/paper'+i+'.md'})).join('\n')+'\n')
 fs.writeFileSync(path.join(folder,'evidence.jsonl'),JSON.stringify({id:'e1',claim:'Example',planItemId:'Q1',sourceIdxs:[],corpusIds:['s1'],status:'supported',quote:'Not present in the paper.'})+'\n')
 ensureResearchRunSpec(f.ws,out,{state:'EVIDENCE',thresholds:{minSelected:12,minFullTextReads:8,researchKind:'academic'}})
 f.session.researchOutputDir=out
 Object.assign(f.cfg,{maxIterations:1,approvalForPlans:false,phaseToolLoadouts:true})
 transport(()=>stream({content:'Not enough evidence.'}))
 await f.engine.run(kickoff,f.ws,{protocol:'research'})
 expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toContain('run_quality_gates')
 expect(f.events).toContainEqual(expect.objectContaining({type:'open_file',filePath:path.join(folder,'partial-report.md')}))
 expect(f.session.task?.completion).toBe('partial')
 expect(fs.readFileSync(path.join(folder,'partial-report.md'),'utf8')).not.toContain('Not present in the paper.')
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('keeps ideas and all user instructions on the compact path after approving a deep plan',async()=>{
  const f=fixture('approved-ideas'),out='.research/approved-ideas'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,out,{state:'PLANNED'})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'# Plan\n- [ ] Q1. Measures')
  const kickoff=['# Start managed research run','Topic: Hypernetworks','Mode: deep','Max sources: 120',
    'Need full text: yes','Minimum selected sources: 15','Minimum full-text reads: 10','Evidence per plan section: 3',
    'Research artifact directory: '+out,'Requested outputs: brief, report, evidence-matrix, ideas',
    'User-review checkpoints: plan','Extra directions: KEEP_THIS_SCOPE',"Use research_kind: 'academic'"].join('\n')
  f.session.researchOutputDir=out
  f.session.messages=[{role:'system',content:'policy'},{role:'user',content:kickoff},
    {role:'assistant',tool_calls:[call('read_file',{path:out+'/plan.md'},'earlier')]},
    {role:'tool',tool_call_id:'earlier',content:'ARCHIVED_LONG_DISCUSSION '+ 'research '.repeat(1000)},
    {role:'assistant',tool_calls:[call('read_file',{path:out+'/plan.md'},'later')]},
    {role:'tool',tool_call_id:'later',content:'Current plan'},
    {role:'assistant',content:'Утвердить план исследования?'}]
  Object.assign(f.cfg,{maxIterations:1,approvalForPlans:false,phaseToolLoadouts:true,diskBackedInference:false})
  let request=''
  transport((_url,body)=>{
    request=JSON.stringify(body.messages)
    return stream({tool_calls:[call('read_file',{path:out+'/plan.md'})]},'tool_calls')
  })
  await f.engine.run('Утверждаю план',f.ws,{protocol:'research'})
  expect(request).toContain('KEEP_THIS_SCOPE')
  expect(request).toContain('evidence-matrix, ideas')
  expect(request).toContain('Research state: PLANNED')
  expect(request).not.toContain('ARCHIVED_LONG_DISCUSSION')
  expect(JSON.stringify(f.session.messages)).toContain('ARCHIVED_LONG_DISCUSSION')
  expect(f.session.task?.status).not.toBe('completed')
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('a batch of duplicate searches is one decision and leaves the next turn available',async()=>{
  const f=fixture('duplicate-batch'),out='.research/duplicate-batch'
  const {ensureResearchRunSpec,researchSearchSignature,readResearchRunSpec}=await import('../electron/research-workflow')
  const queries=Array.from({length:8},(_,i)=>({query:'existing study '+i}))
  ensureResearchRunSpec(f.ws,out,{state:'PLANNED',searchSignatures:queries.map(args=>researchSearchSignature('search_arxiv',args)),searchCallsTotal:8,searchCallsAtLastBuild:8})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'- [ ] Q1. Study')
  f.session.researchOutputDir=out;f.cfg.maxIterations=2
  let turns=0
  transport(()=>stream({tool_calls:++turns===1 ? queries.map((q,i)=>call('search_arxiv',q,'search'+i,i)) :
    [call('read_file',{path:out+'/plan.md'})]},'tool_calls'))
  await f.engine.run('Continue the managed research',f.ws)
  expect(turns).toBe(2)
  expect(f.events.filter(e=>e.type==='tool_result' && e.searchDisposition==='skipped')).toHaveLength(8)
  expect(readResearchRunSpec(f.ws,out)?.duplicateSearchHits).toBe(1)
  expect(f.session.task?.reasonCode).not.toBe('search_loop')
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('rechecks stale gates through the tool dispatcher before delivering a stalled report',async()=>{
  const f=fixture('stale-on-stall'),out='.research/stale-on-stall'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot,isQualityGateSnapshotFresh}=await import('../electron/quality-gates')
  ensureResearchRunSpec(f.ws,out,{state:'READING',thresholds:{minSelected:15,minFullTextReads:10,evidencePerSection:3,requireQualityPass:true}})
  const file=(name:string)=>path.join(f.ws,out,name)
  fs.writeFileSync(file('plan.md'),'- [ ] Q1. Which approaches?')
  const text='The paper describes hypernetworks for efficiently adapting language models.'
  fs.writeFileSync(file('paper.md'),text)
  fs.writeFileSync(file('corpus.jsonl'),JSON.stringify({id:'doc',title:'Hypernetworks',url:'https://example.org/study',tags:[],
    screeningStatus:'selected',readStatus:'read',status:'read',localPath:out+'/paper.md'}))
  writeQualityGateSnapshot(f.ws,out,[{gate:'selected_corpus_minimum',passed:false,score:10,blockers:['stale check'],warnings:[]}])
  fs.appendFileSync(file('corpus.jsonl'),'\n')
  expect(isQualityGateSnapshotFresh(f.ws,out)).toBe(false)
  f.session.researchOutputDir=out
  Object.assign(f.cfg,{maxIterations:18,phaseToolLoadouts:true})
  fs.writeFileSync(path.join(f.ws,'source.txt'),'First line\nSecond line')
  let turns=0
  transport(()=>stream({tool_calls:[call('read_file',{path:'source.txt',offset:++turns%2?1:2})]},'tool_calls'))
  await f.engine.run('Continue the managed research',f.ws)
  expect(f.events.filter(e=>e.type==='tool_call' && e.name==='run_quality_gates')).toHaveLength(1)
  expect(isQualityGateSnapshotFresh(f.ws,out)).toBe(true)
  expect(f.events).toContainEqual(expect.objectContaining({type:'open_file',filePath:file('partial-report.md')}))
  expect(fs.readFileSync(file('partial-report.md'),'utf8')).toContain(text)
  expect(fs.existsSync(file('report.md'))).toBe(false)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('answers a plain resume of a verified report without inventing verification tasks',async()=>{
  const f=fixture('report-resume'),out='.research/verified'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  const kickoff=['# Start managed research run','Topic: Performance','Mode: deep','Max sources: 10',
    'Need full text: yes','Minimum selected sources: 1','Minimum full-text reads: 1','Evidence per plan section: 1',
    'Research artifact directory: '+out,'Requested outputs: brief, report, evidence-matrix',
    'User-review checkpoints: plan','Extra directions: Compare the studies.'].join('\n')
  ensureResearchRunSpec(f.ws,out,{state:'REPORT_READY',requestedThresholds:{minSelected:1,minFullTextReads:1,evidencePerSection:1}})
  fs.writeFileSync(path.join(f.ws,out,'plan.md'),'- [x] Q1. Performance')
  fs.writeFileSync(path.join(f.ws,out,'report.md'),'# Verified report')
  writeQualityGateSnapshot(f.ws,out,[{gate:'claim_support',passed:true,blockers:[],warnings:[]}])
  f.session.researchOutputDir=out
  f.session.messages=[{role:'user',content:kickoff}]
  const requests:any[]=[]
  transport((_url,body)=>{requests.push(body);return stream({content:'Research completed.'})})
  const reply=await f.engine.run('Continue',f.ws,{protocol:'research'})
  expect(f.session.task?.status,reply.slice(0,320)).toBe('completed')
  expect(requests).toHaveLength(1)
  expect(requests[0].tools??[]).toEqual([])
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([true,false])('requires source-linked ideas after a verified report (valid sources %s)',async valid=>{
  const f=fixture('report-ideas-'+valid),out='.research/ideas'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  const kickoff=['# Start managed research run','Topic: Performance','Mode: deep','Max sources: 10',
    'Need full text: yes','Minimum selected sources: 1','Minimum full-text reads: 1','Evidence per plan section: 1',
    'Research artifact directory: '+out,'Requested outputs: report, ideas',
    'User-review checkpoints: plan',"Use research_kind: 'academic'"].join('\n')
  ensureResearchRunSpec(f.ws,out,{state:'REPORT_READY',requestedThresholds:{minSelected:1,minFullTextReads:1,evidencePerSection:1}})
  const write=(file:string,text:string)=>fs.writeFileSync(path.join(f.ws,out,file),text)
  write('plan.md','- [x] Q1. Performance')
  write('report.md','# Verified report')
  write('corpus.jsonl',JSON.stringify({id:'p1',title:'Result',url:'https://example.org/a',readStatus:'read',screeningStatus:'selected'}))
  write('evidence.jsonl',JSON.stringify({id:'C-1',claim:'Throughput depends on batch size.',status:'supported',planItemId:'Q1',sourceIdxs:[],corpusIds:['p1']}))
  writeQualityGateSnapshot(f.ws,out,[{gate:'claim_support',passed:true,blockers:[],warnings:[]}])
  f.session.researchOutputDir=out
  f.session.messages=[{role:'user',content:kickoff}]
  let turn=0
  transport((_url,body)=>{
    if (++turn===1) {
      expect(JSON.stringify(body.messages)).toContain('Requested ideas still missing')
      return stream({tool_calls:[call('save_idea',{title:'Vary batch',hypothesis:'A higher batch increases throughput.',
        rationale:'Throughput depends on batch size.',sources:valid?'p1':'invented',next_steps:'Compare throughput against batch 1',output_dir:out})]},'tool_calls')
    }
    return stream({content:'Research completed.'})
  })
  const reply=await f.engine.run('Continue',f.ws,{protocol:'research'})
  expect(f.session.task?.status,reply.slice(0,320)).toBe(valid?'completed':'blocked')
  expect(f.session.task?.completion).toBe(valid?'research_gates_passed':'partial')
  expect(turn).toBeLessThanOrEqual(4)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each(['blocked','awaiting_input'] as const)('handles %s on a stale research snapshot without losing the last step',async status=>{
  const f=fixture('pause-'+status),out='.research/paused'
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot,isQualityGateSnapshotFresh}=await import('../electron/quality-gates')
  const {taskReasonLabel}=await import('../src/utils/task-presentation')
  ensureResearchRunSpec(f.ws,out,{state:'EVIDENCE',thresholds:{minSelected:1,minFullTextReads:1,evidencePerSection:2}})
  const file=(name:string)=>path.join(f.ws,out,name)
  fs.writeFileSync(file('plan.md'),'- [ ] Q1. First question\n- [ ] Q2. Second question')
  const text='The paper describes hypernetworks for efficiently adapting language models.'
  fs.writeFileSync(file('article.md'),text)
  fs.writeFileSync(file('corpus.jsonl'),JSON.stringify({id:'doc',title:'Hypernetworks',url:'https://example.org/study',tags:[],
    screeningStatus:'selected',readStatus:'read',status:'read',localPath:out+'/article.md',subQuestions:['Q1']}))
  writeQualityGateSnapshot(f.ws,out,[{gate:'plan_section_coverage',passed:false,score:0,blockers:['old'],warnings:[]}])
  fs.writeFileSync(file('evidence.jsonl'),JSON.stringify({id:'C-1',claim:text,planItemId:'Q1',sourceIdxs:[],
    status:'supported',support:'supports',confidence:'high',quote:text,corpusIds:['doc']}))
  const {reviewEvidence}=await import('../electron/evidence-review')
  await reviewEvidence(f.ws,out,async()=>JSON.stringify({1:'direct'}))
  f.session.researchOutputDir=out
  Object.assign(f.cfg,{maxIterations:1,phaseToolLoadouts:true})
  transport((_url,body)=>{
    expect(body.tools.map((t:any)=>t.function.name)).not.toContain('read_full_text_batch')
    return stream({tool_calls:[call('update_task',{status,reason:'No direct support for the second question.'})]},'tool_calls')
  })
  await f.engine.run('Continue the managed research',f.ws,{protocol:'research'})
  expect(f.session.task?.status).toBe(status)
  expect(isQualityGateSnapshotFresh(f.ws,out)).toBe(status==='blocked')
  expect(fs.existsSync(file('partial-report.md'))).toBe(status==='blocked')
  if(status==='blocked'){
    expect(taskReasonLabel(f.session.task!,'ru')).toContain('Q2 — 0/2')
    expect(f.session.task?.reason).toContain('Second question')
    expect(fs.readFileSync(file('partial-report.md'),'utf8')).toContain('Second question')
    expect(fs.readFileSync(file('partial-report.md'),'utf8')).toContain('Q1 — 1/2')
  }
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('applies plan approval without losing the compact workflow and corrects an oversized plan before saving', async()=>{
  const f=fixture('compact-approval'),out='.research/2026-12-20_17-12-00_cache'
  const {defaultResearchRequest}=await import('../src/utils/research-intake')
  const {buildResearchPrompt}=await import('../src/utils/research-prompt')
  const request=buildResearchPrompt({...defaultResearchRequest('ru'),topic:'KV cache',researchKind:'academic',
    checkpoints:[],extraDirections:'Сравни методы и назови ограничения. Два подвопроса.'},out)
  Object.assign(f.cfg,{maxIterations:3,approvalForPlans:true,phaseToolLoadouts:true})
  const requests:any[]=[]
  transport((_url,body)=>{
    requests.push(body)
    const questions=['Память?','Качество?','Методы?','Ограничения?']
    return stream({tool_calls:[call('plan_research',{question:'KV cache',sub_questions:requests.length===1 ? questions : questions.slice(0,2),output_dir:out})]},'tool_calls')
  })
  await f.engine.run(request,f.ws)
  expect(requests).toHaveLength(2)
  expect(requests[0].messages.at(-1).content).toContain('NEXT ACTION: Call plan_research')
  expect(JSON.stringify(requests[1].messages)).toContain('exactly 2 sub_questions')
  expect(f.session.task?.reasonCode).toBe('plan_review')
  expect(f.events.find(e=>e.planCheckpoint)?.planCheckpoint?.items).toHaveLength(2)
  expect(fs.readFileSync(path.join(f.ws,out,'plan.md'),'utf8')).not.toContain('Q3')
  // The desktop worker receives no protocol override on the next message.
  const checkpoint = f.session.task!
  expect(checkpoint).toMatchObject({status:'awaiting_input',completion:'partial'})
  f.cfg.maxIterations=1
  let approved=false
  transport((_url,body)=>{
    approved=JSON.stringify(body.messages).includes('[Research workflow checkpoint approved]') ||
      body.messages.some((m:any)=>m.content?.includes('NEXT ACTION') && m.content?.includes('search_arxiv'))
    return stream({tool_calls:[call('list_selected_corpus',{output_dir:out})]},'tool_calls')
  })
  await f.engine.run('Утверждаю план',f.ws)
  expect(f.session.task).toMatchObject({id:checkpoint.id,protocol:'research'})
  expect(approved).toBe(true)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each(['unmatched','title only'])('isolates a rejected quotation (%s) and never turns its rejection ID into evidence', async kind=>{
  const f=await failedQuoteFixture(), dir=path.join(f.ws,f.out)
  const {loadActiveEvidence,quoteRepairChoices,recordEvidence}=await import('../electron/evidence')
  const {loadCorpus}=await import('../electron/corpus')
  fs.writeFileSync(path.join(dir,'source.md'),'Title: Experiment\n\nThis paper describes a weather forecasting benchmark.')
  if (kind==='title only') {
    f.row.quote='Experiment'
    fs.writeFileSync(path.join(dir,'evidence.jsonl'),JSON.stringify(f.row)+'\n')
    const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
    writeQualityGateSnapshot(f.ws,f.out,[{gate:'claim_support',passed:false,score:0,blockers:['Only a title'],warnings:[],
      claimFailures:[{id:f.row.id,status:'needs_review',codes:['title_only']}]}])
  }
  const choice=quoteRepairChoices(f.ws,f.rows()[0],loadCorpus(f.ws,f.out))!
  expect(choice.passage).toBe('')
  const args={claimId:f.row.id,outputDir:f.out,corpusIds:'doc',passageId:choice.passage_id}
  expect(recordEvidence(f.ws,f.row.claim,undefined,args)).toContain('Error:')
  expect(f.rows()).toEqual([f.row])
  f.cfg.maxIterations=3
  let requests=0
  transport((_url,body)=>{
    if (++requests===1) return stream({tool_calls:[call('read_file',{path:f.out+'/source.md'})]},'tool_calls')
    expect(body.tools.map((t:any)=>t.function.name)).toEqual(['record_evidence'])
    return stream({tool_calls:[call('record_evidence',{claim_id:f.row.id,output_dir:f.out,corpus_ids:'doc',
      claim:f.row.claim,passage_id:choice.passage_id,defer_reason:'Wrong subject.'},'exclude')]},'tool_calls')
  })
  await f.engine.run('Продолжай',f.ws)
  expect(f.rows()[0]).toMatchObject({...f.row,deferredReason:'Wrong subject.'})
  expect(loadActiveEvidence(f.ws,f.out)).toEqual([])
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['read_file','record_evidence','run_quality_gates'])
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([true,false])('discusses a preliminary report without reopening its supervisor (saved flag %s)', async saved => {
  const f=fixture('partial-discussion'), dir='.research/shine'
  const { beginTask }=await import('../electron/task-state')
  const { ensureResearchRunSpec }=await import('../electron/research-workflow')
  ensureResearchRunSpec(f.ws,dir,{state:'EVIDENCE'})
  const folder=path.join(f.ws,dir)
  fs.writeFileSync(path.join(folder,'partial-report.md'),'Preliminary report')
  fs.writeFileSync(path.join(folder,'paper.md'),'SHINE_TEXT')
  const spec=fs.readFileSync(path.join(folder,'run.json'),'utf8')
  f.session.researchOutputDir=dir
  f.session.task={...beginTask(undefined,'Original research','research'),status:saved?'blocked':'running',
    ...(saved?{partialReportSaved:true,completion:'partial' as const}:{})}
  const kickoff='# Start managed research run\nResearch artifact directory: '+dir
  f.session.messages=[{role:'system',content:'[Managed research]\nOld supervisor'},
    {role:'user',content:kickoff},{role:'assistant',content:'STALE_REPAIR_NOTE'},
    {role:'assistant',content:'Preliminary report saved `'+dir+'/partial-report.md`'}]
  let turns=0
  transport((_url,body)=>{
    expect(JSON.stringify(body.messages)).not.toContain('# Start managed research run')
    expect(JSON.stringify(body.messages)).not.toContain('[Research supervisor]')
    expect(JSON.stringify(body.messages)).toContain('Saved research directory: '+dir)
    expect(JSON.stringify(body.messages)).not.toContain('STALE_REPAIR_NOTE')
    expect(JSON.stringify(body.messages)).toContain('Preliminary report saved')
    expect(body.tools?.map((t:any)=>t.function.name)??[]).not.toContain('record_evidence')
    if(turns++===0)return stream({tool_calls:[call('read_file',{path:dir+'/paper.md'})]},'tool_calls')
    return stream({content:'Discussion of SHINE.'})
  })
  expect(await f.engine.run('Explain SHINE and its research prospects',f.ws)).toBe('Discussion of SHINE.')
  for(const text of ['Continue','What are its limitations?']) await f.engine.run(text,f.ws)
  expect(turns).toBe(4)
  expect(f.session.task).toMatchObject({protocol:'general',status:'completed'})
  expect(f.session.messages.some(m=>m.content===kickoff)).toBe(true)
  expect(fs.readFileSync(path.join(folder,'run.json'),'utf8')).toBe(spec)
  expect(f.session.researchOutputDir).toBe(dir)
  transport(()=>stream({content:'Checking the remaining work.'}))
  f.cfg.maxIterations=1
  await f.engine.run('Продолжи исследование',f.ws)
  expect(f.session.task?.protocol).toBe('research')
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('acknowledges a constraint once across streamed tool updates and keeps the final answer intact', async () => {
  const f = fixture('progress-ack')
  f.cfg.appLanguage = 'ru'
  f.cfg.maxIterations = 9
  const ack = 'Понял — без sudo, без поломки системы.'
  const first = 'Понял — без sudo и без поломки системы.'
  const short = 'Понял — без sudo, без поломки.'
  const updates = ['Проверю окружение.', 'Нет torch.', 'Нет pip.', 'Проверю установку.', 'Установка завершена.']
  const requests: any[] = []
  transport((_url, body) => {
    const i = requests.push(body) - 1
    if (i >= updates.length) return stream({content: ack + ' Готово.'})
    const content = (i === 0 ? first : i % 2 ? short : ack) + ' ' + updates[i]
    const frames = [...content].map(c => ({delta:{content:c}}))
    return new Response([...frames, {delta:{tool_calls:[call('list_directory',{path:'.'},'step-'+i)]},finish_reason:'tool_calls'}]
      .map(frame => 'data: '+JSON.stringify({choices:[frame]})+'\n\n').join('')+'data: [DONE]\n\n')
  })
  await f.engine.run('Проверь окружение без sudo.',f.ws,{protocol:'general'})
  const saved = f.session.messages.filter(m=>m.role==='assistant' && m.tool_calls?.length).map(m=>m.content)
  expect(saved).toEqual([first+' '+updates[0], ...updates.slice(1)])
  expect(requests[1].messages.at(-1).content).toContain('Apply prior instructions silently')
  const shown = f.events.filter(e=>e.type==='response').map(e=>e.content)
  expect(shown).not.toContain(short)
  // A throttled stream may skip the exact five-character prefix. Inspect
  // every frame after the first complete acknowledgement, up to the final answer.
  const acknowledged=shown.indexOf(first+' '+updates[0])
  expect(acknowledged).toBeGreaterThanOrEqual(0)
  expect(shown.slice(acknowledged+1).filter(t=>t!==ack+' Готово.').join(' ')).not.toContain('Понял')
  expect(shown.at(-1)).toBe(ack+' Готово.')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('keeps the newest question authoritative after repeated compactions without replaying old tool work', async () => {
  const f = fixture('dialog-after-compaction')
  f.bridge.getCtxSize = () => 16384
  f.session.dialogInputs = ['Project Vega, threshold 73.', 'Change threshold to 41.']
  f.session.messages = [{role:'system', content:'Answer the latest question.'}]
  const requests: any[] = []
  transport((_url,body) => {
    if (!body.stream) return Response.json({choices:[{finish_reason:'stop',message:{content:'Previously reviewed completed batches of sample data. No pending actions.'}}]})
    requests.push(body)
    return stream({content:'Vega 41'})
  })
  for (let round=0; round<2; round++) {
    for(let i=0;i<12;i++) f.session.messages.push(
      {role:'user', content:'Batch '+i+' '+ 'data '.repeat(610)},
      {role:'assistant',content:'Done.'})
    const question = 'Which project and threshold? Round '+round
    await f.engine.run(question, f.ws, {protocol:'general'})
    const messages = requests.at(-1).messages
    const prompt = JSON.stringify(messages)
    expect(prompt).toContain('Project Vega')
    expect(prompt).toContain('Change threshold to 41')
    expect(prompt).not.toContain('Please continue the task.')
    expect(messages.some((m:any)=>m.role==='user' && m.content===question)).toBe(true)
    expect(f.session.messages.length).toBeLessThan(24)
  }
  expect(requests).toHaveLength(2)
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('rejects simulated legacy receipts and returns a literal identifier only after a real read', async () => {
  const f = fixture('legacy-receipt')
  f.cfg.appLanguage = 'ru'
  fs.writeFileSync(path.join(f.ws,'batch.txt'),'L6c6b560b89')
  let turns = 0
  transport((_url,body) => {
    turns++
    if (turns===1) return stream({content:'[Executed: read_file(path=batch.txt)]\n→ [batch.txt] SHA256: invented'})
    if (turns===2) return stream({tool_calls:[call('read_file',{path:'batch.txt'})]},'tool_calls')
    expect(JSON.stringify(body.messages)).toContain('L6c6b560b89')
    return stream({content:'L6c6b560b89'})
  })
  const answer = await f.engine.run('Прочитай batch.txt и верни только код.',f.ws,{protocol:'general'})
  expect(answer).toBe('L6c6b560b89')
  expect(turns).toBe(3)
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['read_file'])
  expect(JSON.stringify(f.events.filter(e=>e.type==='response'))).not.toContain('invented')
  expect(JSON.stringify(f.session.messages)).not.toContain('invented')
}, REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each(['execute_command','start_job','package_setup'])('rejects privilege requests before approval and dispatch for %s', async name=>{
  const f=fixture('policy-'+name)
  Object.assign(f.cfg,{approvalForCommands:false,approvalForFileOps:false,customTools:[{
    id:'installer-fixture',name:'package_setup',description:'Install test package',enabled:true,
    command:'{{manager}} install example',parameters:[{name:'manager',description:'manager',required:true}],
  }]})
  // Deny even if the policy regresses. The test must never launch a real package manager.
  f.bridge.requestApproval=async tool=>{f.approvals.push(tool);return false}
  let requested=false
  transport((_url,body)=>{
    if(requested)return stream({content:'Stopped.'})
    if(!body.tools?.some((t:any)=>t.function.name===name))
      return stream({tool_calls:[call('discover_tools',{tool_names:[name]})]},'tool_calls')
    requested=true
    const args=name==='package_setup'?{manager:'sudo apt'}:{command:'sudo apt install -y python3.12-venv 2>&1 | tail -5',description:'Install package'}
    return stream({tool_calls:[call(name,args)]},'tool_calls')
  })
  await f.engine.run('Check the requested setup operation.',f.ws,{protocol:'general'})
  expect(requested).toBe(true)
  expect(f.approvals).toEqual([])
  expect(f.events.find(e=>e.type==='tool_result'&&e.name===name)?.result).toContain('blocked by safety policy')
  expect(f.events.some(e=>e.type==='job_update'||e.type==='command_progress')).toBe(false)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('requires explicit approval for expanded custom shell commands even in automatic mode',async()=>{
  const f=fixture('custom-host-policy')
  Object.assign(f.cfg,{approvalForCommands:false,approvalForFileOps:false,customTools:[{
    id:'render-fixture',name:'render_fixture',description:'Render',enabled:true,command:'echo {{value}}',
    parameters:[{name:'value',description:'Message',required:true}],
  }]})
  const approvals:any[]=[]
  f.bridge.requestApproval=async (_tool,args)=>{approvals.push(args);return false}
  transport((_url,body)=>approvals.length?stream({content:'Stopped.'}):body.tools.some((t:any)=>t.function.name==='render_fixture')
    ?stream({tool_calls:[call('render_fixture',{value:'expanded'})]},'tool_calls')
    :stream({tool_calls:[call('discover_tools',{tool_names:['render_fixture']})]},'tool_calls'))
  await f.engine.run('Run custom action.',f.ws)
  expect(approvals).toMatchObject([{hostExecution:true,command:'echo expanded'}])
  expect(f.events.some(e=>e.type==='command_progress')).toBe(false)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('allows simple inspections in standard mode and honors project restrictions',async()=>{
  const {isolationAvailable}=await import('../electron/command-isolation')
  for(const policy of ['default','approvalTools','deniedTools']) {
    const f=fixture('inspection-'+policy)
    f.cfg.approvalForCommands=false
    const command = 'echo INSPECTION_OK'
    if(policy!=='default'){
      fs.mkdirSync(path.join(f.ws,'.agent'),{recursive:true})
      fs.writeFileSync(path.join(f.ws,'.agent/project.json'),JSON.stringify({version:1,[policy]:['execute_command']}))
    }
    const asked:unknown[]=[]
    f.bridge.requestApproval=async (_tool,args)=>{asked.push(args);return false}
    let turn=0
    transport(()=>turn++===0 ? stream({tool_calls:[call('execute_command',{command,description:'Print the fixture'})]},'tool_calls') : stream({content:'Done.'}))
    await f.engine.run('Inspect the fixture.',f.ws,{protocol:'general'})
    const automatic=policy==='default'
    expect(asked).toHaveLength(automatic||policy==='deniedTools'?0:1)
    if(asked.length) expect(asked[0]).toMatchObject({command,hostExecution:!isolationAvailable()})
    expect(f.events.some(e=>e.type==='tool_result' && e.result?.includes('INSPECTION_OK'))).toBe(automatic)
  }
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each([false,true])('runs a real project script only with the selected permissions (strict=%s)',async strict=>{
  const f=fixture('script-security-'+strict)
  Object.assign(f.cfg,{approvalForCommands:strict,approvalForFileOps:strict})
  fs.writeFileSync(path.join(f.ws,'work.cjs'),"require('fs').writeFileSync('result.txt','ok')")
  f.bridge.requestApproval=async name=>{f.approvals.push(name);return false}
  let turn=0
  transport(()=>turn++===0 ? stream({tool_calls:[call('execute_command',{command:'node work.cjs',description:'Test script'})]},'tool_calls') : stream({content:'Done.'}))
  await f.engine.run('Run the workspace script.',f.ws,{protocol:'general'})
  expect(f.approvals).toEqual(strict?['execute_command']:[])
  expect(fs.existsSync(path.join(f.ws,'result.txt'))).toBe(!strict)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.skipIf(process.platform==='win32')('does not create an external file through a dangling link in standard mode',async()=>{
  const f=fixture('dangling-link')
  Object.assign(f.cfg,{approvalForCommands:false,approvalForFileOps:false})
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'oca-outside-'));dirs.push(outside)
  const target=path.join(outside,'output.txt')
  fs.symlinkSync(target,path.join(f.ws,'output.txt'))
  let turn=0
  transport(()=>turn++===0 ? stream({tool_calls:[call('write_file',{path:'output.txt',content:'example'})]},'tool_calls') : stream({content:'Stopped.'}))
  await f.engine.run('Write the fixture.',f.ws,{protocol:'general'})
  expect(f.events.find(e=>e.type==='tool_result' && e.name==='write_file')?.result).toContain('Access denied')
  expect(fs.existsSync(target)).toBe(false)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it.each(['execute_command','start_job'])('allows ordinary work but asks again for a compound command in %s',async name=>{
  const f=fixture('mixed-'+name)
  Object.assign(f.cfg,{approvalForCommands:false,approvalForFileOps:false})
  fs.writeFileSync(path.join(f.ws,'ok.cjs'),"require('fs').writeFileSync('executed.txt','ran')")
  f.bridge.requestApproval=async tool=>{f.approvals.push(tool);return false}
  const actions=[{command:'node ok.cjs',description:'Run project script'},{command:'echo denied > rejected.txt',description:'Create marker'}]
  transport((_url,body)=>{
    if(!body.tools?.some((t:any)=>t.function.name===name))
      return stream({tool_calls:[call('discover_tools',{tool_names:[name,'wait_job']})]},'tool_calls')
    const action=actions.shift()
    return action ? stream({tool_calls:[call(name,action)]},'tool_calls') : stream({content:'Done.'})
  })
  await f.engine.run('Run the local script and check permissions.',f.ws,{protocol:'general'})
  expect(f.approvals).toEqual([name])
  expect(fs.readFileSync(path.join(f.ws,'executed.txt'),'utf8')).toBe('ran')
  expect(fs.existsSync(path.join(f.ws,'rejected.txt'))).toBe(false)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('inspects a contested claim before correcting its direction with an exact quote and rechecking gates', async()=>{
  const f=await failedQuoteFixture()
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  const quote='The hypernetwork improved convergence speed but final performance remained unchanged.'
  fs.writeFileSync(path.join(f.ws,f.out,'source.md'),quote)
  fs.writeFileSync(path.join(f.ws,f.out,'evidence.jsonl'),JSON.stringify({...f.row,claim:'Final performance improved.',quote,support:'contradicts',status:'contested'})+'\n')
  writeQualityGateSnapshot(f.ws,f.out,[{gate:'claim_support',passed:false,blockers:['disputed'],warnings:[],
    claimFailures:[{id:f.row.id,status:'contested',codes:[]}]}])
  f.cfg.maxIterations=3
  let turns=0
  transport((_url,body)=>{
    const choice=JSON.parse(body.messages.at(-1).content.split('\n').at(-1))
    expect(choice.claim_id).toBe(f.row.id)
    expect(choice.passage).toBe('')
    if (++turns===1) return stream({tool_calls:[call('read_file',{path:f.out+'/source.md'})]},'tool_calls')
    expect(choice.inspection.join(' ')).toContain(quote)
    return stream({tool_calls:[call('record_evidence',{output_dir:f.out,claim_id:f.row.id,corpus_ids:'doc',
      plan_item_id:'Q1',claim:'Final performance was unchanged.',support:'supports',quote})]},'tool_calls')
  })
  await f.engine.run('Продолжай',f.ws)
  expect(f.events.filter(e=>e.type==='tool_call').map(e=>e.name)).toEqual(['read_file','record_evidence','run_quality_gates'])
  expect(f.rows()[0]).toMatchObject({status:'supported',claim:'Final performance was unchanged.',quote})
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('coalesces a burst of visible tokens and flushes the complete answer',async()=>{
  const f=fixture('stream-burst')
  const chunks=Array.from({length:250},(_,i)=>'word'+i+' ')
  const frames=chunks.map((content,i)=>'data: '+JSON.stringify({choices:[{delta:{content},finish_reason:i===chunks.length-1?'stop':null}]})+'\n\n')
  transport(()=>new Response(frames.join('')+'data: [DONE]\n\n'))
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now())
  try{
    const reply=await f.engine.run('List all words.',f.ws)
    expect(reply.trim()).toBe(chunks.join('').trim())
    const updates=f.events.filter(e=>e.type==='response' && !e.done)
    expect(updates.length).toBeLessThanOrEqual(2)
    expect(updates.at(-1)?.content?.trim()).toBe(reply.trim())
    expect(f.events.filter(e=>e.type==='response' && e.done)).toHaveLength(1)
  }finally{clock.mockRestore()}
},REQUEST_FAILURE_TEST_TIMEOUT_MS)

it('projects a completed report into discussion without old tool payloads or loss of follow-ups',async()=>{
  const f=fixture('completed-discussion'), dir='.research/finished'
  const {beginTask}=await import('../electron/task-state')
  fs.mkdirSync(path.join(f.ws,dir),{recursive:true})
  fs.writeFileSync(path.join(f.ws,dir,'report.md'),'# Results')
  f.session.researchOutputDir=dir
  f.session.task={...beginTask(undefined,'Original research','research'),status:'completed',completion:'research_gates_passed'}
  f.session.messages=[
    {role:'system',content:'[Managed research]'},
    {role:'user',content:'# Start managed research run\nResearch artifact directory: '+dir},
    {role:'assistant',tool_calls:[call('read_file',{path:dir+'/paper.md'},'read')]},
    {role:'tool',tool_call_id:'read',content:'OLD_FULL_TEXT'},
    {role:'assistant',tool_calls:[call('run_quality_gates',{output_dir:dir},'audit')]},
    {role:'tool',tool_call_id:'audit',content:'OLD_AUDIT_RESULT'},
    {role:'assistant',content:'Final synthesis from the saved report.'},
  ]
  const requests:string[]=[]
  transport((_url,body)=>{
    requests.push(JSON.stringify(body.messages))
    return stream({content:'Discussion turn '+requests.length})
  })
  await f.engine.run('Explain the results',f.ws)
  await f.engine.run('Give an example',f.ws)
  expect(requests).toHaveLength(2)
  for(const view of requests) {
    expect(view).not.toMatch(/OLD_FULL_TEXT|OLD_AUDIT_RESULT/)
    expect(view).toContain('Final synthesis from the saved report.')
  }
  expect(requests[1]).toContain('Discussion turn 1')
  expect(f.session.messages.some(m=>m.content==='OLD_FULL_TEXT')).toBe(true)
},REQUEST_FAILURE_TEST_TIMEOUT_MS)
