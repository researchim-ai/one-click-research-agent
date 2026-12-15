import { it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { cases, grade } from '../scripts/benchmark/cases.mjs'
import { metrics, summarize } from '../scripts/benchmark/metrics.mjs'

it('has ten distinct tasks per family and rejects empty or failed runs',()=>{
  expect(new Set(cases.map(c=>c.id)).size).toBe(50)
  expect(new Set(cases.map(c=>c.hash)).size).toBe(50)
  for(const group of ['code','research','documents','experiments','recovery']){
    expect(cases.filter(c=>c.group===group)).toHaveLength(10)
  }
  for(const c of cases) {
    expect(grade(c,{status:'completed'},c.files).passed,c.id).toBe(false)
    expect(grade(c,{status:'failed',response:JSON.stringify(c.answer)},c.files).passed,c.id).toBe(false)
  }
})

it('validates measurements against the actual fixed programs, rejecting missing trial receipts',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'oca-experiments-'))
  try{
    for(const c of cases.filter(c=>c.group==='experiments')){
      for(const file of ['data.json','trial.cjs'])fs.writeFileSync(path.join(root,file),c.files[file])
      const quote=execFileSync(process.execPath,['trial.cjs'],{cwd:root,timeout:5000,encoding:'utf8'}).trim()
      expect(JSON.parse(quote)).toEqual(c.answer)
      const result={status:'completed',toolCalls:c.reads.map(path=>({name:'read_file',args:{path}})),
        toolResults:c.reads.map(()=>({name:'read_file',result:'read'})),task:{experiments:[{id:'one',criterionId:'a',
          outcome:c.answer.candidate>c.answer.baseline?'supported':'refuted',
          measurement:{leftValue:c.answer.candidate,rightValue:c.answer.baseline,operator:'>',observationId:'obs'},
          evidence:[{observation:{id:'obs',ok:true,tool:'execute_command',command:{command:c.command}},quote:'Exit code: 0\n'+quote}]}],
          checks:[{passed:true,check:{kind:'experiment_concluded',experiment_id:'one',criterion_id:'a'}}]}}
      expect(grade(c,result,c.files).passed).toBe(true)
      result.task.experiments[0].evidence[0].observation.ok=false
      expect(grade(c,result,c.files).passed).toBe(false)
    }
  }finally{fs.rmSync(root,{recursive:true,force:true})}
},20000)

it('requires full research coverage, precise structured output and unmodified input files',()=>{
 const c=cases.find(c=>c.id==='research-01')
 const result={status:'completed',toolCalls:c.reads.map(path=>({name:'read_file',args:{path}})),
  toolResults:c.reads.map(()=>({name:'read_file',result:'read'})),response:JSON.stringify(c.answer)}
 expect(grade(c,result,c.files).passed).toBe(true)
 expect(grade(c,{...result,response:result.response+' extra'},c.files).passed).toBe(false)
 expect(grade(c,result,{...c.files,[c.reads[0]]:'altered'}).passed).toBe(false)
 result.toolResults[1].result='Error: failed'
 expect(grade(c,result,c.files).passed).toBe(false)
})

it('separates cached and fresh tokens and reports unavailable telemetry as unknown',()=>{
 const log='[INFERENCE] '+JSON.stringify({usage:{prompt_tokens:120,completion_tokens:10},timings:{prompt_n:20,cache_n:100}})
 const call={name:'read_file',args:{path:'one'}}
 const values=metrics({elapsedMs:50,toolCalls:[call,call]},log)
 expect(values).toMatchObject({requests:1,repeats:1,promptTokens:120,cachedTokens:100,freshTokens:20,generatedTokens:10})
 expect(summarize([{...values,passed:true},metrics({elapsedMs:100},'')])).toMatchObject({count:2,passed:1,medianMs:75,p95Ms:100,promptTokens:null})
 expect(summarize([]).medianMs).toBeNull()
})

it('audits stored task data separately and escapes labels in the offline report',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'oca-offline-'))
  try {
    const item=cases.find(c=>c.id==='code-01')
    const key=item.id+'-1'
    const base=path.join(dir,key), ws=path.join(base,'workspace')
    fs.mkdirSync(ws,{recursive:true})
    for(const [name,value] of Object.entries(item.files))fs.writeFileSync(path.join(ws,name),String(value))
    fs.writeFileSync(path.join(ws,item.write),item.answer)
    const result={status:'completed',toolCalls:['edit_file','read_file'].map(name=>({name,args:{path:item.write}})),
      toolResults:[{name:'edit_file',result:'OK'},{name:'read_file',result:item.answer}]}
    expect(grade(item,{...result,toolCalls:result.toolCalls.slice(0,1)},{...item.files,[item.write]:item.answer}).passed).toBe(false)
    fs.writeFileSync(path.join(base,'result.json'),JSON.stringify(result))
    const row={key,id:item.id,group:item.group,hash:item.hash,passed:false,elapsedMs:1000}
    const input=JSON.stringify({profile:{quant:'<bad>',model:'</p><script>1</script>'},rows:[row],planned:1,complete:true})
    const original=path.join(dir,'results.json')
    fs.writeFileSync(original,input)
    execFileSync(process.execPath,['scripts/benchmark/audit.mjs',dir],{timeout:5000})
    const output=path.join(dir,'audited.json')
    expect(JSON.parse(fs.readFileSync(output,'utf8')).rows[0]).toMatchObject({passed:true,originalPassed:false})
    expect(fs.readFileSync(original,'utf8')).toBe(input)
    const page=execFileSync(process.execPath,['scripts/benchmark/report.mjs',output],{encoding:'utf8',timeout:5000})
    expect(page).toContain('&lt;bad&gt;')
    expect(page).not.toContain('<script>')
    expect(page).toContain(key)
  } finally { fs.rmSync(dir,{recursive:true,force:true}) }
},15000)
