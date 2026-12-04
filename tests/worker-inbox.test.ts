import { it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'
import { load } from '../electron/config'
import { inspectAgentJournal, releaseExitedWorkerJournals } from '../electron/durable-run'

it('acknowledges durable steering/follow-up through the production worker protocol', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-inbox-')), ws = path.join(dir, 'workspace')
  const previous = process.env.OCA_DATA_DIR
  process.env.OCA_DATA_DIR = path.join(dir, 'app-data')
  fs.mkdirSync(ws); fs.writeFileSync(path.join(ws, 'input.txt'), 'WORKER_NONCE')
  const bundle = path.join(dir, 'worker.cjs')
  let worker: Worker | undefined
  try {
    await build({ entryPoints: ['electron/agent-worker.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs',
      packages: 'external', banner: { js: `var require = require('node:module').createRequire(${JSON.stringify(path.join(process.cwd(), 'package.json'))});` } })
    const code = `const {parentPort}=require('node:worker_threads');let release,turn=0;
      const ready=new Promise(r=>release=r);parentPort.on('message',m=>{if(m.type==='fixture-release')release()});
      globalThis.fetch=async(url,options)=>{
        const body=JSON.parse(options.body);
        if(url.endsWith('/tokenize'))return Response.json({tokens:Array(Math.ceil(body.content.length/4)).fill(1)});
        const response=(delta,finish='stop')=>new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:finish}]})+'\\n\\ndata: [DONE]\\n\\n');
        if(turn++===0){parentPort.postMessage({type:'fixture-ready'});await ready;return response({tool_calls:[{index:0,id:'read',type:'function',function:{name:'read_file',arguments:'{"path":"input.txt"}'}}]},'tool_calls')}
        const texts=body.messages.map(m=>m.content);
        if(turn===2){if(!texts.includes('STEER_WORKER')||texts.includes('FOLLOW_WORKER'))throw new Error('Queue order wrong');return response({content:'First complete'})}
        if(!texts.includes('FOLLOW_WORKER'))throw new Error('Follow-up missing');return response({content:'Worker queues complete'});
      };require(${JSON.stringify(bundle)});`
    worker = new Worker(code, { eval: true, env: { ...process.env, OCA_PROMPTS_DIR: path.join(process.cwd(), 'prompts') } })
    const messages: any[] = [], waiters: { predicate: (m: any) => boolean; resolve: (m: any) => void }[] = []
    worker.on('message', message => {
      messages.push(message)
      if (message.type === 'query-ctx') worker!.postMessage({type:'query-ctx-result',id:message.id,ctxSize:65536})
      for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].predicate(message)) waiters.splice(i, 1)[0].resolve(message)
    })
    const wait = (predicate: (m: any) => boolean) => {
      const found = messages.find(predicate)
      return found ? Promise.resolve(found) : new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Worker message timeout: '+JSON.stringify(messages.slice(-5)))), 8000)
        waiters.push({ predicate, resolve: m => { clearTimeout(timer); resolve(m) } })
      })
    }
    const session = { id: 'worker-session', title: 'Новый чат', messages: [], uiMessages: [], projectContextAdded: false, createdAt: 0, updatedAt: 0 }
    worker.postMessage({ type: 'run', payload: { message: 'Read input.txt', workspace: ws, session,
      config: { ...load(), appLanguage: 'en', customTools: [], systemPrompt: 'Use tools accurately.', generationMode: 'instruct', maxIterations: 6, webSearchProvider: 'disabled' },
      apiUrl: 'http://worker.invalid', ctxSize: 65536 } })
    await wait(m => m.type === 'fixture-ready')
    for (const [requestId, mode, text, id] of [['1', 'steer', 'STEER_WORKER', 'steer'], ['2', 'followup', 'FOLLOW_WORKER', 'follow'], ['3', 'followup', 'FOLLOW_WORKER', 'follow']]) {
      worker.postMessage({ type: 'enqueue', workspace: ws, sessionId: session.id, requestId, mode, text, id })
      expect((await wait(m => m.type === 'queue-ack' && m.requestId === requestId)).error).toBeUndefined()
    }
    worker.postMessage({ type: 'enqueue', workspace: ws + '-wrong', sessionId: session.id, requestId: 'wrong', mode: 'steer', text: 'BAD_TARGET', id: 'wrong' })
    expect((await wait(m => m.type === 'queue-ack' && m.requestId === 'wrong')).error).toContain('another conversation')
    worker.postMessage({ type: 'fixture-release' })
    const done = await wait(m => m.type === 'done')
    expect(done.error, done.result).toBeUndefined(); expect(done.result).toBe('Worker queues complete')
    expect(done.session.task).toMatchObject({ objective: 'FOLLOW_WORKER', status: 'completed', protocol: 'general' })
    expect(done.session.taskHistory[0]).toMatchObject({ objective: 'Read input.txt', status: 'completed', directions: ['STEER_WORKER'] })
    expect(inspectAgentJournal(ws, session.id)).toMatchObject({ active: null, inbox: [], acceptedInputIds: ['steer', 'follow'] })
  } finally {
    if (worker) { const id = worker.threadId; await worker.terminate(); releaseExitedWorkerJournals(id) }
    if (previous === undefined) delete process.env.OCA_DATA_DIR; else process.env.OCA_DATA_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
}, 15000)
