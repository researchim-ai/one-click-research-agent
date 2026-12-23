import { it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { startDesktopAgentWorker, desktopRunSnapshot, type DesktopRun } from '../electron/desktop-agent-worker'
import { ProjectRuns, type RunTarget } from '../electron/project-runs'
import type { AgentEvent } from '../electron/types'
import { load } from '../electron/config'

const wait = async (test: () => boolean) => { const end = Date.now() + 10000; while (!test()) { if (Date.now() > end) throw new Error('Timed out: '+JSON.stringify(events.slice(-8))); await new Promise(r => setTimeout(r, 10)) } }

it('runs the production worker through real loopback inference and file tools without fetch mocks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-loopback-'))
  try {
    const worker = path.join(root, 'worker.cjs')
    await build({ entryPoints: ['electron/agent-worker.ts'], outfile: worker, bundle: true, platform: 'node', format: 'cjs', packages: 'external',
      banner: { js: `var require = require('node:module').createRequire(${JSON.stringify(path.join(process.cwd(), 'package.json'))});` } })
    const { checkWorkerInference } = createRequire(import.meta.url)('../scripts/worker-http-smoke.cjs')
    expect(await checkWorkerInference(worker)).toEqual({ requests: 3, tools: ['read_file', 'write_file'], result: 'ok' })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
}, 15000)

it('runs actual desktop workers for two projects; cancellation and approvals reach only their target', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-projects-'))
  const previous = process.env.OCA_DATA_DIR; process.env.OCA_DATA_DIR = path.join(root, 'data')
  const pool = new ProjectRuns<DesktopRun>(), events: AgentEvent[] = [], handlers = new Set<(...args: any[]) => void>()
  const saved = new Map<string, any>(), workers: DesktopRun[] = []

  try {
    const bundle = path.join(root, 'worker.cjs')
    await build({ entryPoints: ['electron/agent-worker.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', packages: 'external',
      banner: { js: `var require = require('node:module').createRequire(${JSON.stringify(path.join(process.cwd(), 'package.json'))});` } })
    const fixture = path.join(root, 'fixture.cjs')
    fs.writeFileSync(fixture, `globalThis.fetch=async(url,options)=>{
      const body=JSON.parse(options.body); if(url.endsWith('/tokenize'))return Response.json({tokens:Array(Math.ceil(body.content.length/4)).fill(1)});
      const delta=body.messages.some(m=>m.role==='tool')?{content:'Result '+body.messages.filter(m=>m.role==='tool').map(m=>m.content).join(' ')}:{tool_calls:[{index:0,id:'write',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'result.txt',content:url.includes('alpha')?'ALPHA_NONCE':'BRAVO_NONCE'})}}]};
      return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\\n\\ndata: [DONE]\\n\\n')
    }; require(${JSON.stringify(bundle)});`)
    const launch = (name: string) => {
      const workspace = path.join(root, name); fs.mkdirSync(workspace)
      fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'Project '+name)
      const target: RunTarget = { workspace, sessionId: 'copied-session' }
      let resolve!: (value: string) => void
      const result = new Promise<string>(r => { resolve = r })
      const run: DesktopRun = { worker: null, resolve, approvals: new Set(), cancelRequested: false }; workers.push(run); pool.reserve(target, run)
      startDesktopAgentWorker(target, run, { message: 'Write result.txt', workspace, session: { id: target.sessionId, title: 'Новый чат', messages: [], uiMessages: [], projectContextAdded: false, createdAt: 0, updatedAt: 0 },
        config: { ...load(), appLanguage: 'en', customTools: [], systemPrompt: 'Use tools accurately.', generationMode: 'instruct', maxIterations: 4, webSearchProvider: 'disabled', approvalForFileOps: true }, apiUrl: `http://${name}.invalid`, ctxSize: 65536 }, {
        workerPath: fixture, emit: event => events.push(event), addApproval: handler => { handlers.add(handler) }, removeApproval: handler => { handlers.delete(handler) },
        saveSession: session => { saved.set(name, session) }, notifyWorkspaceChanged() {}, queryCtxSize: async () => 65536, release: () => pool.release(target, run),
      })
      return { workspace, target, run, result }
    }
    const a = launch('alpha'), b = launch('bravo')
    await wait(() => events.filter(e => e.type === 'command_approval').length === 2)
    expect(pool.size).toBe(2)
    const recovered = desktopRunSnapshot(a.target, a.run)
    expect(recovered).toMatchObject({ workspace: a.workspace, sessionId: 'copied-session', pendingApprovals: [{ type: 'command_approval', name: 'write_file' }] })
    expect(recovered.runId).toBeTruthy(); expect(recovered.pendingApprovals[0].runId).toBe(recovered.runId)
    recovered.pendingApprovals[0].args!.path = 'tampered.txt'
    expect(desktopRunSnapshot(a.target, a.run).pendingApprovals[0].args!.path).toBe('result.txt')
    expect(() => pool.reserve({ workspace: a.workspace, sessionId: 'other' }, {} as any)).toThrow('проекте')
    const approveB = events.find(e => e.type === 'command_approval' && e.workspace === b.workspace)!
    for (const handler of [...handlers]) handler(null, approveB.approvalId, true)
    a.run.worker!.postMessage({ type: 'cancel' })
    expect(await a.result).toBe('Canceled')
    expect(await b.result).toContain('Result')
    expect(fs.existsSync(path.join(a.workspace, 'result.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(b.workspace, 'result.txt'), 'utf8')).toBe('BRAVO_NONCE')
    expect(pool.size).toBe(0); expect(handlers.size).toBe(0)
    expect(desktopRunSnapshot(a.target, a.run).pendingApprovals).toEqual([])
    expect(desktopRunSnapshot(b.target, b.run).pendingApprovals).toEqual([])
    expect(saved.get('alpha').task.status).toBe('canceled'); expect(saved.get('bravo').task.status).toBe('completed')
    expect(events.filter(e => e.type === 'run_finished').map(e => e.workspace).sort()).toEqual([a.workspace,b.workspace].sort())
    expect(events.every(e => e.workspace && e.sessionId === 'copied-session')).toBe(true)
  } finally {
    for (const run of workers) { if (run.timer) clearTimeout(run.timer); await run.worker?.terminate() }
    if (previous === undefined) delete process.env.OCA_DATA_DIR; else process.env.OCA_DATA_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
}, 20000)
it.each(['execute_command','start_job'])('cleans an owned %s process tree after its real production worker crashes',async(toolName)=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'worker-command-crash-')),workspace=path.join(root,'workspace')
  const old=process.env.OCA_DATA_DIR;process.env.OCA_DATA_DIR=path.join(root,'data');fs.mkdirSync(workspace)
  let run:DesktopRun|undefined
  try{
    const bundle=path.join(root,'worker.cjs');await build({entryPoints:['electron/agent-worker.ts'],outfile:bundle,bundle:true,platform:'node',format:'cjs',packages:'external',banner:{js:`var require=require('node:module').createRequire(${JSON.stringify(path.join(process.cwd(),'package.json'))});`}})
    const ready=path.join(workspace,'ready'),late=path.join(workspace,'late'),child=path.join(workspace,'child.cjs'),parent=path.join(workspace,'parent.cjs')
    fs.writeFileSync(child,`const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},'BAD'),2000);setInterval(()=>{},1000);`)
    fs.writeFileSync(parent,`require('node:child_process').spawn(process.execPath,[${JSON.stringify(child)}],{stdio:'inherit'});setInterval(()=>{},1000);`)
    const command=`"${process.execPath}" "${parent}"`,fixture=path.join(root,'fixture.cjs')
    fs.writeFileSync(fixture,`globalThis.fetch=async(url,o)=>{const b=JSON.parse(o.body);if(url.endsWith('/tokenize'))return Response.json({tokens:Array(Math.ceil(b.content.length/4)).fill(1)});const name=${JSON.stringify(toolName)};if(name==='start_job'&&b.messages.some(m=>m.role==='tool'&&m.content?.includes('Started only')))return new Promise(()=>{});const tool=b.tools.some(t=>t.function.name===name)?{name,arguments:JSON.stringify({command:${JSON.stringify(command)},description:'Owned fixture'})}:{name:'discover_tools',arguments:JSON.stringify({tool_names:[name]})};return new Response('data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,id:'cmd',type:'function',function:tool}]},finish_reason:'tool_calls'}]})+'\\n\\ndata: [DONE]\\n\\n')};require(${JSON.stringify(bundle)});`)
    let resolve!:(value:string)=>void;const result=new Promise<string>(r=>{resolve=r});let released=false
    run={worker:null,resolve,approvals:new Set(),cancelRequested:false}
    startDesktopAgentWorker({workspace,sessionId:'crash-command'},run,{message:'Run a long command',workspace,session:{id:'crash-command',title:'Новый чат',messages:[],uiMessages:[],projectContextAdded:false,createdAt:0,updatedAt:0},config:{...load(),appLanguage:'en',customTools:[],generationMode:'instruct',maxIterations:3,webSearchProvider:'disabled',approvalForCommands:false},apiUrl:'http://fixture.invalid',ctxSize:65536},{workerPath:fixture,emit(){},addApproval(){},removeApproval(){},saveSession(){},notifyWorkspaceChanged(){},queryCtxSize:async()=>65536,release(){released=true}})
    // Disabling per-command prompts never authorizes arbitrary host code.
    await wait(()=>!!run?.pendingApprovalEvents?.size)
    const approval=[...run.pendingApprovalEvents!.values()][0]
    expect(approval).toMatchObject({name:toolName,args:{command,hostExecution:true}})
    expect(fs.existsSync(ready)).toBe(false)
    for (const handler of [...run.approvals]) handler(null,approval.approvalId,true)
    const end=Date.now()+8000;while(!fs.existsSync(ready)||!run.commandPids?.size){if(Date.now()>end)throw new Error('Command did not start');await new Promise(r=>setTimeout(r,10))}
    await run.worker!.terminate();expect(await result).toContain('exited unexpectedly');expect(released).toBe(true);expect(run.commandPids!.size).toBe(0)
    await new Promise(r=>setTimeout(r,2200));expect(fs.existsSync(late)).toBe(false)
  }finally{if(run?.timer)clearTimeout(run.timer);await run?.stop?.();if(old===undefined)delete process.env.OCA_DATA_DIR;else process.env.OCA_DATA_DIR=old;fs.rmSync(root,{recursive:true,force:true})}
},15000)
it('settles shutdown even if an exit cleanup callback fails',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'worker-cleanup-error-')),fixture=path.join(root,'exit.cjs')
  fs.writeFileSync(fixture,'process.exit(0)')
  let resolve!:(value:string)=>void;const result=new Promise<string>(r=>{resolve=r})
  const run:DesktopRun={worker:null,resolve,approvals:new Set(),cancelRequested:false}
  try{
    startDesktopAgentWorker({workspace:root,sessionId:'cleanup'},run,{}, {workerPath:fixture,emit(){},addApproval(){},removeApproval(){},saveSession(){},notifyWorkspaceChanged(){},queryCtxSize:async()=>65536,release(){throw new Error('fixture release failed')}})
    expect(await result).toContain('cleanup requires review');await run.stop!()
  }finally{if(run.timer)clearTimeout(run.timer);await run.worker?.terminate();fs.rmSync(root,{recursive:true,force:true})}
},5000)
it('routes browser capabilities through the production worker bridge and scopes replies to its run',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'worker-browser-')),ws=path.join(root,'workspace');fs.mkdirSync(ws)
 const previous=process.env.OCA_DATA_DIR;process.env.OCA_DATA_DIR=path.join(root,'data');let run:DesktopRun|undefined
 try{
  const bundle=path.join(root,'worker.cjs'),fixture=path.join(root,'fixture.cjs')
  await build({entryPoints:['electron/agent-worker.ts'],outfile:bundle,bundle:true,platform:'node',format:'cjs',packages:'external',banner:{js:`var require=require('node:module').createRequire(${JSON.stringify(path.join(process.cwd(),'package.json'))});`}})
  fs.writeFileSync(fixture,`let turn=0;globalThis.fetch=async(url,o)=>{const b=JSON.parse(o.body);if(url.endsWith('/tokenize'))return Response.json({tokens:Array(Math.ceil(b.content.length/4)).fill(1)});turn++;let delta;if(turn===1)delta={tool_calls:[{index:0,id:'discover',type:'function',function:{name:'discover_tools',arguments:JSON.stringify({tool_names:['browser_action']})}}]};else if(turn===2)delta={tool_calls:[{index:0,id:'browser',type:'function',function:{name:'browser_action',arguments:JSON.stringify({action:'open',url:'http://fixture.invalid/page'})}}]};else{if(!b.messages.some(m=>m.role==='tool'&&m.content?.includes('BROWSER_BRIDGE_NONCE')))throw new Error('Browser output did not reach model');delta={content:'Browser bridge checked'}};return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\\n\\ndata: [DONE]\\n\\n')};require(${JSON.stringify(bundle)});`)
  const events:any[]=[],requests:any[]=[];let resolve!:(value:string)=>void;const result=new Promise<string>(r=>resolve=r)
  run={worker:null,resolve,approvals:new Set(),cancelRequested:false}
  startDesktopAgentWorker({workspace:ws,sessionId:'browser-session'},run,{message:'Inspect the page',workspace:ws,session:{id:'browser-session',title:'Новый чат',messages:[],uiMessages:[],projectContextAdded:false,createdAt:0,updatedAt:0},config:{...load(),appLanguage:'en',customTools:[],generationMode:'instruct',maxIterations:5,webSearchProvider:'disabled'},apiUrl:'http://model.invalid',ctxSize:65536},{workerPath:fixture,emit:e=>events.push(e),addApproval(){},removeApproval(){},saveSession(){},notifyWorkspaceChanged(){},queryCtxSize:async()=>65536,release(){},browserAction:async args=>{requests.push(args);return JSON.stringify({text:'BROWSER_BRIDGE_NONCE',snapshot_id:'one',elements:[]})}})
  expect(await result).toContain('Browser bridge checked');expect(requests).toEqual([{action:'open',url:'http://fixture.invalid/page'}]);expect(events.every(e=>e.workspace===ws&&e.sessionId==='browser-session')).toBe(true)
 }finally{if(run?.timer)clearTimeout(run.timer);await run?.stop?.();if(previous===undefined)delete process.env.OCA_DATA_DIR;else process.env.OCA_DATA_DIR=previous;fs.rmSync(root,{recursive:true,force:true})}
},15000)

it('prepares native search via the production main/worker bridge and forwards installation progress',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'worker-search-')),ws=path.join(root,'workspace');fs.mkdirSync(ws)
 const previous=process.env.OCA_DATA_DIR;process.env.OCA_DATA_DIR=path.join(root,'data');let run:DesktopRun|undefined
 const {createServer}=await import('node:http')
 const server=createServer((_req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({results:[{title:'SEARCH_BRIDGE_NONCE',url:'https://example.invalid/fixture',content:'Independent transport fixture.'}]}))})
 try{
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${(server.address() as any).port}`
  const bundle=path.join(root,'worker.cjs'),fixture=path.join(root,'fixture.cjs')
  await build({entryPoints:['electron/agent-worker.ts'],outfile:bundle,bundle:true,platform:'node',format:'cjs',packages:'external',banner:{js:`var require=require('node:module').createRequire(${JSON.stringify(path.join(process.cwd(),'package.json'))});`}})
  fs.writeFileSync(fixture,`let turn=0;globalThis.fetch=async(url,o)=>{const b=JSON.parse(o.body);if(url.endsWith('/tokenize'))return Response.json({tokens:Array(Math.ceil(b.content.length/4)).fill(1)});let delta;if(turn++===0)delta={tool_calls:[{index:0,id:'search',type:'function',function:{name:'search_web',arguments:JSON.stringify({query:'controlled bridge fixture'})}}]};else{if(!b.messages.some(m=>m.role==='tool'&&m.content?.includes('SEARCH_BRIDGE_NONCE')))throw new Error('Search result missing');delta={content:'Native search bridge checked'}};return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]})+'\\n\\ndata: [DONE]\\n\\n')};require(${JSON.stringify(bundle)});`)
  const events:any[]=[];let resolve!:(value:string)=>void;const result=new Promise<string>(r=>resolve=r);let preparations=0
  run={worker:null,resolve,approvals:new Set(),cancelRequested:false}
  startDesktopAgentWorker({workspace:ws,sessionId:'search-session'},run,{message:'Search for the controlled fixture',workspace:ws,session:{id:'search-session',title:'Новый чат',messages:[],uiMessages:[],projectContextAdded:false,createdAt:0,updatedAt:0},config:{...load(),appLanguage:'en',customTools:[],generationMode:'instruct',maxIterations:3,webSearchProvider:'native-searxng'},apiUrl:'http://model.invalid',ctxSize:65536},{workerPath:fixture,emit:e=>events.push(e),addApproval(){},removeApproval(){},saveSession(){},notifyWorkspaceChanged(){},queryCtxSize:async()=>65536,release(){},ensureWebSearch:async progress=>{preparations++;progress('PRIVATE_PYTHON_PROGRESS');return {provider:'native-searxng',effectiveBaseUrl:url,ready:true,detail:'Ready'} as any}})
  expect(await result).toContain('Native search bridge checked');expect(preparations).toBe(1)
  expect(JSON.stringify(events)).toContain('PRIVATE_PYTHON_PROGRESS');expect(events.every(e=>e.workspace===ws&&e.sessionId==='search-session')).toBe(true)
 }finally{if(run?.timer)clearTimeout(run.timer);await run?.stop?.();await new Promise<void>(r=>server.close(()=>r()));if(previous===undefined)delete process.env.OCA_DATA_DIR;else process.env.OCA_DATA_DIR=previous;fs.rmSync(root,{recursive:true,force:true})}
},15000)
