#!/usr/bin/env node
// Isolated real-server benchmark. Never installs binaries or changes desktop state.
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { once } from 'node:events'

const options = Object.fromEntries(process.argv.slice(2).reduce((a,v,i,all) => i%2 ? a : [...a,[v,all[i+1]]],[]))
if (process.argv.includes('--help')) {
  console.log('node scripts/benchmark-serving.mjs --manifest FILE --output DIR [--case NAME]\nRequires npm run build:engine. Manifest: {binary,model,cases:[{name,args,env,gpuIndices}]}. Owns only the test children; localhost:17864. GPU faults stop the suite. No installation or desktop configuration changes.')
  process.exit(0)
}
if (!options['--manifest'] || !options['--output'] || Object.keys(options).some(k=>!['--manifest','--output','--case'].includes(k))) throw new Error('Use --help')
const manifest=JSON.parse(fs.readFileSync(options['--manifest'],'utf8'))
const binary=path.resolve(manifest.binary), model=path.resolve(manifest.model), output=path.resolve(options['--output'])
if (!fs.statSync(binary).isFile() || !fs.statSync(model).isFile()) throw new Error('Binary/model missing')
const cases=manifest.cases.filter(c=>!options['--case'] || c.name===options['--case'])
if (!cases.length) throw new Error('No matching cases')
for(const c of cases){
  if (!/^[a-z0-9-]+$/.test(c.name) || !Array.isArray(c.args) || c.args.some(x=>typeof x!=='string') || c.args.some(x=>/^--?(?:model|m|host|port)(?:=|$)/.test(x))) throw new Error('Invalid case/endpoint override')
  if (Object.keys(c.env||{}).some(k=>!['CUDA_VISIBLE_DEVICES','GGML_CUDA_DISABLE_GRAPHS','GGML_CUDA_ENABLE_UNIFIED_MEMORY'].includes(k))) throw new Error('Unsupported benchmark environment')
  if ('GGML_CUDA_ENABLE_UNIFIED_MEMORY' in (c.env||{})) throw new Error('Managed-memory oversubscription is excluded from this benchmark')
  if (c.rowsPerHalf!==undefined && (!Number.isInteger(c.rowsPerHalf)||c.rowsPerHalf<1||c.rowsPerHalf>10000)) throw new Error('Invalid context workload size')
}
const require=createRequire(import.meta.url)
const {watchGpuSafety,classifyGpuFault}=require('../dist-headless/engine.cjs')
fs.mkdirSync(output,{recursive:true})
const url='http://127.0.0.1:17864'
try {const r=await fetch(url+'/health',{signal:AbortSignal.timeout(1000)});throw new Error('Test port already in use: '+r.status)} catch(e){if(!String(e).includes('fetch failed'))throw e}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const results=[]
let child=null,stopMonitor=()=>{},fatal=null
async function stop(){
  stopMonitor();stopMonitor=()=>{}
  if(child && child.exitCode===null && child.signalCode===null){
    const exited=once(child,'exit');child.kill('SIGTERM')
    const timer=setTimeout(()=>child?.kill('SIGKILL'),15000)
    await exited;clearTimeout(timer)
  }
  child=null
}
process.on('SIGINT',()=>{fatal='Interrupted';child?.kill('SIGTERM')})
process.on('SIGTERM',()=>{fatal='Terminated';child?.kill('SIGTERM')})
async function request(messages,label,extra={}){
  const started=performance.now();let firstTokenMs=null,content='',reasoning='',timings=null,usage=null,finishReason=null,toolCalls=[]
  const r=await fetch(url+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:'local',messages,stream:true,stream_options:{include_usage:true},temperature:0,top_p:1,top_k:1,min_p:0,seed:42,max_tokens:256,cache_prompt:true,reasoning_effort:'none',...extra}),signal:AbortSignal.timeout(300000)})
  if(!r.ok)throw new Error('HTTP '+r.status+': '+(await r.text()).slice(0,2000))
  let pending='';const decoder=new TextDecoder()
  function consume(line){
    if(!line.startsWith('data:'))return
    const data=line.slice(5).trim();if(!data||data==='[DONE]')return
    const value=JSON.parse(data),choice=value.choices?.[0],delta=choice?.delta
    timings=value.timings||timings;usage=value.usage||usage;finishReason=choice?.finish_reason||finishReason
    if(delta?.content||delta?.reasoning_content||delta?.tool_calls?.length)firstTokenMs??=performance.now()-started
    content+=delta?.content||'';reasoning+=delta?.reasoning_content||''
    for(const tc of delta?.tool_calls||[]){const i=tc.index??0;toolCalls[i]??={id:'',type:'function',function:{name:'',arguments:''}};if(tc.id)toolCalls[i].id=tc.id;toolCalls[i].function.name+=tc.function?.name||'';toolCalls[i].function.arguments+=tc.function?.arguments||''}
  }
  for await(const bytes of r.body){pending+=decoder.decode(bytes,{stream:true});const lines=pending.split('\n');pending=lines.pop()||'';for(const line of lines)consume(line.trim())}
  pending+=decoder.decode();if(pending.trim())consume(pending.trim())
  const result={label,firstTokenMs,elapsedMs:performance.now()-started,content,reasoning,toolCalls,finishReason,timings,usage}
  console.log(JSON.stringify({event:'request',...result,content:content.slice(0,160),reasoning:reasoning.slice(0,80)}))
  return result
}
try{
 for(const c of cases){
  if(fatal)throw new Error(fatal)
  const logFile=path.join(output,c.name+'.server.log'),log=fs.createWriteStream(logFile)
  const args=['--model',model,'--host','127.0.0.1','--port','17864',...c.args]
  const started=performance.now();const samples=[];let pending=''
  child=spawn(binary,args,{env:{...process.env,...c.env},stdio:['ignore','pipe','pipe']})
  child.on('error',e=>{fatal=e.message})
  for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{log.write(data);pending+=data.toString();const lines=pending.split('\n');pending=lines.pop()||'';for(const line of lines){const fault=classifyGpuFault(line);if(fault){fatal=fault+': '+line;child?.kill('SIGTERM')}}})
  stopMonitor=c.gpuIndices?.length ? watchGpuSafety({indices:c.gpuIndices,onSample:s=>{samples.push(s)},onFault:(kind,reason)=>{fatal=kind+': '+reason;child?.kill('SIGTERM')}}) : ()=>{}
  let healthy=false
  for(let i=0;i<240;i++){
   if(fatal)throw new Error(fatal)
   if(child.exitCode!==null||child.signalCode!==null)throw new Error('Server exited: '+child.exitCode+' '+child.signalCode)
   try{const r=await fetch(url+'/health',{signal:AbortSignal.timeout(1000)});if(r.ok){healthy=true;break}}catch{}
   await sleep(1000)
  }
  if(!healthy)throw new Error('Server startup timeout')
  const props=await(await fetch(url+'/props')).json()
  const result={name:c.name,args,env:c.env,startupMs:performance.now()-started,props,requests:[],samples,quality:{}}
  results.push(result)
  const facts=['BEGIN=amber-731','MIDDLE=indigo-482','END=cobalt-956']
  const rows=c.rowsPerHalf??400
  const context=[facts[0],...Array.from({length:rows},(_,i)=>`Record ${i}: local inference must preserve source provenance and use bounded device memory. Unrelated marker ${i*17}.`),facts[1],...Array.from({length:rows},(_,i)=>`Note ${i}: repeated evidence checks do not replace verified quotations. Unrelated marker ${i*19}.`),facts[2]].join('\n')
  const messages=[{role:'system',content:'Follow the user instructions. Answer without thinking. Do not invent facts.'},{role:'user',content:context+'\nReturn ONLY JSON with keys BEGIN, MIDDLE, END containing their exact marker values above.'}]
  for(const label of ['retrieval-initial','retrieval-repeated']){
   const r=await request(messages,label);result.requests.push(r)
   try{const obj=JSON.parse(r.content.replace(/^```(?:json)?\s*|\s*```$/g,''));result.quality[label]=obj.BEGIN==='amber-731'&&obj.MIDDLE==='indigo-482'&&obj.END==='cobalt-956'}catch{result.quality[label]=false}
  }
  const tool=await request([{role:'user',content:'Call read_file with path notes/source.txt. Do not answer in prose.'}],'tool-call',{tools:[{type:'function',function:{name:'read_file',description:'Read a local file',parameters:{type:'object',properties:{path:{type:'string'}},required:['path'],additionalProperties:false}}}],tool_choice:'required'})
  result.requests.push(tool)
  try{result.quality.toolCall=tool.toolCalls.length===1&&tool.toolCalls[0].function.name==='read_file'&&JSON.parse(tool.toolCalls[0].function.arguments).path==='notes/source.txt'}catch{result.quality.toolCall=false}
  result.requests.push(await request([{role:'user',content:'Write a detailed technical explanation of RAM and GPU placement for mixture-of-experts inference. Include tradeoffs and practical examples. Continue for at least 500 words.'}],'decode-256'))
  result.resident=process.platform==='win32' ? null : execFileSync('ps',['-o','rss=','-p',String(child.pid)],{encoding:'utf8'}).trim()
  fs.writeFileSync(path.join(output,c.name+'.json'),JSON.stringify(result,null,2))
  await stop();log.end();await sleep(1500)
  console.log(JSON.stringify({event:'case-complete',name:c.name,quality:result.quality,startupMs:result.startupMs}))
 }
} catch(e){fs.writeFileSync(path.join(output,'failure.json'),JSON.stringify({error:String(e),fatal},null,2));throw e}
finally{await stop();fs.writeFileSync(path.join(output,'results.json'),JSON.stringify({binary,model,limitations:'Synthetic retrieval/tool smoke tests are not a full research quality evaluation; resident RAM is process RSS, not OS page cache; initial cache state may be warm.',results},null,2))}
