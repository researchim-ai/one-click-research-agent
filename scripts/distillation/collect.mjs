// A small production-engine trajectory pilot. Does not publish or alter app settings.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { spawn, execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { sameJson, assistantFromSse, supervisedRequests, assessTrajectory, verifyDirectAnswer } from './data.mjs'
import { reviewRequest, reviewedAssistant, assistantSse } from './review.mjs'
import { captureScope } from './capture.mjs'
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..')
const flags=Object.fromEntries(process.argv.slice(2).reduce((a,v,i,all)=>i%2?a:[...a,[v.replace(/^--/,''),all[i+1]]],[]))
for(const key of ['output','binary','model'])if(!flags[key])throw Error('--'+key+' required')
if(!['none','train'].includes(flags['repair-feedback']??'none'))throw Error('--repair-feedback must be none or train')
const output=path.resolve(flags.output);fs.mkdirSync(output,{recursive:true});if(['collection.json','train.jsonl','validation.jsonl'].some(name=>fs.existsSync(path.join(output,name))))throw Error('Use a fresh output directory; previous trajectories are preserved')
process.env.OCA_DATA_DIR=path.join(output,'state');process.env.OCA_PROMPTS_DIR=path.join(repo,'prompts')
const bundle=path.join(output,'engine.cjs')
await build({entryPoints:[path.join(repo,'electron/headless.ts')],outfile:bundle,platform:'node',format:'cjs',bundle:true,packages:'external',banner:{js:`var require = require('node:module').createRequire(${JSON.stringify(path.join(repo,'package.json'))});`}})
const engine=createRequire(import.meta.url)(bundle)
flags.binary=path.resolve(flags.binary);flags.model=path.resolve(flags.model)
const gpu=Number(flags.gpu??1),port=Number(flags.port??17881),proxyPort=port+1,base=`http://127.0.0.1:${port}`
if(!Number.isInteger(gpu)||gpu<0||!Number.isInteger(port)||port<1024||port>65534)throw Error('Invalid GPU or port')
for(const candidate of [port,proxyPort])await new Promise((resolve,reject)=>{const probe=net.createServer();probe.once('error',reject);probe.listen(candidate,'127.0.0.1',()=>probe.close(resolve))})
const info=execFileSync('nvidia-smi',['-i',String(gpu),'--query-gpu=memory.free,temperature.gpu','--format=csv,noheader,nounits'],{encoding:'utf8'}).trim().split(',').map(Number)
if(info[0]<18000||info[1]>=78)throw Error('Insufficient cool, free GPU memory for teacher')
const context=Number(flags.ctx??16384)
const studentContext=Number(flags['student-context']??Math.min(context,16384))
if(!Number.isInteger(studentContext)||studentContext<=0)throw Error('Invalid student context budget')
engine.assertStableGpuLaunch('cuda',true,context,999)
const log=fs.openSync(path.join(output,'server.log'),'a')
let server,proxy,stopMonitor=()=>{},fault=null,activeController=null,closing=false,current=[],capturePhase='initial',activeCapture=null
const cancel=(kind,detail)=>{fault??={kind,detail};activeController?.abort();server?.kill('SIGTERM')}
process.once('SIGINT',()=>cancel('interrupted','SIGINT'));process.once('SIGTERM',()=>cancel('interrupted','SIGTERM'))
const timer=setTimeout(()=>cancel('deadline','Collector exceeded 25 minutes'),Number(flags.minutes??25)*60000)
let caseIndex=0
const cases=[]
// Split by operation family, not by random turns from the same trajectory.
for(let i=0;i<6;i++)cases.push({id:`train-settings-${i}`,split:'train',family:'json-settings',file:'settings.json',initial:{port:8000+i,debug:true,name:`app-${i}`,keep:{n:i}},expected:{port:9100+i,debug:false,name:`app-${i}`,keep:{n:i}},instruction:`В settings.json поставь port=${9100+i} и debug=false, остальные значения сохрани.`})
for(let i=0;i<4;i++)cases.push({id:`validation-inventory-${i}`,split:'validation',family:'json-inventory',file:'inventory.json',initial:{items:[{id:'a',stock:4+i},{id:'b',stock:8+i}],owner:'test'},expected:{items:[{id:'a',stock:4+i},{id:'b',stock:12+i}],owner:'test'},instruction:`В inventory.json измени stock только у товара с id=b на ${12+i}. Всё остальное сохрани.`})

if(flags.cases){cases.length=0;const suite=JSON.parse(fs.readFileSync(flags.cases,'utf8'));const splits=(flags.splits??'train,validation').split(',');cases.push(...suite.cases.filter(c=>splits.includes(c.split)))}
for(const c of cases)if(path.basename(c.id)!==c.id||!['train','validation','test'].includes(c.split))throw Error('Invalid case id/split')
const studentSource=flags['student-source']?path.resolve(flags['student-source']):null
const reviewUrl=flags['review-url']?new URL(flags['review-url']):null
if(reviewUrl&&(!['127.0.0.1','localhost','[::1]'].includes(reviewUrl.hostname)||reviewUrl.protocol!=='http:'))throw Error('Reviewer must be a local HTTP server')
if(reviewUrl&&(studentSource||cases.some(c=>c.split!=='train')))throw Error('Pre-execution review is training-only and cannot be combined with post-hoc continuation')
let studentCollection=null
if(studentSource){
 if(cases.some(c=>c.split!=='train'))throw Error('Student-state corrections are training-only; never use validation/blind tasks')
 if(cases.some(c=>!c.files))throw Error('Student-state corrections currently require coding fixtures with protected tests')
 studentCollection=JSON.parse(fs.readFileSync(path.join(studentSource,'collection.json'),'utf8'))
 if(studentCollection.fault)throw Error('Student rollout has an infrastructure fault')
 for(const c of cases){
  const outcome=studentCollection.outcomes.find(x=>x.id===c.id)
  if(!outcome||outcome.split!=='train')throw Error('Missing matching training rollout: '+c.id)
  if(!sameJson(JSON.parse(fs.readFileSync(path.join(studentSource,c.id,'case.json'),'utf8')),c))throw Error('Student fixture mismatch')
  const result=JSON.parse(fs.readFileSync(path.join(studentSource,c.id,'run/result.json'),'utf8'))
  if(String(result.response).includes('LLM request failed'))throw Error('Student inference failed; not a behavioral error to imitate')
 }
}
const sha256=value=>createHash('sha256').update(value).digest('hex')
const provenance={policy:'verified_trajectory_v3',teacher:flags.model,modelFile:{size:fs.statSync(flags.model).size,mtimeMs:fs.statSync(flags.model).mtimeMs},engineSha256:sha256(fs.readFileSync(bundle)),backendSha256:sha256(fs.readFileSync(flags.binary)),suiteSha256:sha256(JSON.stringify(cases)),seed:8122027,context,oracleFeedback:flags['repair-feedback']??'none',studentSource,studentModel:studentCollection?.teacher??null,reviewUrl:reviewUrl?.href??null}
provenance.studentContext=Math.min(context,studentContext)
provenance.collectorSha256=sha256(fs.readFileSync(fileURLToPath(import.meta.url)))
provenance.reviewCodeSha256=reviewUrl?sha256(fs.readFileSync(new URL('./review.mjs',import.meta.url))):null
provenance.captureCodeSha256=sha256(fs.readFileSync(new URL('./capture.mjs',import.meta.url)))
provenance.captureIsolation='request_scoped_v1';provenance.reviewProtocol=reviewUrl?'private_json_v2':null
fs.writeFileSync(path.join(output,'provenance.json'),JSON.stringify(provenance,null,2))
try{
 server=spawn(flags.binary,['--model',flags.model,'--host','127.0.0.1','--port',String(port),'--ctx-size',String(context),'--parallel','1','--jinja','--reasoning-budget','1024','--cache-type-k','q8_0','--cache-type-v','q8_0','--flash-attn','on','--n-gpu-layers','auto','--fit','on','--fit-target',String(flags.margin??4096),'--batch-size',String(flags.batch??512),'--ubatch-size',String(flags.ubatch??128),...(flags.lora?['--lora',path.resolve(flags.lora)]:[]),'--seed','8122027'],{cwd:path.dirname(path.resolve(flags.binary)),env:{...process.env,CUDA_VISIBLE_DEVICES:String(gpu),GGML_CUDA_DISABLE_GRAPHS:'1',LLAMA_ARG_CACHE_RAM:'512'},stdio:['ignore','pipe','pipe']})
 server.on('error',e=>cancel('spawn',e.message));for(const stream of [server.stdout,server.stderr])stream.on('data',b=>{fs.writeSync(log,b);const kind=engine.classifyGpuFault(b.toString());if(kind)cancel(kind,b.toString().slice(-800))})
 stopMonitor=engine.watchGpuSafety({indices:[gpu],onSample:s=>fs.appendFileSync(path.join(output,'gpu.jsonl'),JSON.stringify(s)+'\n'),onFault:cancel})
 let ready=false;for(let i=0;i<120&&!fault;i++){try{const r=await fetch(base+'/health',{signal:AbortSignal.timeout(1000)});if(r.ok){ready=true;break}}catch{}if(server.exitCode!==null)throw Error('Teacher exited');await new Promise(r=>setTimeout(r,1000))}if(!ready||fault)throw Error('Teacher failed startup: '+JSON.stringify(fault))
 if(flags.lora){const response=await fetch(base+'/lora-adapters');const adapters=await response.json();if(!adapters.some(x=>x.path===path.resolve(flags.lora)&&x.scale===1))throw Error('LoRA not active');fs.writeFileSync(path.join(output,'lora-applied.json'),JSON.stringify(adapters,null,2))}
 if(reviewUrl){const response=await fetch(new URL('/v1/models',reviewUrl),{signal:AbortSignal.timeout(10000)});if(!response.ok)throw Error('Reviewer metadata unavailable');provenance.reviewer=await response.json();fs.writeFileSync(path.join(output,'provenance.json'),JSON.stringify(provenance,null,2))}
 proxy=http.createServer(async(req,res)=>{
  const capture=activeCapture,client=new AbortController()
  res.once('close',()=>{if(!res.writableEnded)client.abort(new Error('Client disconnected'))})
  const signal=AbortSignal.any([AbortSignal.timeout(120000),client.signal,...(capture?[capture.signal]:[])])
  try{
   const chunks=[];for await(const chunk of req)chunks.push(chunk)
   const raw=Buffer.concat(chunks).toString(),body=raw?JSON.parse(raw):null
   const chat=req.url.includes('chat/completions')&&body?.stream,review=chat&&reviewUrl
   if(chat&&!capture?.active)throw Error('No active episode capture')
   const upstream=await fetch(base+req.url,{method:req.method,headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal})
   if(!review)res.writeHead(upstream.status,{'Content-Type':upstream.headers.get('content-type')??'application/json'})
   const responseChunks=[];for await(const bytes of upstream.body){responseChunks.push(Buffer.from(bytes));if(!review)res.write(bytes)}
   if(!review)res.end()
   const response=Buffer.concat(responseChunks).toString('utf8')
   if(chat){
    try{
     if(!upstream.ok)throw Error('Inference HTTP '+upstream.status)
     let assistant=assistantFromSse(response),mask_reasoning=false,reviewDecision=null
     if(review){
      const request=reviewRequest(body,assistant.message)
      const judged=await fetch(new URL('/v1/chat/completions',reviewUrl),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request),signal})
      if(!judged.ok)throw Error('Reviewer HTTP '+judged.status+': '+(await judged.text()).slice(0,300))
      const decision=reviewedAssistant(assistant.message,await judged.json(),body.tools??[])
      if(!capture.active||res.destroyed)throw Error('Episode ended during review')
      fs.appendFileSync(path.join(output,'private-reviews.jsonl'),JSON.stringify({case_id:capture.id,proposal:assistant,decision:decision.decision,reason:decision.privateReason,replacement:decision.decision==='replace'?decision.message:null})+'\n')
      assistant={message:decision.message,finish:decision.finish};mask_reasoning=decision.mask_reasoning;reviewDecision=decision.decision
     }
     const {messages,tools,...generation}=body
     capture.commit({messages,tools:tools??[],generation,phase:capture.phase,mask_reasoning,reviewDecision,...assistant})
     if(review){res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(assistantSse(assistant.message,assistant.finish))}
    }catch(e){
     // Keep the exact failed request/response for diagnosis. Invalid records
     // remain excluded from SFT; a later successful completion cannot erase it.
     capture.commit({invalid:String(e),phase:capture.phase,messages:body.messages,tools:body.tools??[],generation:Object.fromEntries(Object.entries(body).filter(([key])=>!['messages','tools'].includes(key))),rawResponse:response,httpStatus:upstream.status})
     if(review)throw e
    }
   }
  }catch(e){if(!res.destroyed&&!res.writableEnded){if(!res.headersSent)res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:String(e)}))}}
 })
 await new Promise(r=>proxy.listen(proxyPort,'127.0.0.1',r))
 const outcomes=[]
 for(const c of cases){
  if(fault)throw Error(JSON.stringify(fault))
  if(studentSource&&studentCollection.outcomes.find(x=>x.id===c.id).accepted){console.log(JSON.stringify({id:c.id,skipped:'student_already_succeeded'}));continue}
  const dir=path.join(output,c.id),workspace=studentSource?path.join(studentSource,c.id,'workspace'):path.join(dir,'workspace');fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(workspace,{recursive:true})
  const files=c.files??{[c.file]:JSON.stringify(c.initial,null,2)+'\n'}
  for(const [name,text] of Object.entries(studentSource?{}:files)){
    const target=path.resolve(workspace,name),relative=path.relative(workspace,target)
    if(relative.startsWith('..')||path.isAbsolute(relative))throw Error('Fixture outside workspace')
    fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,text)
  }
  fs.writeFileSync(path.join(dir,'case.json'),JSON.stringify(c,null,2));current=[];capturePhase='initial'
  if(studentSource){
   for(const name of ['test_public.py','.agent/project.json'])if(fs.readFileSync(path.join(workspace,name),'utf8')!==c.files[name])throw Error('Student modified protected fixture')
   fs.cpSync(workspace,path.join(dir,'before-teacher'),{recursive:true})
   const prior=JSON.parse(fs.readFileSync(path.join(studentSource,c.id,'trajectory.json'),'utf8'))
   current=prior.requests.map(r=>({...r,phase:'student'}));capturePhase='teacher_correction'
   fs.writeFileSync(path.join(dir,'student-session.json'),fs.readFileSync(path.join(studentSource,c.id,'run/session.json')))
  }
  const caseTimeout=Number(flags['case-timeout']??(c.files?240000:120000))
  if(!Number.isInteger(caseTimeout)||caseTimeout<10000||caseTimeout>900000)throw Error('Invalid case timeout')
  const options={workspace,message:c.instruction+(c.files?'':' Сначала прочитай файл. Объяви критерий приёмки через update_task, внеси изменение и проверь JSON и нужные значения через verify_task. Не запускай команды. Отвечай кратко по-русски.'),apiUrl:`http://127.0.0.1:${proxyPort}`,outputDir:path.join(dir,'run'),timeoutMs:caseTimeout,protocol:'general',allowFileWrites:true,allowCommands:false,allowProjectCommands:!!c.files,config:{maxIterations:c.files?24:12,lastQuant:'9B-UD-Q3_K_XL',generationMode:'thinking',appLanguage:'ru',phaseToolLoadouts:true,selectedPreset:'universal'}}
  if(c.kind==='direct-answer'){options.message=c.instruction;options.allowFileWrites=false;options.allowProjectCommands=false}
  options.contextLimit=studentContext
  if(studentSource){options.sessionPath=path.join(dir,'student-session.json');options.message='Продолжи исходную задачу из текущего состояния. Проверь фактические файлы и ошибки, обнови план через update_task, исправь оставшиеся проблемы, выполни реальные тесты и verify_task. Не считай прежние заявления о готовности доказательством выполнения. Скрытых тестов и готового решения у тебя нет.'}
  activeCapture=captureScope(c.id,capturePhase,current);current=activeCapture.requests
  let result
  try{result=await engine.runHeadless(options)}finally{activeCapture.close()}
  function verify(){
    if(c.kind==='direct-answer')return verifyDirectAnswer(c,result)
    if(!c.files){let actual;try{actual=JSON.parse(fs.readFileSync(path.join(workspace,c.file),'utf8'))}catch{};return {passed:sameJson(actual,c.expected),actual,expected:c.expected}}
    const proc=spawnSync('python3',[path.join(repo,'scripts/distillation/verify_case.py'),'--workspace',workspace,'--case',path.join(dir,'case.json')],{cwd:workspace,encoding:'utf8',timeout:15000,env:{...process.env,CUDA_VISIBLE_DEVICES:''},maxBuffer:2*1024*1024})
    let report;try{report=JSON.parse(proc.stdout)}catch{report={error:String(proc.stderr||proc.error||proc.stdout).slice(-2000)}}
    return {passed:proc.status===0,report}
  }
  let check=verify();let repaired=false
  fs.writeFileSync(path.join(dir,'initial-trajectory.json'),JSON.stringify({result,check,requests:current},null,2))
  // Development trajectories may use counterexamples. Blind tests never do.
  if(c.files&&!check.passed&&c.split==='train'&&flags['repair-feedback']==='train'&&!fault){
    repaired=true;const initialRequests=current;capturePhase='repair';activeCapture=captureScope(c.id,capturePhase);current=activeCapture.requests
    try{result=await engine.runHeadless({...options,sessionPath:path.join(dir,'run/session.json'),outputDir:path.join(dir,'repair'),message:'Продолжи исправление задачи. Независимая проверка обнаружила нарушение: '+JSON.stringify(check.report)+'. Вернись к исходным требованиям, исправь реализацию и добавь регрессионные тесты, не меняя защищённые файлы. Заверши реальные проверки через verify_task.'})}finally{activeCapture.close()}
    check=verify()
    current=[...initialRequests,...current]
  }
  const accepted=result.status==='completed'&&check.passed&&!current.some(x=>x.invalid)
  const receipt={id:c.id,family:c.family,split:c.split,status:result.status,accepted,check,requests:current.length,repaired,...(!c.files?{actual:check.actual,expected:check.expected}:{})}
  const quality=assessTrajectory(current,receipt,{coding:!!c.files&&c.kind!=='direct-answer',fault})
  receipt.quality=quality
  fs.writeFileSync(path.join(dir,'trajectory.json'),JSON.stringify({receipt,provenance,requests:current},null,2))
  // Keep full raw histories even when rejected. The independent result and the
  // trajectory policy are separate; an eventual success does not bless all steps.
  if(accepted&&quality.eligible)for(const request of supervisedRequests(current))fs.appendFileSync(path.join(output,c.split+'.jsonl'),JSON.stringify({episode_id:c.id,family:c.family,split:c.split,category:quality.category,mask_reasoning:!!request.mask_reasoning,provenance:{...provenance,caseSha256:sha256(JSON.stringify(c)),phase:request.phase,reviewDecision:request.reviewDecision??null,oracleFeedback:repaired},messages:[...request.messages,request.message],tools:request.tools})+'\n')
 outcomes.push(receipt);fs.writeFileSync(path.join(output,'collection.json'),JSON.stringify({teacher:flags.model,outcomes,fault},null,2));console.log(JSON.stringify(receipt));caseIndex++
 }
}finally{
 closing=true;activeCapture?.close();clearTimeout(timer);stopMonitor();if(proxy){proxy.closeAllConnections();await new Promise(r=>proxy.close(r))};if(server&&server.exitCode===null){server.kill('SIGTERM');await Promise.race([new Promise(r=>server.once('exit',r)),new Promise(r=>setTimeout(r,3000))]);if(server.exitCode===null)server.kill('SIGKILL')}fs.closeSync(log);console.log('Teacher stopped')
}
