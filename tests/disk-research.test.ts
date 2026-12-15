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
function batch(name:string,result='OK'){
 return [{role:'assistant',tool_calls:[{id:name,function:{name,arguments:'{}'}}]},{role:'tool',tool_call_id:name,content:result}]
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
 expect(nextDiskStep(ws,dir,brief,batch('search_openalex','Found 3 OpenAlex paper(s)'))?.name).toBe('build_corpus')
 expect(nextDiskStep(ws,dir,brief,batch('build_corpus','Corpus updated: 3 added'))?.args).toMatchObject({min_selected:4,max_selected:5,research_kind:'academic',output_dir:dir})
 for (const msgs of [batch('search_openalex','Found 0 papers'),batch('fetch_url','[Denied]'),batch('search_arxiv','Error: unavailable'),batch('build_corpus','[Denied]'),batch('screen_corpus'),batch('search_web'),batch('unrelated'),[...batch('build_corpus'),{role:'user',content:'wait'}]]) {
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
 const fetch=batch('fetch_url','[cached]\nTitle: Paper 3\nURL: https://example.org/3')
 const view=diskResearchView(fetch,ws,dir,brief)
 expect(view.at(-1)?.content).toContain('Need 2 more')
 expect(view.at(-1)?.content).toContain('https://example.org/0')
 expect(nextDiskStep(ws,dir,brief,fetch)?.name).toBe('build_corpus')
 saveCorpus(ws,entries,dir)
 expect(nextDiskStep(ws,dir,brief,fetch)).toBeUndefined()
 expect(nextDiskStep(ws,dir,brief,batch('build_corpus','Semantic screening: scored 2 sources.\nCorpus updated: 2 added'))?.name).toBe('read_full_text_batch')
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
 const history=[{role:'user',content:deepKickoff},...batch('search_arxiv','Found 5 papers'+'x'.repeat(100000)),...batch('build_corpus','Corpus updated: 5 added'),...batch('screen_corpus','Screened 5 items')]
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
 const refused=batch('search_arxiv',SOURCE_LIMIT_NOTE)
 expect(repeatedBudgetRefusal([...refused,...batch('search_openalex',SOURCE_LIMIT_NOTE)])).toBe(true)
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
 const found=batch('search_openalex','Found 5 OpenAlex paper(s)')
 expect(nextDiskStep(ws,dir,deep,found)?.name).toBe('build_corpus')
 const correction=batch('record_evidence','Updated evidence C-1: supported')
 const mixed=[{role:'assistant',tool_calls:[...correction[0].tool_calls!,...found[0].tool_calls!]},correction[1],found[1]]
 expect(nextDiskStep(ws,dir,deep,mixed)?.name).toBe('build_corpus')
 expect(nextDiskStep(ws,dir,deep,correction)).toBeUndefined()
 expect(nextDiskStep(ws,dir,deep,[mixed[0],mixed[1],{...found[1],content:'Error: HTTP 429'}])).toBeUndefined()
 expect(nextDiskStep(ws,dir,deep,[mixed[0],{...correction[1],content:'Unknown claim'},mixed[2]])).toBeUndefined()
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
 const ok=batch('audit_research_run','Audit complete: 0 blocker(s), 0 warning(s).')
 expect(nextDiskStep(ws,dir,deep,ok)).toBeUndefined()
 saveEvidence(ws,entries.map((c,i)=>({
   id:'C-'+i,claim:'Example '+i,planItemId:i<2?'Q1':'Q2',sourceIdxs:[],corpusIds:[c.id],confidence:'high',support:'supports',status:'supported',createdAt:1
 })),dir)
 expect(nextDiskStep(ws,dir,deep,ok)).toMatchObject({name:'run_quality_gates',args:{min_selected:4,min_full_text_reads:3,evidence_per_section:2}})
 expect(nextDiskStep(ws,dir,deep,batch('audit_research_run','Audit complete: 0 blocker(s), 1 warning(s).'))).toBeUndefined()
 expect(nextDiskStep(ws,dir,deep,batch('audit_research_run','Audit complete: 1 blocker(s), 0 warning(s).'))).toBeUndefined()
 expect(nextDiskStep(ws,dir,{...deep,planReview:true},ok)).toBeUndefined()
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
 const tail=diskResearchView(history,ws,dir,deep).at(-1)!.content!
 expect(tail).toContain('Next: fill Q2 (2 missing)')
 expect(tail).toContain('Omit claim_id')
 expect(tail).not.toContain('Check coverage and run_quality_gates')
 expect(tail.indexOf('"corpus_id":"'+entries[3].id+'"')).toBeLessThan(tail.indexOf('"corpus_id":"'+entries[0].id+'"'))
 expect(nextDiskStep(ws,dir,deep,history)).toBeUndefined()
 saveEvidence(ws,rows.map((r,i)=>({...r,planItemId:i<2?'Q1':'Q2',sourceIdxs:[],corpusIds:[...r.corpusIds]})),dir)
 expect(nextDiskStep(ws,dir,deep,history)?.name).toBe('run_quality_gates')
})

it('reads a newly screened survey after the prior gate snapshot becomes stale',()=>{
 const ws=workspace()
 ensureResearchRunSpec(ws,dir,{state:'EVIDENCE',screenParams:{question:'Evaluation',minSelected:4}})
 const entry=sourceToCorpusEntry({title:'A survey of evaluation',url:'https://example.org/survey',sourceTool:'search_arxiv'})
 entry.screeningStatus='selected'
 saveCorpus(ws,[entry],dir)
 const history=batch('build_corpus','Semantic screening: scored 1 source.\nCorpus updated: 1 added')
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
 const project=(result:string)=>diskResearchView(batch('record_evidence',result),ws,dir,deep)
 const view=project('Updated evidence C-1: supported, confidence=high')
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
