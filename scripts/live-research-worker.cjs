// One desktop turn per process, just like reopening a session after a checkpoint.
const fs = require('node:fs')
const path = require('node:path')
const { Worker } = require('node:worker_threads')
const { randomUUID } = require('node:crypto')
const [resources, dir, stage, apiUrl, context] = process.argv.slice(2)
if (!process.versions.electron || !['out','approved','discussion'].includes(stage) ||
    !/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/.test(apiUrl)) throw Error('Run via eval:research with OCA_TEST_RESOURCES')
const ctxSize = Number(context)
const out = path.join(dir,stage)
fs.mkdirSync(out)
const read = file => fs.readFileSync(path.join(dir,file),'utf8')
const config = JSON.parse(read('cfg.json'))
const worker = new Worker(path.join(resources,'app.asar.unpacked/dist-electron/agent-worker.js'), {
  env:{...process.env,OCA_DATA_DIR:path.join(dir,'data'),OCA_PROMPTS_DIR:path.join(resources,'prompts')},
})
const start = Date.now(), toolCalls = []
const timeout = setTimeout(()=>{ worker.postMessage({type:'cancel'}); throw Error('Research worker timed out') },900000)
let done = false
worker.on('exit',code=>{ if (!done) throw Error('Unexpected worker exit '+code) })
worker.on('message', msg=>{
  if (msg.type==='query-ctx') worker.postMessage({type:'query-ctx-result',id:msg.id,ctxSize})
  if (['approval','browser-request','search-request','command-process'].includes(msg.type))
    throw Error('Unexpected desktop request: '+msg.type)
  if (msg.type==='emit') {
    const event=msg.event
    if (event.type==='tool_call') toolCalls.push(event)
    if (event.type!=='response'||event.done) fs.appendFileSync(path.join(out,'events.jsonl'),JSON.stringify(event)+'\n')
  }
  if (msg.type==='done') {
    done=true
    clearTimeout(timeout)
    const {session,result,error}=msg
    fs.writeFileSync(path.join(out,'session.json'),JSON.stringify(session))
    fs.writeFileSync(path.join(out,'result.json'),JSON.stringify({task:session.task,
      status:error?'error':session.task?.status,response:result,toolCalls,elapsedMs:Date.now()-start}))
    worker.terminate()
    if (error) throw Error(result)
  }
})
worker.postMessage({ type:'run',payload:{
  workspace:path.join(dir,'ws'), message:read(stage+'.txt'), apiUrl, ctxSize,
  config:{...config,approvalForFileOps:true,approvalForCommands:true,customTools:[],webSearchProvider:'disabled'},
  ...(stage==='out'?{session:{id:randomUUID(),title:'Research validation',messages:[],uiMessages:[],
    projectContextAdded:false,createdAt:Date.now(),updatedAt:Date.now()}}:
    {sessionPath:path.join(dir,stage==='approved'?'out':'approved','session.json')}),
}})
