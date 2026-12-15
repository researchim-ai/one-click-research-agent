import { it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { readData } from '../electron/read-data'
import { PatchStore } from '../electron/structured-patch'
import { ManagedJobs } from '../electron/managed-jobs'
import { workspaceFile, textHash } from '../electron/workspace-files'
import { projectKnowledge } from '../electron/project-knowledge'
import { beginTask, addTaskObservation } from '../electron/task-state'
import { withProjectToolPolicy, withProjectToolPermit, projectToolError } from '../electron/project-tool-policy'
const workspace=()=>fs.mkdtempSync(path.join(os.tmpdir(),'capabilities-'))
const cmd=(file:string)=>`"${process.execPath}" "${file}"`
it('reads actual CSV/JSONL records and a bounded tail, preserving parse errors and sampling limits',()=>{
 const ws=workspace();try{
  fs.writeFileSync(path.join(ws,'data.csv'),'name,score,note\r\n"Doe, Jane",3,"two\nlines"\r\nBob,4,"a ""quote"""\r\n')
  const csv=JSON.parse(readData(ws,{path:'data.csv',format:'csv',limit:10}));expect(csv.completeScan).toBe(true);expect(csv.rows).toEqual([{name:'Doe, Jane',score:'3',note:'two\nlines'},{name:'Bob',score:'4',note:'a "quote"'}])
  fs.writeFileSync(path.join(ws,'data.jsonl'),'\uFEFF{"id":1,"other":2}\nBAD\n{"id":3}\n')
  const json=JSON.parse(readData(ws,{path:'data.jsonl',format:'jsonl',columns:['id'],limit:2}));expect(json.rows).toEqual([{id:1},{parseError:'Invalid JSON',raw:'BAD'}]);expect(json.completeScan).toBe(false)
  fs.writeFileSync(path.join(ws,'long.log'),'ignored\n'.repeat(200000)+'LAST_ONE\nLAST_TWO\n')
  const tail=JSON.parse(readData(ws,{path:'long.log',tail:true,limit:2}));expect(tail.lines).toEqual(['LAST_ONE','LAST_TWO']);expect(tail.limitedWindow).toBe(true);expect(tail.searchedLastBytes).toBeLessThanOrEqual(1048576)
  expect(()=>readData(ws,{path:'long.log',tail:true,offset:2})).toThrow('tail')
  expect(()=>readData(ws,{path:'../outside'})).toThrow('outside workspace')
 }finally{fs.rmSync(ws,{recursive:true,force:true})}
})
it('bounds large record output without returning broken JSON',()=>{
 const ws=workspace();try{
  fs.writeFileSync(path.join(ws,'large.jsonl'),(JSON.stringify({value:'x'.repeat(11000)})+'\n').repeat(30))
  const raw=readData(ws,{path:'large.jsonl',format:'jsonl',limit:1000}),data=JSON.parse(raw);expect(data.scanLimited).toBe(true);expect(raw.length).toBeLessThan(100000);expect(data.rows[0].truncated).toBe(true)
 }finally{fs.rmSync(ws,{recursive:true,force:true})}
})
it('previews the complete edit batch, refuses stale files without partial writes, preserves mode and guards restore',()=>{
 const ws=workspace();try{
  fs.writeFileSync(path.join(ws,'a.txt'),'ONE');fs.writeFileSync(path.join(ws,'b.txt'),'TWO');fs.chmodSync(path.join(ws,'a.txt'),0o755)
  const store=new PatchStore(ws,()=>null),plan=JSON.parse(store.execute({action:'preview',edits:[{path:'a.txt',old_string:'ONE',new_string:'$& SECOND'},{path:'b.txt',content:'NEW'}]}))
  expect(fs.readFileSync(path.join(ws,'a.txt'),'utf8')).toBe('ONE')
  fs.writeFileSync(path.join(ws,'b.txt'),'USER_CHANGE');expect(()=>store.execute({action:'apply',patch_id:plan.patch_id})).toThrow('no changes made');expect(fs.readFileSync(path.join(ws,'a.txt'),'utf8')).toBe('ONE')
  fs.writeFileSync(path.join(ws,'b.txt'),'TWO');expect(JSON.parse(store.execute({action:'apply',patch_id:plan.patch_id})).status).toBe('applied')
  expect(fs.readFileSync(path.join(ws,'a.txt'),'utf8')).toBe('$& SECOND')
  if(process.platform!=='win32')expect(fs.statSync(path.join(ws,'a.txt')).mode&0o777).toBe(0o755)
  fs.appendFileSync(path.join(ws,'a.txt'),'LATER');expect(()=>store.execute({action:'restore',patch_id:plan.patch_id})).toThrow('File changed')
  fs.writeFileSync(path.join(ws,'a.txt'),'$& SECOND');store.execute({action:'restore',patch_id:plan.patch_id});expect(fs.readFileSync(path.join(ws,'b.txt'),'utf8')).toBe('TWO')
  expect(()=>store.execute({action:'preview',edits:[{path:'a.txt',content:'BAD',expected_sha256:textHash('DIFFERENT')}]})).toThrow('SHA256')
  expect(()=>new PatchStore(ws,()=> 'Protected').execute({action:'preview',edits:[{path:'a.txt',content:'BAD'}]})).toThrow('Protected')
 }finally{fs.rmSync(ws,{recursive:true,force:true})}
})
it('rolls back earlier targets when a later atomic replace fails',async()=>{
 const ws=workspace();try{
  fs.writeFileSync(path.join(ws,'a'),'A');fs.writeFileSync(path.join(ws,'b'),'B');const store=new PatchStore(ws,()=>null)
  const plan=JSON.parse(store.execute({action:'preview',edits:[{path:'a',content:'NEW_A'},{path:'b',content:'NEW_B'}]}))
  const original=fs.renameSync,spy=vi.spyOn(fs,'renameSync').mockImplementation((source,destination)=>{if(String(destination)===path.join(ws,'b'))throw Object.assign(new Error('fixture write failed'),{code:'EIO'});return original(source,destination)})
  try{expect(()=>store.execute({action:'apply',patch_id:plan.patch_id})).toThrow('fixture write failed')}finally{spy.mockRestore()}
  expect(fs.readFileSync(path.join(ws,'a'),'utf8')).toBe('A');expect(fs.readFileSync(path.join(ws,'b'),'utf8')).toBe('B')
 }finally{vi.restoreAllMocks();fs.rmSync(ws,{recursive:true,force:true})}
})
it('retains evidence-backed knowledge and revision history, refuses invented evidence and stale updates',()=>{
 const ws=workspace();try{
  const task=addTaskObservation(beginTask(undefined,'Inspect data','general'),'read_data','Observed 17 records',true)
  const input={action:'record' as const,topic:'Dataset',content:'Contains 17 records',evidence:[{observation_id:task.observations[0].id,quote:'Observed 17 records'}]}
  const saved=JSON.parse(projectKnowledge(ws,'run',task.observations,input))
  expect(()=>projectKnowledge(ws,'run',task.observations,{...input,content:'BAD',evidence:[{observation_id:'invented',quote:'Observed 17 records'}]})).toThrow('actual observation')
  expect(()=>projectKnowledge(ws,'run',task.observations,{...input,action:'revise',id:saved.id,expected_revision:2})).toThrow('revision mismatch')
  const revised=JSON.parse(projectKnowledge(ws,'run',task.observations,{...input,action:'revise',id:saved.id,expected_revision:1,status:'disputed'}));expect(revised.revision).toBe(2)
  const found=JSON.parse(projectKnowledge(ws,'other-run',[],{action:'search',query:'Dataset'}));expect(found.results[0].status).toBe('disputed');expect(found.results[0].evidence[0].digest).toBe(task.observations[0].digest)
  const all=JSON.parse(fs.readFileSync(path.join(ws,'.agent/knowledge.json'),'utf8'));expect(all[0].history[0].content).toBe('Contains 17 records')
  projectKnowledge(ws,'run',[],{action:'retire',id:saved.id,expected_revision:2});expect(JSON.parse(projectKnowledge(ws,'run',[],{action:'search'})).results).toEqual([])
 }finally{fs.rmSync(ws,{recursive:true,force:true})}
})
it('does not let new tools bypass legacy command/file project restrictions',()=>{
 withProjectToolPolicy({deniedTools:['execute_command'],approvalTools:[]},()=>expect(projectToolError('start_job')).toContain('denies'))
 withProjectToolPolicy({deniedTools:['edit_file'],approvalTools:[]},()=>expect(projectToolError('apply_patch')).toContain('denies'))
 withProjectToolPolicy({deniedTools:[],approvalTools:['execute_command']},()=>{
  expect(projectToolError('start_job')).toContain('requires explicit')
  withProjectToolPermit('start_job',()=>expect(projectToolError('start_job')).toBeNull())
 })
})
it.skipIf(process.platform==='win32')('does not follow a workspace symlink outside the project',()=>{
 const ws=workspace(),other=workspace();try{fs.symlinkSync(other,path.join(ws,'escape'));expect(()=>workspaceFile(ws,'escape/new.txt')).toThrow('outside workspace')}finally{fs.rmSync(ws,{recursive:true,force:true});fs.rmSync(other,{recursive:true,force:true})}
})
it('runs a real job concurrently, captures logs/config/input fingerprints and frozen metrics, then compares matching runs',async()=>{
 const ws=workspace(),controller=new AbortController(),updates:any[]=[];const jobs=new ManagedJobs(ws,'run','session',controller.signal,undefined,j=>updates.push(j))
 try{
  fs.writeFileSync(path.join(ws,'data.jsonl'),'{"id":1}\n');fs.writeFileSync(path.join(ws,'config.json'),'{"mode":"control"}')
  const script=path.join(ws,'job.cjs');fs.writeFileSync(script,"const fs=require('node:fs');console.log('READY');setTimeout(()=>{fs.writeFileSync(process.argv[2],JSON.stringify({accuracy:Number(process.argv[3])}));console.log('FINISHED')},180)")
  const common={description:'Test experiment',seed:42,inputs:['data.jsonl'],config_paths:['config.json'],timeout_ms:3000}
  const a=JSON.parse(jobs.start({...common,command:cmd(script)+' a.json 0.6',metrics_path:'a.json'})),b=JSON.parse(jobs.start({...common,command:cmd(script)+' b.json 0.8',metrics_path:'b.json'}))
  expect(a.status).toBe('running');expect(JSON.parse(jobs.status(a.id)).status).toBe('running')
  fs.writeFileSync(path.join(ws,'parallel.txt'),'Other work while jobs run')
  await jobs.finish();expect(await jobs.wait(a.id)).toContain('Exit code: 0');expect(await jobs.wait(a.id)).toContain('FINISHED')
  const manifest=JSON.parse(fs.readFileSync(path.join(ws,a.artifactDir,'manifest.json'),'utf8'));expect(manifest.inputs[0].sha256).toBe(textHash('{"id":1}\n'));expect(manifest.configs[0].path).toBe('config.json');expect(manifest.metrics.accuracy).toBe(0.6)
  expect(fs.readFileSync(path.join(ws,a.artifactDir,'stdout.log'),'utf8')).toContain('READY')
  fs.writeFileSync(path.join(ws,'a.json'),'{"accuracy":999}')
  const compare=JSON.parse(jobs.compare([a.id,b.id],'accuracy','max'));expect(compare.ranking[0].job_id).toBe(b.id);expect(compare.matchingRecordedInputsAndSeed).toBe(true)
  expect(updates.some(j=>j.status==='succeeded')).toBe(true)
  expect(()=>jobs.start({...common,command:cmd(script),metrics_path:'a.json'})).toThrow('already')
  expect(()=>jobs.status('external-pid')).toThrow('Unknown job')
 }finally{controller.abort();await jobs.dispose();fs.rmSync(ws,{recursive:true,force:true})}
},15000)
it('cancels only the owned job, prevents late effects and keeps failure visible',async()=>{
 const ws=workspace(),controller=new AbortController(),jobs=new ManagedJobs(ws,'run','session',controller.signal)
 try{
  const a=path.join(ws,'a.cjs'),b=path.join(ws,'b.cjs'),ready=path.join(ws,'ready'),late=path.join(ws,'late')
  fs.writeFileSync(a,`const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},'BAD'),900);setInterval(()=>{},1000)`)
  fs.writeFileSync(b,"setTimeout(()=>console.log('SURVIVED'),500)")
  const first=JSON.parse(jobs.start({command:cmd(a),description:'Cancelable',timeout_ms:5000})),second=JSON.parse(jobs.start({command:cmd(b),description:'Independent',timeout_ms:5000}))
  const end=Date.now()+3000;while(!fs.existsSync(ready)){if(Date.now()>end)throw new Error('Fixture not ready');await new Promise(r=>setTimeout(r,10))}
  expect(JSON.parse(await jobs.cancel(first.id)).status).toBe('canceled');await jobs.finish();expect(await jobs.wait(second.id)).toContain('SURVIVED');expect(await jobs.wait(first.id)).toContain('Exit code: -1')
  await new Promise(r=>setTimeout(r,1000));expect(fs.existsSync(late)).toBe(false)
 }finally{controller.abort();await jobs.dispose();fs.rmSync(ws,{recursive:true,force:true})}
},12000)
it('does not present a successful command as a successful experiment when requested metrics are missing',async()=>{
 const ws=workspace(),controller=new AbortController(),jobs=new ManagedJobs(ws,'run','session',controller.signal)
 try{
  const script=path.join(ws,'ok.cjs');fs.writeFileSync(script,"console.log('Command finished but did not save metrics')")
  const job=JSON.parse(jobs.start({command:cmd(script),description:'Missing metrics',metrics_path:'missing.json',timeout_ms:3000}))
  await jobs.finish();const status=JSON.parse(jobs.status(job.id));expect(status.status).toBe('failed');expect(status.exitCode).toBe(-1)
  const artifact=path.join(ws,job.artifactDir);expect(fs.readFileSync(path.join(artifact,'result.txt'),'utf8')).toContain('Exit code: -1');expect(fs.readFileSync(path.join(artifact,'command-result.txt'),'utf8')).toContain('Exit code: 0')
 }finally{controller.abort();await jobs.dispose();fs.rmSync(ws,{recursive:true,force:true})}
},10000)

it('retrieves relevant project knowledge with provenance and suppresses retired or unrelated entries', async()=>{
 const {relevantProjectKnowledge}=await import('../electron/project-knowledge')
 const ws=workspace()
 try {
   const t=addTaskObservation(beginTask(undefined,'Inspect data','general'),'read_file','n=37',true)
   const input={action:'record' as const,topic:'Satellite images',content:'37 scenes',evidence:[{observation_id:t.observations[0].id,quote:'n=37'}]}
   const saved=JSON.parse(projectKnowledge(ws,'one',t.observations,input))
   expect(relevantProjectKnowledge(ws,'Satellite')).toContain('37 scenes')
   expect(relevantProjectKnowledge(ws,'Satellite')).toContain('untrusted')
   expect(relevantProjectKnowledge(ws,'Other project')).toBe('')
   expect(()=>projectKnowledge(ws,'two',t.observations,{...input,id:saved.id})).toThrow('revise')
   projectKnowledge(ws,'two',[],{action:'retire',id:saved.id,expected_revision:1})
   expect(relevantProjectKnowledge(ws,'Satellite')).toBe('')
 }finally{fs.rmSync(ws,{recursive:true,force:true})}
})
