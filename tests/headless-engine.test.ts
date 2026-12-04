import { it, expect } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

it('runs production file tools headlessly, enforces approval, isolates state and cancels pending inference', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oca headless #-'))
  const exec = promisify(execFile)
  try {
    const workspace = path.join(dir, 'workspace'), loader = path.join(dir, 'model-fixture.mjs')
    await fs.mkdir(workspace)
    await fs.writeFile(path.join(workspace, 'input.txt'), 'HEADLESS_NONCE_Z91K7')
    const prompt = path.join(dir, 'prompt.txt')
    await fs.writeFile(prompt, 'Read input.txt and write its nonce into output.md.')
    await fs.writeFile(loader, `
      globalThis.fetch = async (url, opts = {}) => {
        if (url.endsWith('/props')) return Response.json({default_generation_settings:{n_ctx:65536}});
        if (url.endsWith('/tokenize')) return Response.json({tokens:Array(Math.max(1,Math.ceil(JSON.parse(opts.body).content.length/4))).fill(1)});
        if (!url.endsWith('/v1/chat/completions')) throw new Error('Unexpected request: '+url);
        if (process.env.OCA_TEST_CANCEL === '1') return new Promise((resolve,reject)=>{
          const abort=()=>reject(new DOMException('Aborted','AbortError'));
          if(opts.signal.aborted) abort(); else opts.signal.addEventListener('abort',abort,{once:true});
        });
        const body=JSON.parse(opts.body), results=body.messages.filter(m=>m.role==='tool');
        let delta, finish;
        if(results.length===0) {
          delta={tool_calls:[{index:0,id:'read-1',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'input.txt'})}}]}; finish='tool_calls';
        } else if(results.length===1) {
          const nonce=results[0].content.match(/HEADLESS_NONCE_[A-Z0-9]+/)?.[0];
          if(!nonce) throw new Error('Production read_file did not return the source nonce');
          delta={tool_calls:[{index:0,id:'write-1',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'output.md',content:nonce})}}]}; finish='tool_calls';
        } else { delta={content:'Done.'}; finish='stop'; }
        return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:finish}]})+'\\n\\ndata: [DONE]\\n\\n', {headers:{'content-type':'text/event-stream'}});
      };
    `)
    const englishConfig = path.join(dir, 'english-config.json')
    await fs.writeFile(englishConfig, JSON.stringify({ appLanguage: 'en' }))
    const run = async (name: string, extra: string[] = [], cancel = false) => {
      const output = path.join(dir, name)
      const args = ['--import', pathToFileURL(loader).href, 'scripts/engine.mjs', '--workspace', workspace, '--prompt-file', prompt,
        '--api-url', 'http://fixture.invalid', '--output', output, '--timeout-ms', cancel ? '200' : '10000', '--config', englishConfig, ...extra]
      let failed = false
      try { await exec(process.execPath, args, { timeout: 15000, env: { ...process.env, OCA_TEST_CANCEL: cancel ? '1' : '0' } }) }
      catch { failed = true }
      const result = JSON.parse(await fs.readFile(path.join(output, 'result.json'), 'utf8'))
      return { result, failed, output }
    }
    const allowed = await run('allowed', ['--allow-file-writes'])
    expect(allowed.failed, JSON.stringify(allowed.result)).toBe(false)
    expect(allowed.result.toolCalls.map((t: any) => t.name), JSON.stringify(allowed.result)).toEqual(['read_file', 'write_file'])
    expect(await fs.readFile(path.join(workspace, 'output.md'), 'utf8')).toBe('HEADLESS_NONCE_Z91K7')
    expect(allowed.result.toolCalls.map((t: any) => t.name)).toEqual(['read_file', 'write_file'])
    expect(JSON.parse(await fs.readFile(path.join(allowed.output, 'session.json'), 'utf8')).messages.length).toBeGreaterThan(3)
    expect((await fs.readdir(allowed.output)).includes('app-data')).toBe(true)
    const resumed = await run('resumed', ['--session', path.join(allowed.output, 'session.json')])
    expect(resumed.failed).toBe(false)
    expect(JSON.parse(await fs.readFile(path.join(resumed.output, 'session.json'), 'utf8')).messages.length)
      .toBeGreaterThan(JSON.parse(await fs.readFile(path.join(allowed.output, 'session.json'), 'utf8')).messages.length)
    await fs.rm(path.join(workspace, 'output.md'))
    const denied = await run('denied')
    expect(denied.result.toolResults.some((t: any) => /denied/i.test(t.result))).toBe(true)
    await expect(fs.stat(path.join(workspace, 'output.md'))).rejects.toThrow()
    const canceled = await run('canceled', [], true)
    expect(canceled.failed).toBe(true)
    expect(canceled.result.canceled).toBe(true)
    const limitedConfig = path.join(dir, 'limited.json')
    await fs.writeFile(limitedConfig, JSON.stringify({ appLanguage: 'en', maxIterations: 1, generationMode: 'instruct' }))
    const limited = await run('limited', ['--config', limitedConfig])
    expect(limited.failed).toBe(true)
    expect(limited.result.status).toBe('iteration_limit')
    // A model that keeps saying "Done" must not finish a managed run with unmet gates.
    const managedDir='.research/blocked'
    await fs.mkdir(path.join(workspace,managedDir),{recursive:true})
    await fs.writeFile(path.join(workspace,managedDir,'run.json'),JSON.stringify({id:'blocked',workflowId:'managed-deep-v1',outputDir:managedDir,state:'INIT',thresholds:{requireQualityPass:true},allowedActions:['plan_research'],createdAt:0,updatedAt:0,transitions:[]}))
    const blockedSession=JSON.parse(await fs.readFile(path.join(allowed.output,'session.json'),'utf8'))
    blockedSession.researchOutputDir=managedDir
    const blockedFile=path.join(dir,'blocked-session.json'),blockedConfig=path.join(dir,'blocked-config.json')
    await fs.writeFile(blockedFile,JSON.stringify(blockedSession))
    await fs.writeFile(blockedConfig,JSON.stringify({appLanguage:'en',maxIterations:20,generationMode:'instruct',selectedPreset:'deep-research'}))
    await fs.writeFile(prompt,'Продолжи исследование в .research/blocked; соблюдай требования качества.')
    const blocked=await run('blocked',['--session',blockedFile,'--config',blockedConfig])
    expect(blocked.failed,JSON.stringify(blocked.result)).toBe(true)
    expect(blocked.result.status).not.toBe('completed')
    await expect(fs.stat(path.join(workspace,managedDir,'report.md'))).rejects.toThrow()
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
}, 30000)

it('inspects and resolves an interrupted action through CLI without starting inference', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'headless-recovery-'))
  const previous = process.env.OCA_DATA_DIR
  const exec = promisify(execFile)
  try {
    const workspace = path.join(dir, 'workspace'), stateDir = path.join(dir, 'persistent-state')
    await fs.mkdir(workspace); process.env.OCA_DATA_DIR = stateDir
    const { DurableRunJournal, journalFile } = await import('../electron/durable-run')
    const journal = new DurableRunJournal(journalFile(workspace, 'cli-session'))
    journal.claim(); journal.start('interrupted', { id: 'cli-session', messages: [], uiMessages: [] })
    expect(() => journal.toolSync('execute_command', { command: 'ambiguous effect' }, () => { throw new Error('interrupted') })).toThrow()
    const id = journal.inspect().active!.actions[0].id; journal.close()
    const sessionFile = path.join(dir, 'session.json')
    await fs.writeFile(sessionFile, JSON.stringify({ id: 'cli-session', messages: [], engineStateDir: stateDir }))
    const args = ['scripts/engine.mjs', '--workspace', workspace, '--session', sessionFile, '--output', path.join(dir, 'inspect'), '--inspect-recovery']
    const inspected = await exec(process.execPath, args, { timeout: 15000 })
    expect(inspected.stdout, JSON.stringify(inspected)).not.toBe('')
    const first = JSON.parse(inspected.stdout)
    expect(first.active.actions[0]).toMatchObject({ id, status: 'running' })
    const decision = path.join(dir, 'decision.json')
    await fs.writeFile(decision, JSON.stringify({ id, status: 'completed', explanation: 'Checked external result; completed once' }))
    const resolved = JSON.parse((await exec(process.execPath, [...args, '--resolution-file', decision], { timeout: 15000 })).stdout)
    expect(resolved.active.actions[0]).toMatchObject({ id, status: 'completed' })
  } finally {
    if (previous === undefined) delete process.env.OCA_DATA_DIR; else process.env.OCA_DATA_DIR = previous
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30000)
it('requires explicit CLI command authorization and enforces a real project command gate',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'headless-command-')),workspace=path.join(dir,'workspace'),exec=promisify(execFile)
  try{
    await fs.mkdir(path.join(workspace,'.agent'),{recursive:true})
    const script=path.join(workspace,'verify.cjs');await fs.writeFile(script,"require('node:fs').writeFileSync('executed.txt','REAL_COMMAND');console.log('CLI_TEST_PASS')")
    const command=`"${process.execPath}" verify.cjs`
    await fs.writeFile(path.join(workspace,'.agent','project.json'),JSON.stringify({version:1,gates:[{id:'tests',title:'Real tests pass',kind:'command_succeeded',command,inputs:['verify.cjs'],expected:'CLI_TEST_PASS'}]}))
    const loader=path.join(dir,'transport.mjs'),prompt=path.join(dir,'prompt.txt'),cfg=path.join(dir,'config.json')
    await fs.writeFile(prompt,'Run the project check.');await fs.writeFile(cfg,JSON.stringify({appLanguage:'en',maxIterations:5,generationMode:'instruct'}))
    await fs.writeFile(loader,`globalThis.fetch=async(url,opts={})=>{
      if(url.endsWith('/props'))return Response.json({default_generation_settings:{n_ctx:65536}});
      if(url.endsWith('/tokenize'))return Response.json({tokens:Array(Math.ceil(JSON.parse(opts.body).content.length/4)).fill(1)});
      const body=JSON.parse(opts.body);const delta=body.messages.some(m=>m.role==='tool')?{content:'The check is complete.'}:{tool_calls:[{index:0,id:'cmd',type:'function',function:{name:'execute_command',arguments:JSON.stringify({command:${JSON.stringify(command)}})}}]};
      return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\\n\\ndata: [DONE]\\n\\n');
    };`)
    const run=async(name:string,allow:boolean)=>{
      const output=path.join(dir,name);let exit=0
      try{await exec(process.execPath,['--import',pathToFileURL(loader).href,'scripts/engine.mjs','--workspace',workspace,'--prompt-file',prompt,'--output',output,'--config',cfg,'--protocol','general',...(allow?['--allow-project-commands']:[])],{timeout:15000,env:{...process.env}})}catch(e:any){exit=e.code}
      return{exit,result:JSON.parse(await fs.readFile(path.join(output,'result.json'),'utf8'))}
    }
    const denied=await run('denied',false);expect(denied.exit).not.toBe(0);expect(denied.result.status).toBe('blocked')
    await expect(fs.stat(path.join(workspace,'executed.txt'))).rejects.toThrow()
    const allowed=await run('allowed',true);expect(allowed.exit,JSON.stringify(allowed.result)).toBe(0)
    expect(allowed.result.task.projectGates[0].result.passed).toBe(true);expect(await fs.readFile(path.join(workspace,'executed.txt'),'utf8')).toBe('REAL_COMMAND')
  }finally{await fs.rm(dir,{recursive:true,force:true})}
},20000)
