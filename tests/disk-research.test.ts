import {evidenceReceipt,researchEffect,type ResearchEffect} from '../electron/context-projection'
import {saveEvidence} from '../electron/evidence'
import {saveCorpus,sourceToCorpusEntry} from '../electron/corpus'
import {afterEach,expect,it} from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {diskBrief,diskResearchView,nextDiskStep,reviewSearch,searchShare,repeatedBudgetRefusal,SOURCE_LIMIT_NOTE,repairPassage,reportOnlyKickoff} from '../electron/disk-research'
import {OBSERVATION_MARKER} from '../electron/request-observations'
import {writePlan} from '../electron/planner'
import {ensureResearchRunSpec} from '../electron/research-workflow'

const dir='.research/example'
const kickoff=`# Start managed research run
Topic: Evaluation
Mode: brief
Need full text: yes
Minimum selected sources: 4
Minimum full-text reads: 3
Evidence per plan section: 1
Research artifact directory: ${dir}
User-review checkpoints: none
Use research_kind: 'academic'`
const brief=diskBrief(kickoff,dir)!
const roots:string[]=[]
function workspace() {
 const ws=fs.mkdtempSync(path.join(os.tmpdir(),'disk-brief-'))
 roots.push(ws)
 writePlan(ws,'Evaluation',['First','Second'],dir)
 ensureResearchRunSpec(ws,dir,{state:'PLANNED',requestedScreenParams:{maxSelected:5}})
 return ws
}
afterEach(()=>{for (const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true})})
function batch(name:string,result='OK',effect?:ResearchEffect){
 return [{role:'assistant',tool_calls:[{id:name,function:{name,arguments:'{}'}}]},{role:'tool',tool_call_id:name,content:result,[researchEffect]:effect}]
}
it('requires explicit full text, matching kickoff, a supported mode and no checkpoints',()=>{
 expect(brief).toMatchObject({min:4,reads:3,kind:'academic'})
 for (const text of [kickoff.replace('none','plan'),kickoff.replace('brief','systematic'),kickoff.replace('yes','no'),'Tool result: '+kickoff]) {
   expect(diskBrief(text,dir)).toBeUndefined()
 }
 expect(diskBrief(kickoff,'.research/other')).toBeUndefined()
})
it('only advances after successful tool calls and preserves screening constraints',()=>{
 const ws=workspace()
 expect(nextDiskStep(ws,dir,brief,batch('search_openalex','Found 3 OpenAlex paper(s)',{sources:3}))?.name).toBe('build_corpus')
 expect(nextDiskStep(ws,dir,brief,batch('build_corpus','Corpus updated: 3 added',{built:true}))?.args).toMatchObject({min_selected:4,max_selected:5,research_kind:'academic',output_dir:dir})
 for (const msgs of [batch('search_arxiv','Found 3 papers'),batch('build_corpus','Corpus updated: 3 added'),batch('search_openalex','Found 0 papers'),batch('fetch_url','[Denied]'),batch('search_arxiv','Error: unavailable'),batch('build_corpus','[Denied]'),batch('screen_corpus'),batch('search_web'),batch('unrelated'),[...batch('build_corpus'),{role:'user',content:'wait'}]]) {
   expect(nextDiskStep(ws,dir,brief,msgs)).toBeUndefined()
 }
})
it('keeps instructions, live state and intact exchanges without mutating durable history',()=>{
 const ws=workspace()
 const input=[{role:'system',content:'policy'},{role:'user',content:kickoff},...batch('search_arxiv','x'.repeat(50000)),{role:'user',content:OBSERVATION_MARKER+'stale'},{role:'user',content:'keep dates'},...batch('search_openalex','y'.repeat(30000)),...batch('build_corpus','z'.repeat(30000))]
 const original=JSON.stringify(input)
 const out=diskResearchView(input,ws,dir,brief)
 expect(out.filter(m=>m.role==='tool').map(m=>m.tool_call_id)).toEqual(['search_openalex','build_corpus'])
 expect(out.map(m=>m.content)).toEqual(expect.arrayContaining(['policy',kickoff,'keep dates']))
 expect(out.at(-1)?.content).toContain('Research state:')
 expect(JSON.stringify(out)).not.toContain('stale')
 expect(JSON.stringify(out).length).toBeLessThan(5000)
 expect(JSON.stringify(input)).toBe(original)
})
it('remembers rejected URLs and rebuilds before reading newly fetched pages',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'CORPUS_READY',screenParams:{question:'Evaluation',minSelected:4}})
 const entries=Array.from({length:5},(_,i)=>sourceToCorpusEntry({title:'Paper '+i,url:'https://example.org/'+i,sourceTool:'fetch_url'}))
 entries.forEach((entry,i)=>{entry.screeningStatus=i===0?'rejected':'selected'})
 saveCorpus(ws,entries.slice(0,3),dir)
 const fetch=batch('fetch_url','[cached]\nTitle: Paper 3\nURL: https://example.org/3',{sources:1})
 const view=diskResearchView(fetch,ws,dir,brief)
 expect(view.at(-1)?.content).toContain('Need 2 more')
 expect(view.at(-1)?.content).toContain('https://example.org/0')
 expect(nextDiskStep(ws,dir,brief,fetch)?.name).toBe('build_corpus')
 saveCorpus(ws,entries,dir)
 expect(nextDiskStep(ws,dir,brief,fetch)).toBeUndefined()
 expect(nextDiskStep(ws,dir,brief,batch('build_corpus','Semantic screening: scored 2 sources.\nCorpus updated: 2 added',{built:true}))?.name).toBe('read_full_text_batch')
})
it('recognizes the desktop Quick Scan prompt and respects a plan checkpoint',()=>{
 const quick=kickoff.replace('Mode: brief','Mode: quick').replace("Use research_kind: 'academic'", "- run_quality_gates: `min_selected: 4`, `research_kind: 'general'`.")
 expect(diskBrief(quick,dir)).toMatchObject({kind:'general',min:4,reads:3})
 expect(diskBrief(quick.replace('checkpoints: none','checkpoints: plan'),dir)).toBeUndefined()
})

const deepKickoff=kickoff.replace('Mode: brief','Mode: deep').replace('section: 1','section: 2')
const deep=diskBrief(deepKickoff,dir)!
it('keeps deep research bounded and asks for review coverage before reading',()=>{
 const ws=workspace()
 expect(deep).toMatchObject({deep:true,perSection:2,kind:'academic'})
 const history=[{role:'user',content:deepKickoff},...batch('search_arxiv','Found 5 papers'+'x'.repeat(100000)),...batch('build_corpus','Corpus updated: 5 added'),...batch('screen_corpus','Screened 5 items',{screened:true})]
 const entries=Array.from({length:4},(_,i)=>sourceToCorpusEntry({title:'Evaluation '+i,url:'https://example.org/'+i,sourceTool:'search_arxiv'}))
 entries.forEach(c=>{c.screeningStatus='selected'})
 saveCorpus(ws,entries,dir)
 ensureResearchRunSpec(ws,dir,{state:'CORPUS_READY',screenParams:{question:'Evaluation',minSelected:4}})
 const view=diskResearchView(history,ws,dir,deep)
 expect(view.at(-1)?.content).toContain('Academic review coverage: 0/1')
 expect(JSON.stringify(view).length).toBeLessThan(4000)
 expect(nextDiskStep(ws,dir,deep,history)).toBeUndefined()
 entries[0].title='A systematic review of evaluation'
 saveCorpus(ws,entries,dir)
 expect(nextDiskStep(ws,dir,deep,history)?.name).toBe('read_full_text_batch')
})
it('keeps plan approval separate from automatic tool execution',()=>{
 const ws=workspace()
 const review=diskBrief(deepKickoff.replace('none','plan'),dir)!
 expect(review.planReview).toBe(true)
 expect(nextDiskStep(ws,dir,review,batch('search_arxiv','Found 10 papers'))).toBeUndefined()
 expect(diskBrief(deepKickoff.replace('none','plan, corpus'),dir)).toBeUndefined()
})
it('targets existing unverified claim IDs with source text even if that paper already has a supported claim',()=>{
 const ws=workspace()
 const entry=sourceToCorpusEntry({title:'Research',url:'https://example.org/paper',sourceTool:'search_arxiv'})
 Object.assign(entry,{screeningStatus:'selected',readStatus:'read',localPath:'paper.md'})
 fs.writeFileSync(path.join(ws,'paper.md'),'Abstract: Only the original passage is usable.')
 saveCorpus(ws,[entry],dir)
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE'})
 saveEvidence(ws,(['supported','needs_review'] as const).map((status,i)=>({
   id:'C-'+i,claim:'Example',planItemId:'Q1',sourceIdxs:[],corpusIds:[entry.id],confidence:'high',support:'supports',status,createdAt:1
 })),dir)
 const state=diskResearchView([{role:'user',content:deepKickoff}],ws,dir,deep).at(-1)?.content
 expect(state).toContain('"claim_id":"C-1"')
 expect(state).toContain('Only the original passage is usable.')
 expect(state).toContain('Q1=1')
 expect(state).toContain('Q2=2')
})
it('shares the desktop deep research cap across multiple search calls',()=>{
 const run=diskBrief(deepKickoff.replace('Mode: deep','Mode: deep\nMax sources: 20'),dir)!
 expect(run.maxSources).toBe(20)
 expect(searchShare(run.maxSources!,0,4,10)).toBe(5)
 expect(searchShare(run.maxSources!,5,3,2)).toBe(2)
 expect(searchShare(run.maxSources!,7,2,10)).toBe(7)
 expect(searchShare(run.maxSources!,14,1,10)).toBe(6)
 expect(searchShare(run.maxSources!,20,1,10)).toBe(0)
})
it('reserves a review query on the same permitted index without losing date restrictions',()=>{
 const run={...deep,maxSources:20}
 const search=(query:string)=>({function:{name:'search_arxiv',arguments:JSON.stringify({query,from_date:'2025-01-01',output_dir:dir})}})
 expect(reviewSearch(run,[search('retrieval evaluation')])).toMatchObject({name:'search_arxiv',args:{query:'retrieval evaluation survey',from_date:'2025-01-01',output_dir:dir}})
 expect(reviewSearch(run,[search('retrieval survey')])).toBeUndefined()
 expect(reviewSearch({...run,planReview:true},[search('retrieval')])).toBeUndefined()
 expect(reviewSearch({...run,kind:'general'},[search('retrieval')])).toBeUndefined()
 expect(reviewSearch(run,[{function:{name:'fetch_url'}}])).toBeUndefined()
})
it('backs up a potentially closed OpenAlex review with an already authorized arXiv search',()=>{
 const run={...deep,maxSources:20}
 const arxiv={function:{name:'search_arxiv',arguments:JSON.stringify({query:'LLM quantization',to_date:'2025-01-01'})}}
 const oa={function:{name:'search_openalex',arguments:JSON.stringify({query:'LLM quantization survey'})}}
 expect(reviewSearch(run,[oa])).toBeUndefined()
 expect(reviewSearch(run,[oa,arxiv])).toMatchObject({name:'search_arxiv',args:{query:'LLM quantization survey',to_date:'2025-01-01'}})
 expect(reviewSearch(run,[arxiv,oa])).toEqual(reviewSearch(run,[oa,arxiv]))
 expect(reviewSearch({...run,maxSources:2},[arxiv,oa])).toBeUndefined()
})
it('identifies inaccessible selected papers and an exhausted budget in the compact request',()=>{
 const ws=workspace()
 const entry=sourceToCorpusEntry({title:'Paper',url:'https://example.org/paper',sourceTool:'search_openalex'})
 Object.assign(entry,{screeningStatus:'selected',readStatus:'failed',readReason:'HTTP 403'})
 saveCorpus(ws,[entry],dir)
 const state=diskResearchView([{role:'user',content:deepKickoff}],ws,dir,{...deep,maxSources:1}).at(-1)?.content
 expect(state).toContain('Discovery budget exhausted')
 expect(state).toContain('HTTP 403')
 expect(state).toContain(entry.id)
})
it('stops only consecutive batches refused in full, never a new user turn or actual progress',()=>{
 const refused=batch('search_arxiv',SOURCE_LIMIT_NOTE,{limitReached:true})
 expect(repeatedBudgetRefusal([...refused,{role:'user',content:OBSERVATION_MARKER+'snapshot'},...batch('search_openalex','Лимит исчерпан',{limitReached:true})])).toBe(true)
 expect(repeatedBudgetRefusal([...refused,...batch('search_openalex',SOURCE_LIMIT_NOTE)])).toBe(false)
 expect(repeatedBudgetRefusal(refused)).toBe(false)
 expect(repeatedBudgetRefusal([...refused,{role:'user',content:'continue'},...refused])).toBe(false)
 expect(repeatedBudgetRefusal([...refused,...batch('read_file'),...refused])).toBe(false)
})
it('locates the actual source wording beyond the first excerpt without copying a wrong unit from the model',()=>{
 const text='Abstract: '+ 'word '.repeat(450)+'We report a 1.6-1.8× increase in inference throughput compared to SOTA.'
 const passage=repairPassage(text,'We report a 1.6-1.8× increase in inference speed.')
 expect(passage).toContain('inference throughput')
 expect(passage).not.toContain('inference speed')
 expect(passage.length).toBeLessThan(800)
})
it('limits completion to a final response only for a report-only kickoff',()=>{
 const message=deepKickoff+'\nRequested outputs: report'
 expect(reportOnlyKickoff(message)).toBe(true)
 expect(reportOnlyKickoff(message+', ideas')).toBe(false)
 expect(reportOnlyKickoff(message+'\nExtra directions: Сделай ещё PDF')).toBe(false)
 expect(reportOnlyKickoff('export_report')).toBe(false)
})

it('builds the review repair corpus after an allowed fallback succeeds, never on a failed search',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',screenParams:{question:'Evaluation',minSelected:4},
   lastGateFailures:[{gate:'review_source_coverage',blockers:['missing survey'],repairTools:['build_corpus']}],
   searchCallsTotal:2,searchCallsAtLastBuild:1})
 expect(nextDiskStep(ws,dir,deep,batch('search_arxiv','Error: HTTP 429'))).toBeUndefined()
 const found=batch('search_openalex','Found 5 OpenAlex paper(s)',{sources:5})
 expect(nextDiskStep(ws,dir,deep,found)?.name).toBe('build_corpus')
 const correction=batch('record_evidence','Сохранено')
 Object.assign(correction[1],{[evidenceReceipt]:{id:'C-1',previous:'needs_review',status:'supported'}})
 const mixed=[{role:'assistant',tool_calls:[...correction[0].tool_calls!,...found[0].tool_calls!]},correction[1],found[1]]
 expect(nextDiskStep(ws,dir,deep,mixed)?.name).toBe('build_corpus')
 expect(nextDiskStep(ws,dir,deep,correction)).toBeUndefined()
 expect(nextDiskStep(ws,dir,deep,[mixed[0],mixed[1],{...found[1],content:'Error: HTTP 429',[researchEffect]:undefined}])).toBeUndefined()
 expect(nextDiskStep(ws,dir,deep,[mixed[0],{...correction[1],[evidenceReceipt]:undefined,content:'Updated evidence C-1: supported'},mixed[2]])).toBeUndefined()
 ensureResearchRunSpec(ws,dir,{searchCallsAtLastBuild:2})
 expect(nextDiskStep(ws,dir,deep,mixed)).toBeUndefined()
 expect(nextDiskStep(ws,dir,deep,found)).toBeUndefined()
})

it('runs real gates after a clean deep audit only when plan and full-text coverage are sufficient',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE'})
 const entries=Array.from({length:4},(_,i)=>sourceToCorpusEntry({title:i?'Evaluation '+i:'A survey of evaluation',url:'https://example.org/'+i,sourceTool:'search_arxiv'}))
 entries.forEach(c=>Object.assign(c,{screeningStatus:'selected',readStatus:'read',textKind:'fulltext'}))
 saveCorpus(ws,entries,dir)
 const ok=batch('audit_research_run','Audit complete: 0 blocker(s), 0 warning(s).',{audit:{blockers:0,warnings:0}})
 expect(nextDiskStep(ws,dir,deep,ok)).toBeUndefined()
 saveEvidence(ws,entries.map((c,i)=>({
   id:'C-'+i,claim:'Example '+i,quote:'Verified passage '+i,planItemId:i<2?'Q1':'Q2',sourceIdxs:[],corpusIds:[c.id],confidence:'high',support:'supports',status:'supported',createdAt:1
 })),dir)
 expect(nextDiskStep(ws,dir,deep,ok)).toMatchObject({name:'run_quality_gates',args:{min_selected:4,min_full_text_reads:3,evidence_per_section:2}})
 expect(nextDiskStep(ws,dir,deep,batch('audit_research_run','Audit complete: 0 blocker(s), 1 warning(s).',{audit:{blockers:0,warnings:1}}))).toBeUndefined()
 expect(nextDiskStep(ws,dir,deep,batch('audit_research_run','Audit complete: 1 blocker(s), 0 warning(s).',{audit:{blockers:1,warnings:0}}))).toBeUndefined()
 expect(nextDiskStep(ws,dir,{...deep,planReview:true},ok)).toBeUndefined()
})

it('audits after an explicit deferral only if other findings independently cover the plan',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE'})
 const entries=Array.from({length:5},(_,i)=>sourceToCorpusEntry({title:'Paper '+i,url:'https://example.org/'+i,sourceTool:'search_arxiv'}))
 entries.forEach(c=>Object.assign(c,{screeningStatus:'selected',readStatus:'read',textKind:'fulltext'}))
 saveCorpus(ws,entries,dir)
 const rows=entries.map((c,i)=>({
   id:'C-'+i,claim:'Example '+i,quote:'Verified passage '+i,planItemId:i<2?'Q1':'Q2',sourceIdxs:[],corpusIds:[c.id],
   confidence:'high' as const,support:'supports' as const,status:i===4?'needs_review' as const:'supported' as const,createdAt:1,
   deferredReason:i===4?'Only background':undefined
 }))
 const history=batch('record_evidence','Deferred C-4')
 saveEvidence(ws,rows,dir)
 expect(nextDiskStep(ws,dir,deep,history)).toBeUndefined()
 Object.assign(history[1],{[evidenceReceipt]:{id:'C-4',status:'needs_review',deferred:true}})
 expect(nextDiskStep(ws,dir,deep,history)?.name).toBe('run_quality_gates')
 saveEvidence(ws,rows.slice(1),dir)
 expect(nextDiskStep(ws,dir,deep,history)).toBeUndefined()
})
it('targets a missing section even after all read papers have evidence',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE'})
 const entries=Array.from({length:4},(_,i)=>sourceToCorpusEntry({title:'Paper '+i,url:'https://example.org/'+i,sourceTool:'search_arxiv'}))
 entries.forEach((c,i)=>Object.assign(c,{screeningStatus:'selected',readStatus:'read',textKind:'fulltext',subQuestions:[i===3?'Q2':'Q1']}))
 saveCorpus(ws,entries,dir)
 const rows=entries.map((c,i)=>({id:'C-'+i,claim:'Finding '+i,planItemId:'Q1',sourceIdxs:[],corpusIds:[c.id],confidence:'high',support:'supports',status:'supported',createdAt:1} as const))
 saveEvidence(ws,rows.map(r=>({...r,sourceIdxs:[],corpusIds:[...r.corpusIds]})),dir)
 const history=batch('extract_evidence_from_corpus_item','Recorded evidence C-3')
 Object.assign(history[1],{[evidenceReceipt]:{id:'C-3',status:'supported'}})
 const tail=diskResearchView(history,ws,dir,deep).at(-1)!.content!
 expect(tail).toContain('Next: fill Q2 (2 missing)')
 expect(tail).toContain('Omit claim_id')
 expect(tail).not.toContain('Check coverage and run_quality_gates')
 expect(tail.indexOf('"corpus_id":"'+entries[3].id+'"')).toBeLessThan(tail.indexOf('"corpus_id":"'+entries[0].id+'"'))
 expect(nextDiskStep(ws,dir,deep,history)).toBeUndefined()
 saveEvidence(ws,rows.map((r,i)=>({...r,planItemId:i<2?'Q1':'Q2',sourceIdxs:[],corpusIds:[...r.corpusIds]})),dir)
 expect(nextDiskStep(ws,dir,deep,history)?.name).toBe('run_quality_gates')
 // When two relevant works are available, offer the uncited one first.
 entries[2].subQuestions=['Q2']
 saveCorpus(ws,entries,dir)
 saveEvidence(ws,rows.map((r,i)=>({...r,planItemId:i===2?'Q2':'Q1',sourceIdxs:[],corpusIds:[...r.corpusIds]})),dir)
 const pending=diskResearchView(history,ws,dir,deep).at(-1)!.content!
 expect(pending).toContain('Already cited for Q2: '+entries[2].id)
 expect(pending.indexOf('"corpus_id":"'+entries[3].id+'"')).toBeLessThan(pending.indexOf('"corpus_id":"'+entries[2].id+'"'))
})

it('reads a newly screened survey after the prior gate snapshot becomes stale',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE',screenParams:{question:'Evaluation',minSelected:4}})
 const entry=sourceToCorpusEntry({title:'A survey of evaluation',url:'https://example.org/survey',sourceTool:'search_arxiv'})
 entry.screeningStatus='selected'
 saveCorpus(ws,[entry],dir)
 const history=batch('build_corpus','Semantic screening: scored 1 source.\nCorpus updated: 1 added',{built:true})
 expect(nextDiskStep(ws,dir,deep,history)).toEqual({name:'read_corpus_item',args:{id:entry.id,output_dir:dir}})
 expect(diskResearchView(history,ws,dir,deep).at(-1)?.content).toContain('id='+entry.id)
 entry.readStatus='failed'
 saveCorpus(ws,[entry],dir)
 expect(nextDiskStep(ws,dir,deep,history)).toBeUndefined()
})

it('removes only successful evidence batches already represented in the live state',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE'})
 saveEvidence(ws,[{id:'C-1',claim:'Saved excerpt',sourceIdxs:[],planItemId:'Q1',confidence:'high',support:'supports',status:'supported',createdAt:1}],dir)
 const project=(result:string,id?:string,status='supported')=>{
   const history=batch('record_evidence',result)
   if(id) Object.assign(history[1],{[evidenceReceipt]:{id,status}})
   expect(JSON.stringify(history)).not.toContain('evidenceReceipt')
   return diskResearchView(history,ws,dir,deep)
 }
 const view=project('Свидетельство сохранено','C-1')
 expect(project('Updated evidence C-1: supported, confidence=high')).toHaveLength(3)
 expect(project('Сохранено','C-1','needs_review')).toHaveLength(3)
 expect(project('Сохранено','C-2')).toHaveLength(3)
 expect(view).toHaveLength(1)
 expect(view[0].content).toContain('C-1 Q1')
 for(const result of ['Error: unknown','Updated evidence C-1: needs_review','Recorded evidence C-2: supported, confidence=high']){
  expect(project(result).map(m=>m.role)).toEqual(['assistant','tool','user'])
 }
})

it('retains the actionable failure after a long list of passing gates',()=>{
 const ws=workspace()
 const log='# Research Quality Gates\n\nQuality gates: 18/19 passed.\n\n'+
  '## PASS source_coverage\n- No issues.\n'.repeat(50)+'## FAIL claim_support\n- Recheck C-44.'
 const history=batch('run_quality_gates',log)
 const out=diskResearchView(history,ws,dir,deep)
 expect(out[1].content).toContain('Recheck C-44.')
 expect(out[1].content).not.toContain('## PASS')
 expect(history[1].content).toBe(log)
})

it('advances from real corpus operations independently of their display language',async()=>{
 const ws=workspace()
 const {executeToolAsync,executeTool}=await import('../electron/tools')
 const {getSourceTracker,clearSourceTracker}=await import('../electron/sources')
 const id='receipt-test'
 try {
   const args={session_id:id,output_dir:dir}
   const missing:ResearchEffect={}
   await executeToolAsync('build_corpus',args,ws,{effect:missing})
   expect(missing.built).toBeUndefined()
   getSourceTracker(id).add({title:'Evaluation of models',url:'https://example.org/1',sourceTool:'search_arxiv'})
   const built:ResearchEffect={}
   await executeToolAsync('build_corpus',args,ws,{effect:built})
   expect(nextDiskStep(ws,dir,brief,batch('build_corpus','Добавлена одна статья',built))?.name).toBe('screen_corpus')
   const screened:ResearchEffect={}
   await executeToolAsync('screen_corpus',{...args,question:'Evaluation'},ws,{effect:screened})
   expect(screened.screened).toBe(true)
   const audit:ResearchEffect={}
   executeTool('audit_research_run',args,ws,undefined,audit)
   expect(audit.audit?.blockers).toBeGreaterThan(0)
 } finally {clearSourceTracker(id)}
})

it('preserves the original question and plan while repairing survey coverage',async()=>{
 const ws=workspace()
 const {executeTool}=await import('../electron/tools')
 const {readResearchRunSpec}=await import('../electron/research-workflow')
 const original={question:'Evaluation of all methods',subQuestions:['Quality','Cost']}
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',screenParams:original,
   lastGateFailures:[{gate:'review_source_coverage',blockers:['Нет обзоров'],repairTools:['screen_corpus']}]})
 executeTool('screen_corpus',{output_dir:dir,question:'narrow tutorial query'},ws)
 expect(readResearchRunSpec(ws,dir)?.screenParams).toMatchObject(original)
})

it('reserves an academic review search for mixed index batches and stops at the exact cap only after local options run out', async()=>{
 const {exhaustedReviewRecovery}=await import('../electron/disk-research')
 const search=(name:string)=>({function:{name,arguments:JSON.stringify({query:'Predictive architectures',from_date:'2024-01-01'})}})
 expect(reviewSearch({...deep,maxSources:30},['search_arxiv','search_semantic_scholar','search_huggingface_papers'].map(search)))
   .toMatchObject({name:'search_arxiv',args:{query:'Predictive architectures survey',from_date:'2024-01-01'}})
 const ws=workspace()
 const review={id:'review',title:'Predictive architectures: a survey',screeningStatus:'needs_review',readStatus:'failed'}
 const write=(row:typeof review)=>fs.writeFileSync(path.join(ws,dir,'corpus.jsonl'),JSON.stringify(row)+'\n')
 write(review)
 expect(exhaustedReviewRecovery(batch('run_quality_gates'),ws,dir,1)).toBe(true)
 expect(exhaustedReviewRecovery(batch('run_quality_gates'),ws,dir,2)).toBe(false)
 write({...review,readStatus:'queued'})
 expect(exhaustedReviewRecovery(batch('run_quality_gates'),ws,dir,1)).toBe(false)
 ensureResearchRunSpec(ws,dir,{screenParams:{question:'Predictive architectures',yearFrom:2024,yearTo:2026,strictDateRange:true}})
 expect(exhaustedReviewRecovery(batch('run_quality_gates'),ws,dir,1)).toBe(true)
})

it('only retires unpinned failed downloads with enough real alternatives and no recorded evidence',async()=>{
 const {unavailableSourceStep}=await import('../electron/disk-research')
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',thresholds:{minSelected:2,minFullTextReads:2},
   lastGateFailures:[{gate:'high_priority_availability',blockers:['missing']} as any]})
 const entries=['paper','alternative','failed','pinned','cited'].map((id,i)=>({
   id,title:'Independent study '+id,url:'https://example.org/'+id,tags:[],screeningStatus:'selected',readPriority:'high',
   readStatus:i<2?'read':'failed',localPath:i<2?dir+'/'+id+'.md':undefined,pinnedStatus:id==='pinned'?'selected':undefined
 }))
 saveCorpus(ws,entries as any,dir)
 saveEvidence(ws,[{id:'C-1',claim:'finding',corpusIds:['cited'],status:'needs_review',sourceIdxs:[]} as any],dir)
 fs.writeFileSync(path.join(ws,dir,'paper.md'),'First paper')
 expect(unavailableSourceStep(ws,dir)).toBeUndefined()
 fs.writeFileSync(path.join(ws,dir,'alternative.md'),'Second paper')
 expect(unavailableSourceStep(ws,dir)?.args.ids).toBe('failed')
})

it('reserves follow-up slots for JEPA when a web survey and two academic queries would consume all 25 candidates',async()=>{
 const {firstSearchBudget}=await import('../electron/disk-research')
 const calls=['search_arxiv','search_openalex','search_web'].map((name,i)=>({function:{name,arguments:JSON.stringify({query:i===2?'JEPA survey':'JEPA',from_date:'2024-01-01'})}}))
 expect(reviewSearch({...deep,maxSources:25},calls)).toMatchObject({name:'search_arxiv',args:{query:'JEPA survey',from_date:'2024-01-01'}})
 const cap=firstSearchBudget(25,12,4)
 let collected=0
 for(let left=4;left;left--) collected+=searchShare(cap,collected,left,10)
 expect(collected).toBe(18)
 expect(searchShare(25,collected,1,10)).toBe(7)
 expect(firstSearchBudget(25,23,4)).toBe(23)
 expect(firstSearchBudget(25,12,30)).toBe(25)
})

it('recovers the review screen after reading invalidates the last gate result',async()=>{
 const {reviewRepairStep}=await import('../electron/disk-research')
 const ws=workspace(), attempts=new Set<string>()
 const review={...sourceToCorpusEntry({title:'Predictive architectures: a survey',url:'https://example.org/review',date:'2025',sourceTool:'search_arxiv'}),screeningStatus:'needs_review',readStatus:'read',localPath:'paper.md',semanticOnTopic:true,semanticRelevanceScore:41} as const
 fs.writeFileSync(path.join(ws,'paper.md'),'A review of predictive architectures.')
 saveCorpus(ws,[review],dir)
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE',screenParams:{question:'Predictive architectures',yearFrom:2024,yearTo:2026,strictDateRange:true}})
 expect(reviewRepairStep(ws,dir,['read_corpus_item'],attempts)?.name).toBe('run_quality_gates')
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',lastGateFailures:[{gate:'review_source_coverage',blockers:['gap'],repairTools:[]}]})
 expect(reviewRepairStep(ws,dir,['run_quality_gates'],attempts)).toMatchObject({name:'screen_corpus',args:{question:'Predictive architectures',year_from:2024,year_to:2026}})
 expect(reviewRepairStep(ws,dir,['run_quality_gates'],attempts)).toBeUndefined()
})

it('uses one checklist for the default report package while retaining the general harness for custom deliverables',async()=>{
 const {managedChecklist}=await import('../electron/disk-research')
 const {taskToolDefinitions}=await import('../electron/task-tools')
 const standard=deepKickoff+'\nRequested outputs: brief, report, evidence-matrix'
 expect(managedChecklist(standard)).toBe(true)
 expect(reportOnlyKickoff(standard)).toBe(false)
 expect(managedChecklist(standard+', ideas')).toBe(false)
 expect(managedChecklist(standard+'\nExtra directions: export PDF')).toBe(false)
 const schema=taskToolDefinitions('ru',true).find(t=>t.function.name==='update_task')!.function.parameters
 expect(Object.keys(schema.properties).sort()).toEqual(['reason','status'])
 expect(schema.properties.status.enum).toEqual(['blocked','awaiting_input'])
 expect(taskToolDefinitions('ru',false)[0].function.parameters.properties).toHaveProperty('criteria')
})

it('merges outstanding discoveries once before pausing even after a mixed batch at the cap',async()=>{
 const {discoveryRecoveryStep}=await import('../electron/disk-research')
 const ws=workspace(),attempts=new Set<string>()
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',maxSources:25,searchCallsTotal:7,searchCallsAtLastBuild:4,
  lastGateFailures:[{gate:'review_source_coverage',repairTools:[],blockers:['missing reviews']}]})
 expect(discoveryRecoveryStep(ws,dir,25,attempts)?.name).toBe('build_corpus')
 expect(discoveryRecoveryStep(ws,dir,25,attempts)).toBeUndefined()
 ensureResearchRunSpec(ws,dir,{searchCallsAtLastBuild:7})
 expect(discoveryRecoveryStep(ws,dir,25,new Set())).toBeUndefined()
})

it('reads the available works when discovery is exhausted below the requested floor',()=>{
  const ws=workspace()
  ensureResearchRunSpec(ws,dir,{state:'CORPUS_READY',screenParams:{question:'Evaluation'},maxSources:10})
  saveCorpus(ws,Array.from({length:10},(_,i)=>({id:String(i),title:'Paper '+i,url:'https://example.org/'+i,
    screeningStatus:i<2?'selected':'rejected',readStatus:'queued'})) as any,dir)
  const step=nextDiskStep(ws,dir,{...brief,deep:true,maxSources:10},batch('screen_corpus','OK',{screened:true}))
  expect(step).toMatchObject({name:'read_full_text_batch',args:{limit:2}})
})

it.each(['READING','EVIDENCE'] as const)('continues downloading after one priority review in %s',state=>{
 const ws=workspace()
 const entries=Array.from({length:4},(_,i)=>sourceToCorpusEntry({title:i?'Study '+i:'A systematic review',url:'https://example.org/'+i,sourceTool:'search_arxiv'}))
 entries.forEach(c=>{c.screeningStatus='selected'})
 entries[0].readStatus='read'
 saveCorpus(ws,entries,dir)
 ensureResearchRunSpec(ws,dir,{state,screenParams:{question:'Evaluation',minSelected:4}})
 const history=batch('read_corpus_item')
 expect(nextDiskStep(ws,dir,deep,history)?.name).toBe('read_full_text_batch')
 expect(nextDiskStep(ws,dir,{...deep,planReview:true},history)).toBeUndefined()
 entries.slice(1).forEach(c=>{c.readStatus='failed'})
 saveCorpus(ws,entries,dir)
 expect(nextDiskStep(ws,dir,deep,history)).toBeUndefined()
})

it('reports new URLs from receipts, leaving failed searches and unrelated runs out',async()=>{
 const {recentSearchYield}=await import('../electron/disk-research')
 const search=(output_dir:string,sources?:number)=>[
   {role:'assistant',tool_calls:[{id:'one',function:{name:'search_arxiv',arguments:JSON.stringify({query:'term',output_dir})}}]},
   {role:'tool',tool_call_id:'one',content:'Found 30 papers',[researchEffect]:{sources}},
 ]
 expect(recentSearchYield([search(dir,0),search(dir),search('other',20),search(dir,3)],dir)).toEqual([
   ['search_arxiv','term',0],['search_arxiv','term',3]])
})

it('keeps discovery open below target and gives uncovered questions one extra turn within budget',()=>{
 const ws=workspace()
 const entries=Array.from({length:4},(_,i)=>sourceToCorpusEntry({title:i?'Study '+i:'A systematic review',url:'https://example.org/'+i,sourceTool:'search_arxiv'}))
 entries.forEach(c=>{c.screeningStatus='selected';c.subQuestions=['Q1']})
 ensureResearchRunSpec(ws,dir,{state:'CORPUS_READY',screenParams:{question:'Evaluation',minSelected:4}})
 const settings={...deep,maxSources:8}
 const history=batch('build_corpus','scored',{built:true})
 const turn={offered:false,questions:[] as string[]}
 saveCorpus(ws,entries.slice(0,3),dir)
 expect(nextDiskStep(ws,dir,settings,history,turn)).toBeUndefined()
 expect(turn.offered).toBe(false)
 saveCorpus(ws,entries,dir)
 expect(nextDiskStep(ws,dir,settings,history,turn)).toBeUndefined()
 expect(turn.questions).toEqual(['Q2'])
 expect(diskResearchView(history,ws,dir,settings,turn.questions).at(-1)?.content).toContain('one targeted search batch for Q2')
 expect(nextDiskStep(ws,dir,settings,history,turn)?.name).toBe('read_corpus_item')
 expect(nextDiskStep(ws,dir,{...settings,maxSources:4},history,{offered:false,questions:[]})?.name).toBe('read_corpus_item')
})

it('merges new discoveries when a search invalidates the last failed gates and restores EVIDENCE',async()=>{
 const ws=workspace()
 const {discoveryRecoveryStep}=await import('../electron/disk-research')
 const {refreshResearchRunSpec}=await import('../electron/research-workflow')
 fs.writeFileSync(path.join(ws,dir,'evidence.jsonl'),JSON.stringify({id:'c',claim:'Saved result',status:'supported',sourceIdxs:[]})+'\n')
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',searchCallsTotal:11,searchCallsAtLastBuild:9,maxSources:90})
 const refreshed=refreshResearchRunSpec(ws,dir)
 expect(refreshed.state).toBe('EVIDENCE')
 expect(refreshed.allowedActions).toContain('build_corpus')
 const attempts=new Set<string>()
 expect(discoveryRecoveryStep(ws,dir,40,attempts)?.name).toBe('build_corpus')
 expect(discoveryRecoveryStep(ws,dir,40,attempts)).toBeUndefined()
 ensureResearchRunSpec(ws,dir,{searchCallsAtLastBuild:11})
 expect(refreshResearchRunSpec(ws,dir).allowedActions).not.toContain('build_corpus')
})

it('reopens discovery via current checks after a merge still leaves selection short',()=>{
 const ws=workspace()
 const entries=Array.from({length:3},(_,i)=>sourceToCorpusEntry({title:'Study '+i,url:'https://example.org/'+i,sourceTool:'search_arxiv'}))
 entries.forEach(c=>{c.screeningStatus='selected';c.readStatus='read'})
 saveCorpus(ws,entries,dir)
 fs.writeFileSync(path.join(ws,dir,'evidence.jsonl'),JSON.stringify({id:'c',claim:'Saved result',status:'supported',sourceIdxs:[]})+'\n')
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE',screenParams:{question:'Evaluation',minSelected:4}})
 expect(nextDiskStep(ws,dir,deep,batch('build_corpus','scored',{built:true}))?.name).toBe('run_quality_gates')
 expect(nextDiskStep(ws,dir,deep,batch('build_corpus','failed'))).toBeUndefined()
 expect(nextDiskStep(ws,dir,deep,batch('run_quality_gates'))).toBeUndefined()
})

it('reminds discovery of earlier index and query pairs after more than one batch',()=>{
 const ws=workspace()
 const signatures=Array.from({length:18},(_,i)=>'search_arxiv|topic '+i+'||2026')
 ensureResearchRunSpec(ws,dir,{state:'PLANNED',searchSignatures:signatures})
 const view=diskResearchView([{role:'user',content:deepKickoff}],ws,dir,deep)
 expect(view.at(-1)?.content).toContain('["search_arxiv","topic 0"]')
 expect(view.at(-1)?.content).toContain('topic 17')
})

it('keeps explicit plan constraints next to planning, with no discovery instructions before approval',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'INIT'})
 const content=deepKickoff.replace('checkpoints: none','checkpoints: plan')+'\nExtra directions: Сформулируй два подвопроса.\nRun this as a managed investigation.'
 const view=diskResearchView([{role:'user',content}],ws,dir,diskBrief(content,dir)!)
 const last=view.at(-1)!.content
 expect(last).toContain('Сформулируй два подвопроса')
 expect(last).toContain('plan_research')
 expect(last).not.toContain('Search allowed indexes now')
})

it('prioritizes a new unread assignment after a merge instead of reopening the same shortfall',()=>{
 const ws=workspace()
 const entries=Array.from({length:3},(_,i)=>sourceToCorpusEntry({title:'Paper '+i,url:'https://example.org/'+i,sourceTool:'search_arxiv'}))
 entries.forEach((c,i)=>Object.assign(c,{screeningStatus:'selected',readStatus:i===2?'not_read':'read',subQuestions:[i===2?'Q2':'Q1']}))
 saveCorpus(ws,entries,dir)
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE',screenParams:{question:'Evaluation',minSelected:4}})
 saveEvidence(ws,entries.slice(0,2).map((e,i)=>({
   id:'claim'+i,claim:'Different measure '+i,status:'supported',support:'supports',sourceIdxs:[],
   confidence:'high',corpusIds:[e.id],planItemId:'Q1',createdAt:1
 })),dir)
 const settings={...deep,reads:2}
 const history=batch('build_corpus','scored',{built:true})
 expect(nextDiskStep(ws,dir,settings,history)).toMatchObject({name:'read_corpus_item',args:{id:entries[2].id}})
 expect(diskResearchView(history,ws,dir,settings).at(-1)?.content).toContain('read_corpus_item id='+entries[2].id)
 expect(nextDiskStep(ws,dir,settings,batch('build_corpus','failure'))).toBeUndefined()
 saveCorpus(ws,[...entries,{...entries[2],id:'other',title:'Other study',url:'https://example.org/other'}],dir)
 expect(nextDiskStep(ws,dir,settings,history)).toMatchObject({name:'read_full_text_batch',args:{limit:2}})
})

it('does not send forbidden search providers in a repair prompt',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',allowedSearchTools:['search_arxiv'],
   lastGateFailures:[{gate:'selected_corpus_minimum',blockers:['missing'],repairTools:[]}]})
 const tail=diskResearchView([{role:'user',content:deepKickoff}],ws,dir,deep).at(-1)!.content!
 const allowed=tail.split('Allowed next tools: ')[1].split('\n')[0]
 expect(allowed).toContain('search_arxiv')
 expect(allowed).not.toContain('search_openalex')
})

it('inspects each viable borderline item at most once after selection exhausts its budget',async()=>{
 const {reviewRepairStep}=await import('../electron/disk-research')
 const ws=workspace(),attempts=new Set<string>()
 const entries=Array.from({length:3},(_,i)=>sourceToCorpusEntry({title:'Paper '+i,url:'https://example.org/'+i,sourceTool:'search_arxiv'}))
 entries.forEach((c,i)=>Object.assign(c,{screeningStatus:'needs_review',semanticOnTopic:i!==0,semanticRelevanceScore:48-i}))
 saveCorpus(ws,entries,dir)
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',maxSources:4,screenParams:{question:'Evaluation',minSelected:2},
   lastGateFailures:[{gate:'selected_corpus_minimum',blockers:['gap'],repairTools:[]}]})
 const inspect=()=>reviewRepairStep(ws,dir,['run_quality_gates'],attempts,true)
 expect(inspect()).toBeUndefined()
 ensureResearchRunSpec(ws,dir,{maxSources:3})
 expect(inspect()).toMatchObject({name:'read_corpus_item',args:{id:entries[1].id}})
 expect(inspect()).toMatchObject({name:'read_corpus_item',args:{id:entries[2].id}})
 expect(inspect()).toBeUndefined()
})

it('asks for only the outstanding merge when a saved search is pending',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'PLANNED',searchCallsTotal:2,searchCallsAtLastBuild:1})
 const tail=diskResearchView([{role:'user',content:deepKickoff}],ws,dir,deep).at(-1)?.content
 expect(tail).toContain('merge pending results')
 expect(tail).not.toContain('Search allowed indexes now')
})

it('points to the first line missing from the compact research view after a large article read',()=>{
 const ws=workspace()
 const content='[paper.md] (359 lines) SHA256: '+'a'.repeat(64)+' showing lines 40-159:\n'+
   Array.from({length:120},(_,i)=>(i+40)+'|'+'word '.repeat(22)).join('\n')
 const view=diskResearchView([{role:'user',content:kickoff},
  {role:'assistant',tool_calls:[{id:'a',type:'function',function:{name:'read_file',arguments:'{}'}}]},
  {role:'tool',tool_call_id:'a',content}],ws,dir,brief)
 const read=view.find(m=>m.role==='tool')!.content!
 const last=Number([...read.matchAll(/^(\d+)\|/gm)].at(-1)![1])
 expect(last).toBeGreaterThan(40)
 expect(read.length).toBeLessThanOrEqual(4500)
 expect(read).toContain('Next unread line: '+(last+1)+'.')
})

it('tries an eligible replacement for a failed download before exhausting discovery, without pinning it',async()=>{
 const {reviewRepairStep}=await import('../electron/disk-research')
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',maxSources:25,screenParams:{question:'Evaluation',minSelected:2},
  lastGateFailures:[{gate:'high_priority_availability',blockers:['HTTP 403']} as any]})
 const entries=['missing','candidate','excluded'].map((id,i)=>({
   id,title:'Study '+id,url:'https://example.org/'+id,tags:[],screeningStatus:i?'needs_review':'selected',readPriority:'high',
   readStatus:i?'not_read':'failed',semanticRelevanceScore:i===2?90:41,semanticOnTopic:i!==2,
 }))
 saveCorpus(ws,entries as any,dir)
 const tried=new Set<string>()
 const next=()=>reviewRepairStep(ws,dir,['run_quality_gates'],tried,true)
 expect(next()).toMatchObject({name:'read_corpus_item',args:{id:'candidate'}})
 expect(next()).toBeUndefined()
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE',lastGateFailures:[]})
 const recheck=()=>reviewRepairStep(ws,dir,['screen_corpus'],tried,true)
 expect(recheck()?.name).toBe('run_quality_gates')
 expect(recheck()).toBeUndefined()
})

it('offers a contiguous passage beyond the abstract without using prior rejections, bibliography or excluded works',async()=>{
 const {questionPassages}=await import('../electron/research-passages')
 const ws=workspace()
 const candidate=sourceToCorpusEntry({title:'Evaluation of models',url:'https://example.org/study',sourceTool:'search_arxiv'})
 const paper={...candidate,screeningStatus:'selected',readStatus:'read',status:'read',localPath:dir+'/paper.md'} as const
 const actual='The weather model was evaluated on extreme events in coastal regions. None of the tested systems improved the forecast.'
 const rejected='A review of extreme weather events and weather model forecasts was planned for next year. The authors did not run experiments.'
 const ref='Extreme weather model forecasts for events. Other work in the bibliography should never be offered as a direct observation.'
 fs.writeFileSync(path.join(ws,paper.localPath),['Overview. '.repeat(910),rejected,actual,'## References',ref].join('\n\n'))
 const rows=[{id:'row',claim:'Excluded',quote:rejected,planItemId:'Q2',status:'needs_review',deferredReason:'context',
   corpusIds:[paper.id],sourceIdxs:[],confidence:'low',support:'supports',createdAt:1} as const]
 const leads=questionPassages(ws,'Q2','weather model extreme events',[paper,{...paper,id:'other',url:'https://example.org/other',pinnedStatus:'rejected'}],
   rows.map(row=>({...row,corpusIds:[paper.id],sourceIdxs:[]})))
 expect(leads.map(e=>[e.corpus_id,e.passage])).toEqual([[paper.id,actual]])
})

it('can find a separate method in a cited paper without recycling its abstract',async()=>{
 const {questionPassages}=await import('../electron/research-passages')
 const ws=workspace()
 const candidate=sourceToCorpusEntry({title:'Training adapters',url:'https://example.org/study',sourceTool:'search_arxiv'})
 const paper={...candidate,screeningStatus:'selected',readStatus:'read',status:'read',localPath:dir+'/paper.md'} as const
 const abstract='The hypernetwork uses SFT to train a language model. We compare several hypernetwork configurations for SFT and alignment.'
 const method='To integrate the hypernetwork-generated adapters we minimize a supervised fine-tuning loss over the datasets and their contextual descriptors.'
 const row={id:'row',claim:'Uses SFT',quote:abstract,planItemId:'Q2',status:'supported' as const,
   corpusIds:[paper.id],sourceIdxs:[],confidence:'high' as const,support:'supports' as const,createdAt:1}
 const leads=()=>questionPassages(ws,'Q2','hypernetwork SFT alignment',[paper],[row]).map(e=>e.passage)
 fs.writeFileSync(path.join(ws,paper.localPath),abstract)
 expect(leads()).toEqual([])
 fs.writeFileSync(path.join(ws,paper.localPath),[abstract,method].join('\n\n'))
 expect(leads()).toEqual([method])
})

it('retrieves measured results from appendices after the bibliography, excluding bibliography subsections',async()=>{
 const {questionPassages}=await import('../electron/research-passages')
 const ws=workspace()
 const candidate=sourceToCorpusEntry({title:'Learning from multiple tasks',url:'https://example.org/study',sourceTool:'search_arxiv'})
 const paper={...candidate,screeningStatus:'selected',readStatus:'read',status:'read',localPath:dir+'/paper.md'} as const
 const actual='We measured backward transfer across tasks. Fixed models showed positive transfer but trainable models showed negative transfer across the same tasks.'
 const earlier='The first task was tested for transfer. Details are provided later in our study in the additional experimental observations.'
 const reference='Hypernetwork skill transfer cross-task generalization. This reference matches every query term but it is not evidence.'
 const passages=()=>questionPassages(ws,'Q3','hypernetwork skill transfer cross-task generalization',[paper],[]).map(x=>x.passage)
 fs.writeFileSync(path.join(ws,paper.localPath),['## References','### Related articles',reference,'## Appendix C: Backward transfer',actual,'## Bibliography',reference].join('\r\n\r\n'))
 expect(passages()).toEqual([actual])
 fs.writeFileSync(path.join(ws,paper.localPath),[earlier,'## References',reference,'## Supplementary results: transfer\n'+actual].join('\n\n'))
 expect(passages()).toEqual([actual])
 fs.writeFileSync(path.join(ws,paper.localPath),['## References','### Related articles',reference].join('\n\n'))
 expect(passages()).toEqual([])
})

it('offers a bounded cross-question review with current hints and no rejected works',async()=>{
 const {stalledPassagePrompt}=await import('../electron/disk-research')
 const {parsePlan}=await import('../electron/planner')
 const ws=workspace()
 const [a,b]=parsePlan(ws,dir)
 const hints=[{question:a.text,query:'coastal weather'},{question:b.text,query:'backward transfer'}]
 ensureResearchRunSpec(ws,dir,{state:'GATES_FAILED',searchHints:hints,lastGateFailures:[{gate:'plan_section_coverage',passed:false,blockers:['Q1 Q2']}]})
 const sources=['coastal weather','backward transfer','excluded backward transfer'].map((topic,i)=>{
   const paper=sourceToCorpusEntry({title:topic,url:'https://example.org/'+i,sourceTool:'search_arxiv'})
   const localPath=dir+'/'+i+'.md'
   fs.writeFileSync(path.join(ws,localPath),'The test of '+topic+' was performed independently at three distinct scales. The proposed model did not outperform the baseline.')
   return {...paper,localPath,screeningStatus:'selected',status:'read',readStatus:'read',...(i===2?{pinnedStatus:'rejected'}:{})} as const
 })
 saveCorpus(ws,sources,dir)
 const prompt=stalledPassagePrompt(ws,dir,brief)
 expect(prompt).toContain('coastal weather')
 expect(prompt).toContain('backward transfer')
 expect(prompt).not.toContain('excluded backward transfer')
 writePlan(ws,'Evaluation',['Edited','New question'],dir)
 expect(stalledPassagePrompt(ws,dir,brief)).toBeUndefined()
})
