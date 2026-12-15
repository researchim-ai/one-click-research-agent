import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { cases, grade } from './cases.mjs'
import { metrics, summarize } from './metrics.mjs'

const {values:o}=parseArgs({options:Object.fromEntries(['api','output','quant','ctx','timeout','cases','group','child','compare','repeat'].map(k=>[k,{type:'string'}]).concat(['ssd','list','help','resume'].map(k=>[k,{type:'boolean'}])))})
if(o.help || o.list){
  console.log('npm run bench:agent -- --api http://127.0.0.1:7863 --quant 4-UD-Q3_K_XL --output DIR [--ssd] [--ctx 131072] [--timeout 600000] [--repeat 1] [--group research | --cases code-01,documents-01] [--resume] [--compare previous/results.json]')
  if(o.list)for(const item of cases)console.log(item.id,item.prompt.split('\n').at(-1))
  process.exit(0)
}
if(!o.api||!o.output||!o.quant)throw Error('Required: --api --output --quant. See --help')
const url=new URL(o.api)
if(url.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.pathname!=='/'||url.username||url.password||url.search||url.hash)throw Error('Expected local llama-server origin')
const ctx=Number(o.ctx??131072),timeout=Number(o.timeout??600000),repeat=Number(o.repeat??1)
if(!Number.isInteger(timeout)||timeout<1000||timeout>3600000||!Number.isInteger(ctx)||ctx<4096||!Number.isInteger(repeat)||repeat<1||repeat>100)throw Error('Invalid timeout, context or repeat')
const root=path.resolve(o.output)
const bundle=path.join(root,'engine.cjs')
const selection=o.cases?.split(',')??cases.filter(c=>!o.group||c.group===o.group).map(c=>c.id)
if(!selection.length||new Set(selection).size!==selection.length||selection.some(id=>!cases.some(c=>c.id===id))||o.cases&&o.group)throw Error('Unknown or duplicate case/group')
const jobs=Array.from({length:repeat},(_,n)=>selection.map(id=>({item:cases.find(c=>c.id===id),key:id+'-'+(n+1)}))).flat()
if(o.child){
  const {item,key}=jobs.find(j=>j.key===o.child)
  const dir=path.join(root,key),workspace=path.join(dir,'workspace')
  fs.mkdirSync(dir)
  for(const [name,content] of Object.entries(item.files)){
    const file=path.join(workspace,name)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,content,{flag:'wx'})
  }
  process.env.OCA_DATA_DIR=path.join(dir,'state')
  process.env.OCA_PROMPTS_DIR=path.resolve('prompts')
  const engine=createRequire(import.meta.url)(bundle)
  const read=p=>{try{return fs.readFileSync(path.join(workspace,p),'utf8')}catch{return null}}
  const result=await engine.runHeadless({workspace,message:item.prompt,apiUrl:url.origin,outputDir:dir,timeoutMs:timeout,contextLimit:ctx,protocol:'general',
    config:{appLanguage:'ru',lastQuant:o.quant,diskBackedInference:!!o.ssd,phaseToolLoadouts:true,selectedPreset:'universal',generationMode:'instruct',maxIterations:20},
    approvalGuidance:item.command?'Only '+item.command+' in workspace root is authorized, no file writes.':item.write?'Only write_file/edit_file on '+item.write+' authorized, no commands.':'Read only. No shell.',
    approvalPolicy(name,args){
      if(item.write&&['write_file','edit_file'].includes(name))return path.resolve(workspace,args.path)===path.join(workspace,item.write)
      return !!item.command && name===(item.job?'start_job':'execute_command') && args.command===item.command &&
        path.resolve(workspace,args.working_directory||'.')===workspace && Object.entries(item.files).every(([p,v])=>read(p)===v)
    }})
  const files=Object.fromEntries([...Object.keys(item.files),...(item.write?[item.write]:[])].map(p=>[p,read(p)]))
  const row={key,id:item.id,group:item.group,hash:item.hash,status:result.status,context:result.ctxSize,
    ...grade(item,result,files),...metrics(result,read('../state/agent-debug.log')??'')}
  fs.writeFileSync(path.join(dir,'score.json'),JSON.stringify(row,null,2))
  process.exit(0)
}
const response=await fetch(url.origin+'/props',{signal:AbortSignal.timeout(10000),redirect:'error'})
if(!response.ok)throw Error('Local server /props returned HTTP '+response.status)
const props=await response.json()
const profile={model:path.basename(props.model_path??props.model_alias??'unknown'),quant:o.quant,ssd:!!o.ssd,ctx,serverContext:props.default_generation_settings?.n_ctx??props.n_ctx,repeat}
const reportFile=path.join(root,'results.json')
const previous=o.compare?JSON.parse(fs.readFileSync(o.compare,'utf8')).rows:[]
// Pin the generated engine, prompts and scoring code so resume cannot silently
// mix different engines or grading rules. Build into a fresh staging directory.
fs.mkdirSync(root,{recursive:true})
if(!o.resume && fs.readdirSync(root).length)throw Error('Use an empty output directory or --resume')
const stage=fs.mkdtempSync(path.join(root,'.build-'))
const staged=path.join(stage,'engine.cjs')
process.env.OCA_ENGINE_BUNDLE_PATH=staged
await import('../build-headless.mjs')
const hash=createHash('sha256')
for(const file of [staged,'scripts/benchmark/cases.mjs','scripts/benchmark/metrics.mjs','scripts/benchmark/run.mjs',
  ...fs.readdirSync('prompts').filter(p=>p.endsWith('.md')).sort().map(p=>path.join('prompts',p))]) hash.update(fs.readFileSync(file))
const manifest={profile,timeout,engine:hash.digest('hex'),cases:jobs.map(j=>[j.key,j.item.hash])}
if(o.resume){
  if(JSON.stringify(JSON.parse(fs.readFileSync(path.join(root,'manifest.json'),'utf8')))!==JSON.stringify(manifest))
    throw Error('Cannot resume with different engine, prompts, timeout, profile or task set')
}else fs.writeFileSync(path.join(root,'manifest.json'),JSON.stringify(manifest,null,2))
fs.renameSync(staged,bundle)
fs.renameSync(staged+'.map',bundle+'.map')
fs.rmdirSync(stage)
const rows=[]
for(const {item,key} of jobs){
  const dir=path.join(root,key),score=path.join(dir,'score.json')
  if(!fs.existsSync(score)){
    if(fs.existsSync(dir))fs.renameSync(dir,dir+'-interrupted-'+Date.now())
    const started=Date.now()
    const child=spawn(process.execPath,[fileURLToPath(import.meta.url),...process.argv.slice(2),'--child',key],{stdio:'inherit'})
    const timer=setTimeout(()=>child.kill('SIGKILL'),timeout+30000)
    const code=await new Promise((resolve,reject)=>{child.on('close',resolve);child.on('error',reject)})
    clearTimeout(timer)
    if(code!==0||!fs.existsSync(score)){
      fs.mkdirSync(dir,{recursive:true})
      fs.writeFileSync(score,JSON.stringify({key,id:item.id,group:item.group,hash:item.hash,passed:false,status:code===null?'timeout':'engine_error',elapsedMs:Date.now()-started}))
    }
  }
  const row=JSON.parse(fs.readFileSync(score))
  if(row.key!==key||row.hash!==item.hash)throw Error('Incompatible score '+key)
  rows.push(row)
  const groups=Object.fromEntries([...new Set(rows.map(r=>r.group))].map(group=>[group,summarize(rows.filter(r=>r.group===group))]))
  const paired=rows.flatMap(r=>{
    const ref=previous.find(p=>p.key===r.key&&p.hash===r.hash)
    return ref?[{key:r.key,before:ref.passed,after:r.passed,deltaMs:r.passed&&ref.passed?r.elapsedMs-ref.elapsedMs:null}]:[]
  })
  const report={profile,engine:manifest.engine,planned:jobs.length,complete:rows.length===jobs.length,total:summarize(rows),groups,paired,rows}
  fs.writeFileSync(reportFile+'.tmp',JSON.stringify(report,null,2))
  fs.renameSync(reportFile+'.tmp',reportFile)
  console.log(key,row.status,row.passed?'PASS':'FAIL',row.elapsedMs+'ms',row.requests,JSON.stringify(row.checks))
  if(row.status==='engine_error'||row.status==='failed' && !row.requests)break
}
if(rows.length!==jobs.length||rows.some(r=>!r.passed))process.exitCode=1
