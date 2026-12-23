import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TaskSnapshots, retainRequestObservations, OBSERVATION_MARKER } from '../electron/request-observations'
import { ResearchStagnationGuard } from '../electron/research-stagnation'
import { repairToolsForGate } from '../electron/research-workflow'
import { compressResearchToolResult, primaryNextAction } from '../electron/research-context'

it('retains the exact observations seen by the model as a stable history prefix on the next turn',()=>{
  const original=[{role:'system',content:'POLICY'},{role:'user',content:'ORIGINAL_TASK'}]
  const first=retainRequestObservations(original,[...original,{role:'user',content:'Research state A'}])
  const history=[...first,{role:'assistant',content:'Action A'},{role:'tool',content:'Observed result A'}]
  const next=retainRequestObservations(history,[...history,{role:'user',content:'Research state B'}])
  expect(next.slice(0,first.length)).toEqual(first)
  expect(first.at(-1)?.content).toContain(OBSERVATION_MARKER)
  expect(next.at(-1)?.content).toContain('Research state B')
  expect(original).toHaveLength(2)
})
it('bounds state growth and avoids appending an identical snapshot on transport retries',()=>{
  const history=[{role:'user',content:'TASK'}]
  const first=retainRequestObservations(history,[...history,{role:'assistant',content:'x'.repeat(100000)}])
  expect(first.at(-1)!.content!.length).toBeLessThan(10000)
  const next=retainRequestObservations(first,[...first,{role:'assistant',content:'x'.repeat(100000)}])
  expect(next).toBe(first)
})
it('makes quotation repair available instead of a read-only evidence checklist',()=>{
  const tools=repairToolsForGate('claim_support')
  expect(tools).toContain('repair_evidence_quotes');expect(tools).not.toContain('extract_evidence_batch')
  const action=primaryNextAction({state:'GATES_FAILED',reportExists:false,failedGates:['report_citation_coverage'],selectedRead:27,unreadSelected:0,failedSelected:1,evidenceSupported:10,stalled:true,researchKind:'academic',corpusTotal:70,gatheredSources:70})
  expect(action).toContain('repair_evidence_quotes')
})
it('keeps actionable failing claim IDs when a long quality report is compressed',()=>{
  const report='# Research Quality Gates\n\nQuality gates: 17/18 passed.\n\n## PASS source_coverage\n'+'Detail '.repeat(3000)+'\n## FAIL claim_support\n- Blocker: C-abc123: Quotation not found in source\n'
  const text=compressResearchToolResult('run_quality_gates',report,1000)
  expect(text).toContain('C-abc123');expect(text).toContain('## FAIL claim_support')
  expect(text).not.toContain('check output above')
})
it('pauses repeated unchanged integrity failures but resets after an actual evidence change',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'research-stall-'))
  try{
    const guard=new ResearchStagnationGuard(2)
    fs.writeFileSync(path.join(root,'evidence.jsonl'),'old evidence')
    expect(guard.observe(root,'.','C-1 missing quote')).toBe(false)
    expect(guard.observe(root,'.','C-1 missing quote')).toBe(false)
    expect(guard.observe(root,'.','C-1 missing quote')).toBe(true)
    fs.writeFileSync(path.join(root,'evidence.jsonl'),'new supported quote')
    expect(guard.observe(root,'.','C-1 missing quote')).toBe(false)
    expect(guard.observe(root,'.','')).toBe(false)
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})

it('bounds stale research snapshots under pressure without losing user steering or tool pairs', async()=>{
  const {compactRequestObservations}=await import('../electron/request-observations')
  const task={role:'user',content:'ORIGINAL OBJECTIVE'}
  const steering={role:'user',content:'Use only primary sources'}
  const call={role:'assistant',tool_calls:[{id:'one',type:'function',function:{name:'read_file',arguments:'{}'}}]}
  const reply={role:'tool',tool_call_id:'one',content:'OBSERVED'}
  const old=Array.from({length:30},(_,i)=>({role:'user',content:OBSERVATION_MARKER+' snapshot '+i}))
  const compact=compactRequestObservations([task,...old.slice(0,20),call,reply,steering,...old.slice(20)])
  expect(compact.filter(m=>m.content?.startsWith(OBSERVATION_MARKER))).toHaveLength(2)
  expect(compact).toEqual(expect.arrayContaining([task,steering,call,reply]))
  expect(compact.indexOf(reply)).toBe(compact.indexOf(call)+1)
})
it('directs needs-review claims to explicit source-backed updates rather than another automatic repair',()=>{
  const action=primaryNextAction({state:'GATES_FAILED',reportExists:false,failedGates:['claim_support'],selectedRead:14,unreadSelected:0,failedSelected:0,evidenceSupported:6,stalled:true,researchKind:'academic',corpusTotal:41,gatheredSources:41})
  expect(action).toContain('record_evidence')
  expect(action).toContain('same claim')
  expect(action).not.toContain('with repair_evidence_quotes')
})
it('does not count timestamp churn or reordered corpus entries as new research progress',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'research-clock-churn-')),guard=new ResearchStagnationGuard(2)
  const write=(time:number,quote:string)=>{
    fs.writeFileSync(path.join(root,'evidence.jsonl'),JSON.stringify({id:'claim',quote,status:'needs_review',createdAt:time})+'\n')
    const rows=[{id:'a',status:'read',updatedAt:time},{id:'b',status:'read',updatedAt:time}];if(time%2)rows.reverse()
    fs.writeFileSync(path.join(root,'corpus.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n'))
  }
  try{write(0,'missing');expect(guard.observe(root,'.','claim needs_review')).toBe(false);write(1,'missing');expect(guard.observe(root,'.','claim needs_review')).toBe(false);write(2,'missing');expect(guard.observe(root,'.','claim needs_review')).toBe(true);write(3,'genuine supporting passage');expect(guard.observe(root,'.','claim needs_review')).toBe(false)}finally{fs.rmSync(root,{recursive:true,force:true})}
})
it('counts newly discovered source URLs as progress before the next corpus build',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'research-new-source-')),guard=new ResearchStagnationGuard(2)
  try{expect(guard.observe(root,'.','review_source_coverage','source-A')).toBe(false);expect(guard.observe(root,'.','review_source_coverage','source-A')).toBe(false);expect(guard.observe(root,'.','review_source_coverage','source-A,source-B')).toBe(false);expect(guard.observe(root,'.','review_source_coverage','source-A,source-B')).toBe(false);expect(guard.observe(root,'.','review_source_coverage','source-A,source-B')).toBe(true)}finally{fs.rmSync(root,{recursive:true,force:true})}
})

it('observes real evidence changes behind a canonical research run alias',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'research-alias-progress-')),guard=new ResearchStagnationGuard(2)
  const run=path.join(root,'.research/legacy-run');fs.mkdirSync(run,{recursive:true})
  const write=(quote:string)=>fs.writeFileSync(path.join(run,'evidence.jsonl'),JSON.stringify({id:'claim',quote})+'\n')
  try {
    write('old');expect(guard.observe(root,'.research/legacy_run','claim_support')).toBe(false)
    expect(guard.observe(root,'.research/legacy_run','claim_support')).toBe(false)
    write('new real passage');expect(guard.observe(root,'.research/legacy_run','claim_support')).toBe(false)
    expect(guard.observe(root,'.research/legacy_run','claim_support')).toBe(false)
    expect(guard.observe(root,'.research/legacy_run','claim_support')).toBe(true)
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})

it('merges newly discovered review candidates before repeating searches against an unchanged corpus',()=>{
  const state={state:'GATES_FAILED',reportExists:false,failedGates:['review_source_coverage'],selectedRead:17,unreadSelected:0,failedSelected:0,evidenceSupported:14,stalled:false,researchKind:'academic',corpusTotal:33,gatheredSources:60,unbuiltSearches:true}
  expect(primaryNextAction(state)).toContain('Call build_corpus once NOW')
  expect(primaryNextAction({...state,unbuiltSearches:false})).not.toContain('Call build_corpus once NOW')
  expect(primaryNextAction({...state,failedGates:['claim_support']})).toContain('claim_id')
})

it('counts new full-text inspection once but never counts repeated reads or corpus checklists as progress',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'research-reading-progress-')),guard=new ResearchStagnationGuard(2)
  const run='.research/run';fs.mkdirSync(path.join(root,run),{recursive:true})
  fs.writeFileSync(path.join(root,run,'run.json'),'{}')
  const read=(text:string)=>`[${run}/fulltext/source.md] (2 lines) SHA256: FILE_HASH\n1|${text}\n[Runtime observation_id: unique]`
  try{
    expect(guard.observe(root,run,'claim_support')).toBe(false)
    expect(guard.observe(root,run,'claim_support')).toBe(false)
    guard.noteInspection(root,run,read('First observed passage'))
    expect(guard.observe(root,run,'claim_support')).toBe(false)
    guard.noteInspection(root,run,read('First observed passage').replace('unique','another-id'))
    expect(guard.observe(root,run,'claim_support')).toBe(false)
    guard.noteInspection(root,run,`[${run}/corpus.jsonl]\n1|A different checklist`)
    expect(guard.observe(root,run,'claim_support')).toBe(true)
    guard.noteInspection(root,run,read('A newly inspected second passage'))
    expect(guard.observe(root,run,'claim_support')).toBe(false)
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})

it('bounds task snapshot bytes and never attaches old observations to a reused ID',()=>{
  const snapshots=new TaskSnapshots()
  const call={id:'same'}, newer={id:'same'}
  const snapshot={role:'user', content:OBSERVATION_MARKER+' Проверка'}
  const bytes=Buffer.byteLength(snapshot.content)
  const history=[call,newer].map(tc=>({role:'assistant',tool_calls:[tc]}))
  snapshots.remember(call,snapshot,bytes)
  expect(snapshots.project(history)).toEqual([snapshot,...history])
  snapshots.remember(newer,snapshot,bytes)
  expect(snapshots.project(history)).toEqual([history[0],snapshot,history[1]])
  snapshots.clear()
  snapshots.remember(call,snapshot,bytes-1)
  expect(snapshots.project(history)).toEqual(history)
})

it('does not count a narrower reread of the same article as progress',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'research-overlap-')), guard=new ResearchStagnationGuard(1)
  const run='.research/run'
  fs.mkdirSync(path.join(root,run),{recursive:true})
  const header='['+run+'/fulltext/paper.md] (100 lines)\n'
  try {
    guard.noteInspection(root,run,header+'1|Intro\n2|Observation\n3|Result')
    expect(guard.observe(root,run,'gap')).toBe(false)
    guard.noteInspection(root,run,header+'2|Observation\n3|Result')
    expect(guard.observe(root,run,'gap')).toBe(true)
    guard.noteInspection(root,run,header+'3|Result\n4|Limitations')
    expect(guard.observe(root,run,'gap')).toBe(false)
  } finally { fs.rmSync(root,{recursive:true,force:true}) }
})
