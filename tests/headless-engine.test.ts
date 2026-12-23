import { it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'

const exec = promisify(execFile)
const CLI_TIMEOUT_MS = 15000
const CASE_TIMEOUT_MS = CLI_TIMEOUT_MS + 10000
const dirs: string[] = []
const children = new Set<ChildProcess>()
let bundleDir: string, bundle: string, bundleHash: string

async function execute(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const pending = exec(process.execPath, args, { timeout: CLI_TIMEOUT_MS, env })
  children.add(pending.child)
  try { return await pending } finally { children.delete(pending.child) }
}

beforeAll(async () => {
  bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'headless bundle #-'))
  bundle = path.join(bundleDir, 'engine.cjs')
  // Build current production code once, not once per CLI process/scenario.
  await execute(['scripts/build-headless.mjs'], { ...process.env, OCA_ENGINE_BUNDLE_PATH: bundle })
  bundleHash = createHash('sha256').update(await fs.readFile(bundle)).digest('hex')
}, CASE_TIMEOUT_MS)

afterEach(async () => {
  const pending = [...children]
  await Promise.all(pending.map(child => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once('close', () => resolve())
    child.kill('SIGTERM')
  })))
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})
afterAll(async () => {
  try {
    if (bundleHash) expect(createHash('sha256').update(await fs.readFile(bundle)).digest('hex')).toBe(bundleHash)
  } finally { if (bundleDir) await fs.rm(bundleDir, { recursive: true, force: true }) }
})

async function fixture(document = false) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oca headless #-')); dirs.push(dir)
  const workspace = path.join(dir, 'workspace'), loader = path.join(dir, 'model-fixture.mjs')
  const prompt = path.join(dir, 'prompt.txt'), config = path.join(dir, 'config.json')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'input.txt'), 'HEADLESS_NONCE_Z91K7')
  await fs.writeFile(prompt, 'Read input.txt and write its nonce into output.md.')
  await fs.writeFile(config, JSON.stringify({ appLanguage: 'en' }))
  await fs.writeFile(loader, `
    import fs from 'node:fs/promises';
    globalThis.fetch = async (url, opts = {}) => {
      if (url.endsWith('/props')) return Response.json({default_generation_settings:{n_ctx:65536}});
      if (url.endsWith('/tokenize')) return Response.json({tokens:Array(Math.max(1,Math.ceil(JSON.parse(opts.body).content.length/4))).fill(1)});
      if (!url.endsWith('/v1/chat/completions')) throw new Error('Unexpected request: '+url);
      if (process.env.OCA_TEST_CANCEL === '1') {
        await fs.writeFile(process.env.OCA_PENDING_MARKER, 'inference started');
        return new Promise((resolve,reject)=>{
          const abort=()=>reject(new DOMException('Aborted','AbortError'));
          if(opts.signal.aborted) abort(); else opts.signal.addEventListener('abort',abort,{once:true});
        });
      }
      const body=JSON.parse(opts.body), results=body.messages.filter(m=>m.role==='tool');
      let delta, finish;
      if (process.env.OCA_TEST_DONE === '1') { delta={content:'Done.'}; finish='stop'; }
      else if(results.length===0) {
        delta={tool_calls:[{index:0,id:'read-1',type:'function',function:{name:'${document ? 'parse_document' : 'read_file'}',arguments:JSON.stringify({path:'${document ? 'pages.pdf' : 'input.txt'}'})}}]}; finish='tool_calls';
      } else if(!${document} && results.length===1) {
        const nonce=results[0].content.match(/HEADLESS_NONCE_[A-Z0-9]+/)?.[0];
        if(!nonce) throw new Error('Production read_file did not return the source nonce');
        delta={tool_calls:[{index:0,id:'write-1',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'output.md',content:nonce})}}]}; finish='tool_calls';
      } else { delta={content:'Done.'}; finish='stop'; }
      return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:finish}]})+'\\n\\ndata: [DONE]\\n\\n', {headers:{'content-type':'text/event-stream'}});
    };
  `)
  const run = async (name: string, options: { extra?: string[]; cancel?: boolean; done?: boolean; build?: boolean } = {}) => {
    const output = path.join(dir, name)
    const args = ['--import', pathToFileURL(loader).href, 'scripts/engine.mjs', '--workspace', workspace,
      '--prompt-file', prompt, '--api-url', 'http://fixture.invalid', '--output', output,
      '--timeout-ms', options.cancel ? '5000' : '10000', '--config', config,
      ...(options.build ? [] : ['--engine-bundle', bundle]), ...(options.extra ?? [])]
    let failed = false, details = ''
    try { await execute(args, { ...process.env, OCA_TEST_CANCEL: options.cancel ? '1' : '0',
      OCA_TEST_DONE: options.done ? '1' : '0', OCA_PENDING_MARKER: path.join(dir, 'pending-request') }) }
    catch (error: any) { failed = true; details = String(error.stderr || error) }
    const raw = await fs.readFile(path.join(output, 'result.json'), 'utf8')
      .catch(error => { throw new Error(`CLI scenario ${name} produced no result: ${details || error}`) })
    return { result: JSON.parse(raw), failed, output }
  }
  return { dir, workspace, prompt, config, loader, run }
}

it('loads the PDF parser for a real document from an external engine bundle', async () => {
  const { pdf } = await import('./fixture-pdf')
  const f = await fixture(true)
  await fs.writeFile(path.join(f.workspace, 'pages.pdf'), pdf())
  await fs.writeFile(f.prompt, 'Use parse_document on pages.pdf and read both pages.')
  const check = await f.run('pdf')
  const events = await fs.readFile(path.join(check.output, 'events.jsonl'), 'utf8')
  expect(events).toContain('FIRST PAGE')
  expect(events).toContain('SECOND PAGE')
  expect(check.failed).toBe(false)
}, CASE_TIMEOUT_MS)

it('runs production file tools with a shared bundle and resumes a serialized session in a new CLI process', async () => {
  const f = await fixture()
  const allowed = await f.run('allowed', { extra: ['--allow-file-writes'] })
  expect(allowed.failed, JSON.stringify(allowed.result)).toBe(false)
  expect(allowed.result.toolCalls.map((t: any) => t.name)).toEqual(['read_file', 'write_file'])
  expect(await fs.readFile(path.join(f.workspace, 'output.md'), 'utf8')).toBe('HEADLESS_NONCE_Z91K7')
  const saved = JSON.parse(await fs.readFile(path.join(allowed.output, 'session.json'), 'utf8'))
  expect(saved.messages.length).toBeGreaterThan(3)
  expect((await fs.readdir(allowed.output)).includes('app-data')).toBe(true)
  await expect(fs.stat(path.join(allowed.output, 'engine.cjs'))).rejects.toThrow()
  const resumed = await f.run('resumed', { extra: ['--session', path.join(allowed.output, 'session.json')] })
  expect(resumed.failed, JSON.stringify(resumed.result)).toBe(false)
  const next = JSON.parse(await fs.readFile(path.join(resumed.output, 'session.json'), 'utf8'))
  expect(next.messages.length).toBeGreaterThan(saved.messages.length)
  expect(next.engineStateDir).toBe(saved.engineStateDir)
}, CLI_TIMEOUT_MS * 2 + 10000)

it('preserves a lower client context budget through repeated server calibration',async()=>{
 const f=await fixture()
 await fs.writeFile(f.config,JSON.stringify({appLanguage:'en',lastQuant:'9B-UD-Q3_K_XL',phaseToolLoadouts:true,generationMode:'thinking'}))
 const run=await f.run('context-capped',{extra:['--allow-file-writes','--context-limit','16384']})
 // The fixture omits acceptance criteria; the 9B completion guard must still
 // block its final claim, after both real tools execute within the lower cap.
 expect(run.result.status).toBe('blocked')
 expect(run.result.task.reasonCode).toBe('criteria_incomplete')
 expect(run.result.errors).toEqual([])
 expect(run.result.ctxSize).toBe(16384)
 expect(run.result.toolCalls.map((t:any)=>t.name)).toEqual(['read_file','write_file'])
 expect(await fs.readFile(path.join(f.workspace,'output.md'),'utf8')).toBe('HEADLESS_NONCE_Z91K7')
},CASE_TIMEOUT_MS)

it('denies CLI file writes without authorization and leaves no output artifact', async () => {
  const f = await fixture(), denied = await f.run('denied')
  expect(denied.result.toolResults.some((t: any) => /denied/i.test(t.result))).toBe(true)
  await expect(fs.stat(path.join(f.workspace, 'output.md'))).rejects.toThrow()
}, CASE_TIMEOUT_MS)

it('cancels a genuinely pending inference in a standalone CLI process', async () => {
  const f = await fixture(), canceled = await f.run('canceled', { cancel: true })
  expect(await fs.readFile(path.join(f.dir, 'pending-request'), 'utf8')).toBe('inference started')
  expect(canceled.failed).toBe(true)
  expect(canceled.result.canceled).toBe(true)
  expect(canceled.result).toMatchObject({cancelReason:'timeout',timeoutMs:5000})
}, CASE_TIMEOUT_MS)

it('returns a failing CLI exit status when the iteration budget is exhausted', async () => {
  const f = await fixture()
  await fs.writeFile(f.config, JSON.stringify({ appLanguage: 'en', maxIterations: 1, generationMode: 'instruct' }))
  const limited = await f.run('limited')
  expect(limited.failed).toBe(true)
  expect(limited.result.status).toBe('iteration_limit')
}, CASE_TIMEOUT_MS)

it('does not complete managed research when the model only claims Done and gates are unmet', async () => {
  const f = await fixture(), managedDir = '.research/blocked'
  await fs.mkdir(path.join(f.workspace, managedDir), { recursive: true })
  await fs.writeFile(path.join(f.workspace, managedDir, 'run.json'), JSON.stringify({ id: 'blocked', workflowId: 'managed-deep-v1',
    outputDir: managedDir, state: 'INIT', thresholds: { requireQualityPass: true }, allowedActions: ['plan_research'], createdAt: 0, updatedAt: 0, transitions: [] }))
  const sessionFile = path.join(f.dir, 'blocked-session.json')
  await fs.writeFile(sessionFile, JSON.stringify({ id: 'blocked-session', title: 'Blocked research', messages: [], uiMessages: [],
    researchOutputDir: managedDir, projectContextAdded: false, createdAt: 0, updatedAt: 0 }))
  await fs.writeFile(f.config, JSON.stringify({ appLanguage: 'en', maxIterations: 20, generationMode: 'instruct', selectedPreset: 'deep-research' }))
  await fs.writeFile(f.prompt, 'Продолжи исследование в .research/blocked; соблюдай требования качества.')
  const blocked = await f.run('blocked', { done: true, extra: ['--session', sessionFile] })
  expect(blocked.failed, JSON.stringify(blocked.result)).toBe(true)
  expect(blocked.result.status).not.toBe('completed')
  expect(blocked.result.task.protocol).toBe('research')
  await expect(fs.stat(path.join(f.workspace, managedDir, 'report.md'))).rejects.toThrow()
}, CASE_TIMEOUT_MS)

it('still builds an isolated engine by default when no prebuilt bundle is supplied', async () => {
  const f = await fixture(), built = await f.run('default-build', { build: true, extra: ['--allow-file-writes'] })
  expect(built.failed, JSON.stringify(built.result)).toBe(false)
  expect((await fs.stat(path.join(built.output, 'engine.cjs'))).isFile()).toBe(true)
}, CASE_TIMEOUT_MS)

it('rejects a directory supplied as --engine-bundle before starting the engine', async () => {
  const f = await fixture(), output = path.join(f.dir, 'invalid-bundle')
  await expect(execute(['scripts/engine.mjs', '--workspace', f.workspace, '--prompt-file', f.prompt,
    '--output', output, '--engine-bundle', bundleDir])).rejects.toMatchObject({ stderr: expect.stringContaining('--engine-bundle must point to a built engine file') })
  await expect(fs.stat(path.join(output, 'result.json'))).rejects.toThrow()
}, CASE_TIMEOUT_MS)

it.each(['inspect', 'resolve'])('%s an interrupted action through CLI without starting inference', async mode => {
  const f = await fixture(), stateDir = path.join(f.dir, 'persistent-state'), previous = process.env.OCA_DATA_DIR
  process.env.OCA_DATA_DIR = stateDir
  try {
    const { DurableRunJournal, journalFile } = await import('../electron/durable-run')
    const journal = new DurableRunJournal(journalFile(f.workspace, 'cli-session'))
    journal.claim(); journal.start('interrupted', { id: 'cli-session', messages: [], uiMessages: [] })
    expect(() => journal.toolSync('execute_command', { command: 'ambiguous effect' }, () => { throw new Error('interrupted') })).toThrow()
    const id = journal.inspect().active!.actions[0].id; journal.close()
    const sessionFile = path.join(f.dir, 'session.json')
    await fs.writeFile(sessionFile, JSON.stringify({ id: 'cli-session', messages: [], engineStateDir: stateDir }))
    const args = ['scripts/engine.mjs', '--engine-bundle', bundle, '--workspace', f.workspace, '--session', sessionFile,
      '--output', path.join(f.dir, mode), '--inspect-recovery']
    if (mode === 'resolve') {
      const decision = path.join(f.dir, 'decision.json')
      await fs.writeFile(decision, JSON.stringify({ id, status: 'completed', explanation: 'Checked external result; completed once' }))
      args.push('--resolution-file', decision)
    }
    const result = await execute(args)
    expect(result.stdout).not.toBe('')
    expect(JSON.parse(result.stdout).active.actions[0]).toMatchObject({ id, status: mode === 'resolve' ? 'completed' : 'running' })
  } finally { if (previous === undefined) delete process.env.OCA_DATA_DIR; else process.env.OCA_DATA_DIR = previous }
}, CASE_TIMEOUT_MS)

it.each([false, true])('enforces explicit CLI authorization for a real project command: allow=%s', async allow => {
  const f = await fixture()
  await fs.mkdir(path.join(f.workspace, '.agent'), { recursive: true })
  await fs.writeFile(path.join(f.workspace, 'verify.cjs'), "require('node:fs').writeFileSync('executed.txt','REAL_COMMAND');console.log('CLI_TEST_PASS')")
  const command = `"${process.execPath}" verify.cjs`
  await fs.writeFile(path.join(f.workspace, '.agent', 'project.json'), JSON.stringify({ version: 1,
    gates: [{ id: 'tests', title: 'Real tests pass', kind: 'command_succeeded', command, inputs: ['verify.cjs'], expected: 'CLI_TEST_PASS' }] }))
  await fs.writeFile(f.config, JSON.stringify({ appLanguage: 'en', maxIterations: 5, generationMode: 'instruct' }))
  await fs.writeFile(f.prompt, 'Run the project check.')
  await fs.writeFile(f.loader, `globalThis.fetch=async(url,opts={})=>{
    if(url.endsWith('/props'))return Response.json({default_generation_settings:{n_ctx:65536}});
    if(url.endsWith('/tokenize'))return Response.json({tokens:Array(Math.ceil(JSON.parse(opts.body).content.length/4)).fill(1)});
    const body=JSON.parse(opts.body);const delta=body.messages.some(m=>m.role==='tool')?{content:'The check is complete.'}:{tool_calls:[{index:0,id:'cmd',type:'function',function:{name:'execute_command',arguments:JSON.stringify({command:${JSON.stringify(command)}})}}]};
    return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\\n\\ndata: [DONE]\\n\\n');
  };`)
  const result = await f.run(allow ? 'allowed-command' : 'denied-command', { extra: ['--protocol', 'general', ...(allow ? ['--allow-project-commands'] : [])] })
  if (allow) {
    expect(result.failed, JSON.stringify(result.result)).toBe(false)
    expect(result.result.task.projectGates[0].result.passed).toBe(true)
    expect(await fs.readFile(path.join(f.workspace, 'executed.txt'), 'utf8')).toBe('REAL_COMMAND')
  } else {
    expect(result.failed).toBe(true)
    expect(result.result.status).toBe('blocked')
    await expect(fs.stat(path.join(f.workspace, 'executed.txt'))).rejects.toThrow()
  }
}, CASE_TIMEOUT_MS)

it('explains exact command authorization so a wrapped denied command can be corrected without expanding permissions', async () => {
  const f = await fixture()
  await fs.mkdir(path.join(f.workspace, '.agent'), { recursive: true })
  await fs.writeFile(path.join(f.workspace, 'verify.cjs'), "require('node:fs').writeFileSync('executed.txt','REAL_COMMAND');console.log('CLI_TEST_PASS')")
  const command = `"${process.execPath}" verify.cjs`
  await fs.writeFile(path.join(f.workspace, '.agent', 'project.json'), JSON.stringify({ version: 1,
    gates: [{ id: 'tests', title: 'Real tests pass', kind: 'command_succeeded', command, inputs: ['verify.cjs'], expected: 'CLI_TEST_PASS' }] }))
  await fs.writeFile(f.config, JSON.stringify({ appLanguage: 'en', maxIterations: 6, generationMode: 'instruct' }))
  await fs.writeFile(f.loader, `globalThis.fetch=async(url,opts={})=>{
    if(url.endsWith('/props'))return Response.json({default_generation_settings:{n_ctx:65536}});
    if(url.endsWith('/tokenize'))return Response.json({tokens:Array(Math.ceil(JSON.parse(opts.body).content.length/4)).fill(1)});
    const body=JSON.parse(opts.body),results=body.messages.filter(m=>m.role==='tool');let delta;
    if(!body.messages.some(m=>m.role==='system'&&m.content.includes('execute_command already captures exit status, stdout and stderr')))throw Error('Missing execution permissions before the first action');
    if(!results.length)delta={tool_calls:[{index:0,id:'wrapped',type:'function',function:{name:'execute_command',arguments:JSON.stringify({command:${JSON.stringify(command + '; echo done')}})}}]};
    else if(results.length===1){if(!results[0].content.includes('Only these exact project commands')||!results[0].content.includes('without cd, redirections'))throw Error('Missing actionable denial reason');delta={tool_calls:[{index:0,id:'exact',type:'function',function:{name:'execute_command',arguments:JSON.stringify({command:${JSON.stringify(command)}})}}]}}
    else delta={content:'The exact project check passed.'};
    return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\\n\\ndata: [DONE]\\n\\n');
  };`)
  const result = await f.run('corrected-command', { extra: ['--protocol', 'general', '--allow-project-commands'] })
  expect(result.failed, JSON.stringify(result.result)).toBe(false)
  expect(result.result.toolCalls).toHaveLength(2)
  expect(result.result.task.projectGates[0].result.passed).toBe(true)
  expect(await fs.readFile(path.join(f.workspace, 'executed.txt'), 'utf8')).toBe('REAL_COMMAND')
}, CASE_TIMEOUT_MS)

it('keeps web search disabled by default and exposes it only with explicit CLI authorization', async () => {
  const f = await fixture(), captured = path.join(f.dir, 'requests.jsonl')
  await fs.writeFile(f.prompt, 'Reply briefly: ready.')
  await fs.writeFile(f.config, JSON.stringify({ appLanguage: 'en', webSearchProvider: 'native-searxng', phaseToolLoadouts: false }))
  await fs.writeFile(f.loader, `
    import fs from 'node:fs/promises';
    globalThis.fetch=async(url,opts={})=>{
      if(url.endsWith('/props')) return Response.json({default_generation_settings:{n_ctx:32768}});
      if(url.endsWith('/tokenize')) return Response.json({tokens:[1,2,3]});
      if(!url.endsWith('/v1/chat/completions')) throw new Error('Unexpected request '+url);
      const body=JSON.parse(opts.body);
      await fs.appendFile(${JSON.stringify(captured)},JSON.stringify((body.tools||[]).map(t=>t.function.name))+'\\n');
      return new Response('data: '+JSON.stringify({choices:[{delta:{content:'Ready.'},finish_reason:'stop'}]})+'\\n\\ndata: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}});
    };
  `)
  const disabled = await f.run('web-disabled')
  expect(disabled.failed, JSON.stringify(disabled.result)).toBe(false)
  const first=(await fs.readFile(captured,'utf8')).trim().split('\n').map(line=>JSON.parse(line))
  expect(first.some(names=>names.includes('search_web'))).toBe(false)
  await fs.writeFile(captured,'')
  const enabled=await f.run('web-enabled',{extra:['--allow-web-search']})
  expect(enabled.failed, JSON.stringify(enabled.result)).toBe(false)
  const second=(await fs.readFile(captured,'utf8')).trim().split('\n').map(line=>JSON.parse(line))
  expect(second.some(names=>names.includes('search_web'))).toBe(true)
}, CASE_TIMEOUT_MS)
it('keeps the 9B initial toolset focused even with a 32K context while retaining discovery',async()=>{
 const f=await fixture()
 await fs.writeFile(f.prompt,'Reply briefly: ready.')
 await fs.writeFile(f.config,JSON.stringify({appLanguage:'en',lastQuant:'9B-UD-Q3_K_XL',phaseToolLoadouts:true}))
 const result=await f.run('scoped-9b',{done:true})
 expect(result.failed,JSON.stringify(result.result)).toBe(false)
 const events=(await fs.readFile(path.join(result.output,'events.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line))
 const loadout=events.find(event=>event.type==='tool_loadout').toolLoadout
 expect(loadout.phase).toBe('CHAT')
 expect(loadout.activeTools).toEqual(expect.arrayContaining(['read_file','write_file','execute_command','update_task','verify_task','discover_tools']))
 expect(loadout.activeTools.length).toBeLessThan(16)
 expect(loadout.deferredCount).toBeGreaterThan(20)
 expect(loadout.schemaBytes).toBeLessThan(12000)
},CASE_TIMEOUT_MS)
