import { afterEach, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const roots:string[]=[]
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true})})
function fixture(split='train',repaired=false) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'trajectory-curation-'));roots.push(root)
 const source=path.join(root,'source'),dir=path.join(source,'episode');fs.mkdirSync(dir,{recursive:true})
 const receipt={accepted:true,status:'completed',check:{passed:true},repaired}
 const call={id:'write',type:'function',function:{name:'write_file',arguments:{path:'result.json',content:'{"ok":true}'}}}
 const requests=[
  {finish:'tool_calls',messages:[{role:'user',content:'Save verified result.json'}],message:{role:'assistant',tool_calls:[call]}},
  {finish:'stop',messages:[{role:'user',content:'Save verified result.json'},{role:'assistant',tool_calls:[call]},{role:'tool',tool_call_id:'write',content:'Written'}],message:{role:'assistant',content:'Готово'}},
 ]
 fs.writeFileSync(path.join(source,'collection.json'),JSON.stringify({teacher:'teacher.gguf',fault:null,outcomes:[{id:'episode',family:'json',split,accepted:true}]}))
 fs.writeFileSync(path.join(dir,'trajectory.json'),JSON.stringify({receipt,provenance:{policy:'verified_trajectory_v3',captureIsolation:'request_scoped_v1'},requests}))
 fs.writeFileSync(path.join(dir,'case.json'),JSON.stringify({id:'episode',family:'json',split}))
 return {root,source,dir}
}
function curate(source:string,output:string,extra:string[]=[]) {
 return execFileSync(process.execPath,['scripts/distillation/curate.mjs','--source',source,'--output',output,...extra],{cwd:process.cwd(),encoding:'utf8'})
}
it('exports exact recorded targets with provenance and distinguishes turns from episodes',()=>{
 const f=fixture(),output=path.join(f.root,'out');curate(f.source,output)
 const rows=fs.readFileSync(path.join(output,'train.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l))
 expect(rows).toHaveLength(2)
 expect(rows[0]).toMatchObject({category:'clean_verified',provenance:{legacyCapture:false,oracleFeedback:false},messages:[{role:'user',content:'Save verified result.json'},{role:'assistant',tool_calls:[{id:'write'}]}]})
 expect(JSON.parse(fs.readFileSync(path.join(output,'curation.json'),'utf8')).counts).toMatchObject({train:2,selected_episodes:1})
})
it('never exports oracle-assisted validation even when the episode claims success',()=>{
 const f=fixture('validation',true),output=path.join(f.root,'out');curate(f.source,output,['--category','all'])
 expect(fs.existsSync(path.join(output,'validation.jsonl'))).toBe(false)
 expect(JSON.parse(fs.readFileSync(path.join(output,'episodes.jsonl'),'utf8')).quality.reasons).toContain('oracle_feedback_in_validation')
})
it('does not silently mix recovery or blind tasks into the clean training set',()=>{
 const f=fixture('train',true),output=path.join(f.root,'out');curate(f.source,output)
 expect(fs.existsSync(path.join(output,'train.jsonl'))).toBe(false)
 const blind=fixture('test')
 expect(()=>curate(blind.source,path.join(blind.root,'out'))).toThrow('Blind test trajectories')
})
