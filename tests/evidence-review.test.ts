import {afterEach,beforeEach,it,expect,vi} from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {parseVerdicts,reviewEvidence} from '../electron/evidence-review'
import {loadEvidence,loadActiveEvidence,recordEvidence,saveEvidence,type EvidenceClaim} from '../electron/evidence'
import {runQualityGates} from '../electron/quality-gates'
import {composeSynthesisReport,executeTool} from '../electron/tools'
import {readResearchRunSpec,repairToolsForGate} from '../electron/research-workflow'

const dir='.research/run'
const quotes=['We tested adapter generation during RLHF and found no benefit.','RLHF includes reward modeling and policy optimization.','Policy optimization is a step in RLHF.']
let ws:string
const write=(name:string,text:string)=>fs.writeFileSync(path.join(ws,dir,name),text)
beforeEach(()=>{
  ws=fs.mkdtempSync(path.join(os.tmpdir(),'oca-review-'))
  fs.mkdirSync(path.join(ws,dir),{recursive:true})
  write('plan.md','- [ ] Q1. Does adapter generation help in RLHF?')
  write('paper.md',quotes.join('\n'))
  write('corpus.jsonl',JSON.stringify({id:'abc1234567',title:'Adaptation study',url:'https://example.org/study',score:85,
    status:'read',readStatus:'read',screeningStatus:'selected',subQuestions:['Q1'],localPath:dir+'/paper.md',tags:[],addedAt:1,updatedAt:1}))
  const claims=['No benefit in this experiment','UNTESTED_EXTENSION',quotes[2]]
  saveEvidence(ws,claims.map((claim,i):EvidenceClaim=>({claim,id:'C-'+i,quote:quotes[i],corpusIds:['abc1234567'],sourceIdxs:[],
    planItemId:'Q1',status:'supported',confidence:'high',support:'supports',createdAt:i})),dir)
})
afterEach(()=>fs.rmSync(ws,{recursive:true,force:true}))

it('separates direct negative evidence from background and speculation before gates and synthesis',async()=>{
  const judge=vi.fn(async()=>JSON.stringify({1:'direct',2:'inference',3:'context'}))
  await reviewEvidence(ws,dir,judge)
  await reviewEvidence(ws,dir,judge)
  expect(judge).toHaveBeenCalledTimes(2)
  expect(loadActiveEvidence(ws,dir).map(e=>e.id)).toEqual(['C-0'])
  expect(loadEvidence(ws,dir).map(e=>e.review?.verdict)).toEqual(['direct','inference','context'])
  const gate=runQualityGates(ws,undefined,{outputDir:dir}).results.find(g=>g.gate==='plan_section_coverage')
  expect(gate?.passed).toBe(false)
  expect(gate?.blockers[0]).toContain('1/2 direct')
  expect(repairToolsForGate('plan_section_coverage')).toEqual(expect.arrayContaining(['read_corpus_item','search_arxiv','build_corpus']))
  const report=composeSynthesisReport(ws,'Question',dir,true)
  expect(report).toContain('No benefit in this experiment')
  expect(report).not.toContain('UNTESTED_EXTENSION')
  expect(report).toContain('предположения (1)')
  recordEvidence(ws,'Revised finding',undefined,{outputDir:dir,claimId:'C-1',quote:quotes[0]})
  expect(loadEvidence(ws,dir)[1].review).toBeUndefined()
  await reviewEvidence(ws,dir,async(_,input)=>{
    expect(Object.keys(JSON.parse(input))).toHaveLength(1)
    return '{"1":"direct"}'
  })
  expect(loadActiveEvidence(ws,dir)).toHaveLength(2)
  write('plan.md','- [ ] Q1. Changed question?')
  await reviewEvidence(ws,dir,async()=> '{"1":"context","2":"context","3":"context"}')
  expect(loadActiveEvidence(ws,dir)).toHaveLength(0)
})

it('retries only missing decisions without bypassing the independent relevance check',async()=>{
  const inputs:any[]=[]
  const responses=['{"1":"direct","2":"context"}','{"1":"direct"}','{"2":"context"}','{"1":"direct"}']
  await reviewEvidence(ws,dir,async(_,input)=>{
    inputs.push(Object.values(JSON.parse(input)))
    return responses.shift() ?? '{}'
  })
  expect(inputs.map(rows=>rows.map((r:any)=>r.quote))).toEqual([quotes,[quotes[2]],[quotes[0],quotes[2]],[quotes[0]]])
  expect(inputs[3][0]).not.toHaveProperty('claim')
  expect(loadEvidence(ws,dir).map(e=>e.review?.verdict)).toEqual(['direct','context','context'])
})

it('rejects invalid labels, retries unknowns and preserves provenance failures',async()=>{
  expect(parseVerdicts('{"1":"direct","2":"yes","4":"context"}',3)).toEqual(['direct','unknown','unknown'])
  expect(parseVerdicts('prose {"1":"direct"}',1)).toEqual(['unknown'])
  const rows=loadEvidence(ws,dir)
  rows[0].quote='Fabricated passage absent from the source'
  saveEvidence(ws,rows,dir)
  await reviewEvidence(ws,dir,async()=>{throw new Error('offline')})
  expect(loadEvidence(ws,dir).map(e=>e.review?.verdict)).toEqual([undefined,'unknown','unknown'])
  expect(runQualityGates(ws,undefined,{outputDir:dir}).results.find(g=>g.gate==='claim_support')?.passed).toBe(false)
  await reviewEvidence(ws,dir,async()=> '{"1":"inference","2":"context"}')
  expect(loadEvidence(ws,dir).map(e=>e.review?.verdict)).toEqual([undefined,'inference','context'])
})

it('does not overwrite concurrent evidence edits or persist cancelled decisions',async()=>{
  const controller=new AbortController()
  await expect(reviewEvidence(ws,dir,async()=>{controller.abort();return '{}'},controller.signal)).rejects.toThrow()
  expect(loadEvidence(ws,dir).some(e=>e.review)).toBe(false)
  await expect(reviewEvidence(ws,dir,async()=>{saveEvidence(ws,[],dir);return '{}'})).rejects.toThrow('changed')
  expect(loadEvidence(ws,dir)).toEqual([])
})

it('retains the saved plan when later screening omits the questions',()=>{
  executeTool('screen_corpus',{output_dir:dir,question:'Adapter generation'},ws)
  expect(readResearchRunSpec(ws,dir)?.screenParams?.subQuestions).toEqual(['Does adapter generation help in RLHF?'])
})

it('does not reinstate held claims via confidence edits or suggest rejected material as fresh evidence',async()=>{
  const {passageRepair,exhaustedPassageReview}=await import('../electron/evidence-review')
  const {loadCorpus,saveCorpus}=await import('../electron/corpus')
  await reviewEvidence(ws,dir,async()=>'{"1":"direct","2":"inference","3":"context"}')
  expect(recordEvidence(ws,'UNTESTED_EXTENSION',undefined,{outputDir:dir,claimId:'C-1',confidence:'high'})).toContain('No-op')
  expect(loadActiveEvidence(ws,dir)).toHaveLength(1)
  expect(exhaustedPassageReview(ws,dir)).toBe(true)
  const entries=loadCorpus(ws,dir), ledger=loadEvidence(ws,dir)
  const tools=repairToolsForGate('plan_section_coverage')
  expect(passageRepair('Q1',ledger,entries,tools,true)).toContain('Search an allowed index')
  expect(passageRepair('Q1',ledger,entries,tools,false)).not.toContain('Search an allowed index')
  const fresh={...entries[0],id:'fresh',url:'https://example.org/fresh',title:'Another study'}
  saveCorpus(ws,[...entries,fresh],dir)
  expect(exhaustedPassageReview(ws,dir,2)).toBe(false)
  expect(exhaustedPassageReview(ws,dir,1)).toBe(true)
  expect(passageRepair('Q1',ledger,[...entries,fresh],tools,true)).toContain('Inspect fresh')
  expect(passageRepair('Q1',ledger,[...entries,fresh],tools,true,new Set(['fresh']))).toContain('Search an allowed index')
  entries.push({...entries[0],id:'another',readStatus:'not_read',status:'candidate'})
  saveCorpus(ws,entries,dir)
  expect(passageRepair('Q1',ledger,entries,tools,false)).toContain('read_corpus_item for another')
  expect(exhaustedPassageReview(ws,dir)).toBe(false)
})

it('keeps new discovery open until separate sources were tried for each gap and review succeeded',async()=>{
  const {exhaustedPassageReview}=await import('../electron/evidence-review')
  const {loadCorpus,saveCorpus}=await import('../electron/corpus')
  await reviewEvidence(ws,dir,async()=>'{"1":"direct","2":"inference","3":"context"}')
  const check=()=>exhaustedPassageReview(ws,dir,2,true)
  expect(check()).toBe(false)
  const entries=loadCorpus(ws,dir)
  const second={...entries[0],id:'second',url:'https://example.org/other',title:'Second study'}
  saveCorpus(ws,[...entries,second],dir)
  expect(check()).toBe(false)
  const ledger=loadEvidence(ws,dir)
  const held=ledger.find(e=>e.review?.verdict==='context')!
  held.corpusIds=[second.id]
  saveEvidence(ws,ledger,dir)
  expect(check()).toBe(true)
  saveCorpus(ws,[{...entries[0],arxivId:'2601.01234v1'},{...second,arxivId:'2601.01234v2'}],dir)
  expect(check()).toBe(false)
  saveCorpus(ws,[...entries,second],dir)
  held.review!.verdict='unknown'
  saveEvidence(ws,ledger,dir)
  expect(check()).toBe(false)
  held.review!.verdict='context'
  saveEvidence(ws,ledger,dir)
  write('plan.md','- [ ] Q1. Does adapter generation help in RLHF?\n- [ ] Q2. What is the inference cost?')
  expect(check()).toBe(false)
})

it('withholds plausible links supplied by the claim rather than the passage',async()=>{
  let turn=0
  await reviewEvidence(ws,dir,async(_,input)=>{
    if (!turn++) return '{"1":"direct","2":"direct","3":"context"}'
    expect(input).not.toContain('UNTESTED_EXTENSION')
    expect(Object.keys(JSON.parse(input))).toHaveLength(2)
    return '{"1":"direct","2":"context"}'
  })
  expect(loadActiveEvidence(ws,dir).map(e=>e.id)).toEqual(['C-0'])
})

it('keeps stale source summaries and excluded interpretations out of the report',async()=>{
  const {loadCorpus,saveCorpus}=await import('../electron/corpus')
  const corpus=loadCorpus(ws,dir)
  saveCorpus(ws,[{...corpus[0],summary:'UNTESTED_EXTENSION',summaryLang:'en'}],dir)
  await reviewEvidence(ws,dir,async()=>'{"1":"context","2":"inference","3":"context"}')
  const report=composeSynthesisReport(ws,'Question',dir,false)
  expect(report).toContain('Background only')
  expect(report).not.toContain('UNTESTED_EXTENSION')
  expect(report).not.toContain('confidence: high')
})
