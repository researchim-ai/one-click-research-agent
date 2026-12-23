import { it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { runQualityGates, writeQualityGateSnapshot, isResearchReportReady, isQualityGateSnapshotFresh } from '../electron/quality-gates'
import { executeTool } from '../electron/tools'
import { ensureResearchRunSpec, applyGateEscapeValve, inferResearchWorkflowState } from '../electron/research-workflow'
import { repairEvidenceQuotes, recordEvidence, loadEvidence, verifyClaims, normalizeClaimKey } from '../electron/evidence'
import { getSourceTracker, SourceTracker } from '../electron/sources'
import { comparisonBlock, synthesisEvidence, hasGroundedSynthesisCitations } from '../electron/report-grounding'

let ws: string
const out='.research/run'
const passed=[{gate:'claim_support',passed:true,blockers:[],warnings:[]}]
beforeEach(()=>{ws=fs.mkdtempSync(path.join(os.tmpdir(),'research-integrity-'));fs.mkdirSync(path.join(ws,out),{recursive:true})})
afterEach(()=>fs.rmSync(ws,{recursive:true,force:true}))
function write(file:string,text:string){fs.writeFileSync(path.join(ws,out,file),text)}
function corpus(){
  const entry={id:'known',title:'Observed trial',url:'https://example.invalid/known',snippet:'The trial enrolled exactly 120 participants and measured a 10% change.',status:'read',readStatus:'read',screeningStatus:'selected',score:80,topicalPrecisionScore:80,year:2026,tier:'primary',tags:[],addedAt:0,updatedAt:0,localPath:`${out}/source.md`}
  write('source.md',entry.snippet);write('corpus.jsonl',JSON.stringify(entry)+'\n');return entry
}
it('keeps canonical citation indices stable when the same URL is discovered twice',()=>{
  const t=new SourceTracker(),s={title:'source',url:'https://example.invalid/s',sourceTool:'search_web'}
  expect(t.add(s)).toBe(1);expect(t.add(s)).toBe(1);expect(t.count()).toBe(1)
})
it('does not count another research run’s session discoveries as this run’s corpus',()=>{
  const id='run-scope-'+ws;for(let i=0;i<5;i++)getSourceTracker(id).add({title:'elsewhere',url:`https://example.invalid/${i}`,sourceTool:'search_web'})
  const r=runQualityGates(ws,id,{outputDir:out,minSources:5})
  expect(r.results.find(r=>r.gate==='source_coverage')!.passed).toBe(false)
})
it.each(['quality-gates.json','report.md','corpus.jsonl','fulltext/paper.md'])('blocks generic write/edit/append/delete of authoritative %s, including symlink aliases',file=>{
  const target=path.join(ws,out,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,'original')
  let aliasRelative = 'alias.txt'
  if (process.platform === 'win32') {
    // Junctions exercise realpath protection without requiring symlink privileges.
    const aliasDir = path.join(ws, 'alias-directory')
    fs.symlinkSync(path.dirname(target), aliasDir, 'junction')
    aliasRelative = path.join('alias-directory', path.basename(target))
  } else fs.symlinkSync(target, path.join(ws, aliasRelative))
  for(const name of ['write_file','edit_file','append_file','delete_file'])for(const p of [`${out}/${file}`,aliasRelative]) {
    const result=executeTool(name,{path:p,content:'forged',old_string:'original',new_string:'forged'},ws)
    expect(result).toContain('authoritative research artifact is blocked')
    expect(fs.readFileSync(target,'utf8')).toBe('original')
  }
})
it('preserves explicit run thresholds when a report refresh omits the arguments',()=>{
  corpus();ensureResearchRunSpec(ws,out,{thresholds:{minSources:17,minSelected:12,minFullTextReads:9,requireQualityPass:true}})
  const text=executeTool('run_quality_gates',{output_dir:out},ws)
  expect(text).toContain('17')
  const spec=JSON.parse(fs.readFileSync(path.join(ws,out,'run.json'),'utf8'))
  expect(spec.thresholds).toMatchObject({minSources:17,minSelected:12,minFullTextReads:9,requireQualityPass:true})
})
it('does not silently waive required-quality failures after repeated stalled attempts',()=>{
  ensureResearchRunSpec(ws,out,{thresholds:{requireQualityPass:true}})
  const failed=[{gate:'selected_corpus_minimum',passed:false,score:20,blockers:['Only one of five sources'],warnings:[]}]
  for(let i=0;i<10;i++)expect(applyGateEscapeValve(ws,out,failed).results[0].passed).toBe(false)
})
it('cannot waive away an entirely missing evidence base',()=>{
  ensureResearchRunSpec(ws,out)
  for(let i=0;i<10;i++){
    const raw=runQualityGates(ws,undefined,{outputDir:out}).results
    const adjusted=applyGateEscapeValve(ws,out,raw).results
    expect(adjusted.find(r=>r.gate==='evidence_base_integrity')!.passed).toBe(false)
  }
})
it('invalidates completion when the plan, thresholds or a source artifact changes',()=>{
  corpus();write('report.md','# Draft');writeQualityGateSnapshot(ws,out,passed)
  expect(isResearchReportReady(ws,out)).toBe(true)
  write('plan.md','- [ ] Q1. New research question')
  expect(isResearchReportReady(ws,out)).toBe(false)
  writeQualityGateSnapshot(ws,out,passed);ensureResearchRunSpec(ws,out,{thresholds:{minSelected:100}})
  expect(isQualityGateSnapshotFresh(ws,out)).toBe(false)
  writeQualityGateSnapshot(ws,out,passed);write('source.md','The original quotation was removed.')
  expect(isResearchReportReady(ws,out)).toBe(false)
  expect(inferResearchWorkflowState(ws,out)).toBe('GATES_PENDING')
  writeQualityGateSnapshot(ws,out,passed);write('report.md','# A changed, unverified final report')
  expect(isResearchReportReady(ws,out)).toBe(false)
})
it('surfaces failed automatic synthesis instead of certifying template-only report structure',()=>{
  corpus();write('report.md','# Report\n\n## Summary\nSource-backed findings.')
  write('synthesis-attempts.json',JSON.stringify({status:'failed',attempts:[]}))
  const gate=runQualityGates(ws,undefined,{outputDir:out}).results.find(r=>r.gate==='final_report_structure')!
  expect(gate.passed).toBe(false)
  expect(gate.blockers.join(' ')).toContain('Automatic synthesis failed')
  expect(gate.synthesisFailed).toBe(true)
})
it('does not equate an existing report with passing checks',()=>{
  write('report.md','# Draft');expect(inferResearchWorkflowState(ws,out)).toBe('GATES_PENDING')
  writeQualityGateSnapshot(ws,out,[{...passed[0],passed:false,blockers:['Unverified claim']}])
  expect(inferResearchWorkflowState(ws,out)).toBe('GATES_FAILED')
})
it.each([
  ['nonexistent',['fabricated'],'The trial enrolled exactly 120 participants'],
  ['invented quotation',['known'],'The trial enrolled 9000 participants'],
])('rejects %s evidence even when its model-reported status is supported',(_,ids,quote)=>{
  corpus();recordEvidence(ws,'A trial result',[],{outputDir:out,corpusIds:ids,quote}as any)
  expect(verifyClaims(ws,undefined,out)).toContain('0/1 claims pass')
  expect(runQualityGates(ws,undefined,{outputDir:out}).results.find(r=>r.gate==='claim_support')!.passed).toBe(false)
})
it('accepts a real source passage while explicitly limiting verification to provenance',()=>{
  const e=corpus();recordEvidence(ws,'The trial enrolled 120 participants',[],{outputDir:out,corpusIds:[e.id],quote:e.snippet}as any)
  expect(verifyClaims(ws,undefined,out)).toContain('1/1 claims pass basic provenance checks (not semantic entailment)')
})
it('does not auto-promote a needs_review claim on loading',()=>{
  write('evidence.jsonl',JSON.stringify({id:'c',claim:'Unverified',status:'needs_review',support:'supports',sourceIdxs:[1],corpusIds:['known']})+'\n')
  expect(loadEvidence(ws,out)[0].status).toBe('needs_review')
})
it('does not merge different long claims or erase non-Latin claim text',()=>{
  const prefix='The same experimental setup was used. '.repeat(10)
  recordEvidence(ws,prefix+'The measured value was 120.',[],{outputDir:out,corpusIds:['known']}as any)
  recordEvidence(ws,prefix+'The measured value was 9000.',[],{outputDir:out,corpusIds:['known']}as any)
  expect(loadEvidence(ws,out)).toHaveLength(2)
  expect(normalizeClaimKey('研究结果甲')).not.toBe(normalizeClaimKey('研究结果乙'))
})
it('rejects a fake full-text-read flag and checks dates independently of screening prose',()=>{
  const e=corpus();fs.unlinkSync(path.join(ws,out,'source.md'))
  ensureResearchRunSpec(ws,out,{screenParams:{question:'trial',strictDateRange:true,fromDate:'2025-01-01',toDate:'2025-12-31'}})
  const r=runQualityGates(ws,undefined,{outputDir:out}).results
  expect(r.find(r=>r.gate==='full_text_artifact_integrity')!.passed).toBe(false)
  expect(r.find(r=>r.gate==='date_range_compliance')!.passed).toBe(false)
  expect(e.year).toBe(2026)
})
it('uses a balanced synthesis sample and rejects invented links or uncited takeaways',()=>{
  const evidence=synthesisEvidence([Array.from({length:100},(_,i)=>'Q1-'+i),['Q2-contradiction']],s=>s+' [known](https://example.invalid/known)',200)
  expect(evidence).toContain('Q2-contradiction')
  expect(evidence).toContain('of 101 supplied claims')
  expect(hasGroundedSynthesisCitations(['Observed [known](https://example.invalid/known)'],'Conclusion [known](https://example.invalid/known)',evidence)).toBe(true)
  expect(hasGroundedSynthesisCitations(['Uncited conclusion'],'',evidence)).toBe(false)
  expect(hasGroundedSynthesisCitations(['Invented [wrong](https://invented.invalid)'],'',evidence)).toBe(false)
})

it('invalidates old gates when the discovery whitelist changes and rejects selected sources outside it', () => {
  corpus()
  ensureResearchRunSpec(ws, out, { allowedSearchTools: ['search_arxiv'] })
  writeQualityGateSnapshot(ws, out, passed)
  expect(isQualityGateSnapshotFresh(ws, out)).toBe(true)
  ensureResearchRunSpec(ws, out, { allowedSearchTools: ['search_openalex'] })
  expect(isQualityGateSnapshotFresh(ws, out)).toBe(false)
  const result = runQualityGates(ws, undefined, { outputDir: out })
  expect(result.results.find(g => g.gate === 'allowed_search_sources')?.passed).toBe(false)
})
it('restores only unambiguous exact source IDs before validating a model synthesis',async()=>{
  const {parseGroundedSynthesis,restoreSynthesisCitationLinks}=await import('../electron/report-grounding')
  const evidence='Known [abcdef1234](https://example.invalid/paper)'
  const raw=JSON.stringify({tldr:['Результат [abcdef1234].'],conclusion:'Ограниченный вывод [abcdef1234].'})
  const result=parseGroundedSynthesis(raw,evidence)
  expect(result.tldr[0]).toContain('[abcdef1234](https://example.invalid/paper)')
  expect(hasGroundedSynthesisCitations(result.tldr,result.conclusion,evidence)).toBe(true)
  expect(()=>parseGroundedSynthesis(JSON.stringify({tldr:['Верный [abcdef1234], но выдуман [0000000000].'],conclusion:'Вывод [abcdef1234].'}),evidence)).toThrow('unknown source')
  expect(()=>parseGroundedSynthesis(raw,evidence+'\n[abcdef1234](https://example.invalid/another)')).toThrow('unknown source')
  const both=evidence+' [1234567890](https://example.invalid/second)'
  const grouped=(id:string)=>JSON.stringify({tldr:['Итог [abcdef1234, '+id+'].'],conclusion:'Вывод [1234567890; abcdef1234].'})
  expect(parseGroundedSynthesis(grouped('1234567890'),both).tldr[0]).toBe('Итог [abcdef1234](https://example.invalid/paper), [1234567890](https://example.invalid/second).')
  expect(()=>parseGroundedSynthesis(grouped('0000000000'),both)).toThrow('unknown source')
  expect(()=>parseGroundedSynthesis(grouped('1234567890'),both+' [1234567890](https://example.invalid/conflict)')).toThrow('unknown source')
  expect(restoreSynthesisCitationLinks('Claim [C-abcdef1234] stays a claim ID.',evidence)).toBe('Claim [C-abcdef1234] stays a claim ID.')
  expect(()=>parseGroundedSynthesis('{"tldr":["cut off',evidence)).toThrow('Missing synthesis JSON')
})
it('canonicalizes a model citation label only through an exact unique supplied URL',async()=>{
 const {parseGroundedSynthesis}=await import('../electron/report-grounding')
 const evidence='[C-claim-a] Trial A: 120 participants. [aaaaaaaaaa](https://example.invalid/a)\n[C-claim-b] Trial B: 80 participants. [bbbbbbbbbb](https://example.invalid/b)'
 const result=parseGroundedSynthesis(JSON.stringify({tldr:['Trial A: 120 [C-claim-a](https://example.invalid/a).','Trial B: 80 [Trial B](https://example.invalid/b).'],conclusion:'Results conflict [C-claim-a](https://example.invalid/a) [C-claim-b](https://example.invalid/b).'}),evidence)
 expect(result.tldr).toEqual(['Trial A: 120 [aaaaaaaaaa](https://example.invalid/a).','Trial B: 80 [bbbbbbbbbb](https://example.invalid/b).'])
 expect(hasGroundedSynthesisCitations(result.tldr,result.conclusion,evidence)).toBe(true)
})
it.each([
 ['Unknown URL','[C-claim](https://example.invalid/invented)','[aaaaaaaaaa](https://example.invalid/a)'],
 ['Invented source ID','[0000000000](https://example.invalid/a)','[aaaaaaaaaa](https://example.invalid/a)'],
 ['Invented uppercase source ID','[DEADBEEF00](https://example.invalid/a)','[aaaaaaaaaa](https://example.invalid/a)'],
 ['Known ID with another source URL','[aaaaaaaaaa](https://example.invalid/b)','[aaaaaaaaaa](https://example.invalid/a) [bbbbbbbbbb](https://example.invalid/b)'],
 ['Bare claim ID','[C-claim]','[C-claim] Known [aaaaaaaaaa](https://example.invalid/a)'],
 ['Bare claim alongside a valid source','[aaaaaaaaaa](https://example.invalid/a) [C-ae596029]','[aaaaaaaaaa](https://example.invalid/a)'],
 ['Ambiguous URL','[Trial A](https://example.invalid/a)','[aaaaaaaaaa](https://example.invalid/a) [bbbbbbbbbb](https://example.invalid/a)'],
])('rejects %s instead of guessing a citation',async(_name,citation,evidence)=>{
 const {parseGroundedSynthesis}=await import('../electron/report-grounding')
 expect(()=>parseGroundedSynthesis(JSON.stringify({tldr:['Finding '+citation],conclusion:'Conclusion '+citation}),evidence)).toThrow('unknown source')
})
it('recognizes Russian continuation controls with Unicode word boundaries',async()=>{
 const {isResearchResumeMessage,isCompactResumeMessage}=await import('../electron/research-resume')
 for(const text of ['Продолжай','Продолжи исследование','продолжайте, пожалуйста','continue research'])expect(isResearchResumeMessage(text)).toBe(true)
 expect(isResearchResumeMessage('продолжительность исследования')).toBe(false)
 expect(isCompactResumeMessage('продолжай меленький')).toBe(true)
 expect(isCompactResumeMessage('продолжи компактно')).toBe(true)
})
it('persists user quality policy and cannot lower its minima or switch research kind through tool arguments',async()=>{
  const {managedKickoffThresholds}=await import('../electron/research-resume')
  const kickoff=`# Start managed research run\nMinimum selected sources: 12\nMinimum full-text reads: 8\nEvidence per plan section: 2\nRequire quality pass before report: yes\nResearch artifact directory: ${out}\n- run_quality_gates: research_kind: 'academic'.`
  const requested=managedKickoffThresholds(kickoff,out)!
  expect(requested).toEqual({minSelected:12,minFullTextReads:8,evidencePerSection:2,requireQualityPass:true,researchKind:'academic'})
  expect(managedKickoffThresholds(kickoff,'.research/other')).toBeNull()
  expect(managedKickoffThresholds('[Runtime observations]\n'+kickoff,out)).toBeNull()
  ensureResearchRunSpec(ws,out,{requestedThresholds:requested})
  for(let i=0;i<8;i++){
    const result=executeTool('run_quality_gates',{output_dir:out,min_selected:1,min_full_text_reads:0,evidence_per_section:0,research_kind:'general'},ws)
    expect(result).not.toContain('Downgraded to warnings')
  }
  const spec=JSON.parse(fs.readFileSync(path.join(ws,out,'run.json'),'utf8'))
  expect(spec.thresholds).toMatchObject(requested)
  expect(spec.requestedThresholds).toEqual(requested)
  const gates=JSON.parse(fs.readFileSync(path.join(ws,out,'quality-gates.json'),'utf8'))
  expect(gates.results.find((f:any)=>f.gate==='selected_corpus_minimum').passed).toBe(false)
})

it('repairs a failing claim by stable id when its text or plan section changes and rejects stitched quotations immediately',()=>{
  const entry=corpus()
  executeTool('record_evidence',{claim:'An earlier overstatement.',corpus_ids:entry.id,plan_item_id:'Q5',output_dir:out},ws)
  const id=loadEvidence(ws,out)[0].id
  const bad=executeTool('record_evidence',{claim_id:id,claim:'Revised observed result.',quote:'The trial enrolled ... a 10% change.',output_dir:out},ws)
  expect(bad).toContain('needs_review');expect(bad).toContain('ONE contiguous verbatim quote')
  expect(loadEvidence(ws,out)).toHaveLength(1)
  const good=executeTool('record_evidence',{claim_id:id,claim:'The trial enrolled 120 participants.',plan_item_id:'Q4',quote:entry.snippet,output_dir:out},ws)
  expect(good).toContain('Updated evidence '+id+': supported')
  expect(loadEvidence(ws,out)).toMatchObject([{id,claim:'The trial enrolled 120 participants.',planItemId:'Q4',corpusIds:[entry.id],quote:entry.snippet,status:'supported'}])
  expect(executeTool('record_evidence',{claim_id:'C-missing',claim:'Never create this.',output_dir:out},ws)).toContain('does not exist')
  expect(loadEvidence(ws,out)).toHaveLength(1)
})

it('accepts typographic quote glyph differences while rejecting changed numbers or omitted interior text',()=>{
  const entry=corpus()
  entry.snippet='The model’s “success” rate reaches 88.76% after 30 updates.'
  write('source.md',entry.snippet);write('corpus.jsonl',JSON.stringify(entry)+'\n')
  const quote='The model\'s "success" rate reaches 88.76% after 30 updates.'
  const base={claim:'Observed success rate.',corpus_ids:entry.id,output_dir:out}
  expect(executeTool('record_evidence',{...base,quote},ws)).toContain(': supported')
  const id=loadEvidence(ws,out)[0].id
  expect(executeTool('record_evidence',{...base,claim_id:id,quote:quote.replace('88.76','98.76')},ws)).toContain(': needs_review')
  expect(executeTool('record_evidence',{...base,claim_id:id,quote:'The model\'s ... 30 updates.'},ws)).toContain(': needs_review')
})

it('never counts DOI and versioned arXiv aliases as independent selected review sources',()=>{
  const entry=corpus()
  const a={...entry,id:'arxiv',arxivId:'2611.12345v2',url:'https://arxiv.org/abs/2611.12345v2',publicationType:'survey'}
  const b={...entry,id:'doi',arxivId:undefined,doi:'10.48550/arXiv.2611.12345',url:'https://doi.org/10.48550/arXiv.2611.12345',publicationType:'survey'}
  write('corpus.jsonl',[a,b].map(e=>JSON.stringify(e)).join('\n'))
  const results=runQualityGates(ws,undefined,{outputDir:out,minSources:1,minEvidence:0,minSelected:2,minReviewLike:2,requirePlanCompletion:false} as any).results
  expect(results.find(r=>r.gate==='selected_corpus_minimum')?.passed).toBe(false)
  expect(results.find(r=>r.gate==='review_source_coverage')?.passed).toBe(false)
  expect(results.find(r=>r.gate==='review_source_coverage')?.blockers[0]).toContain('Only 1 selected')
})

it('rejects saved HTML previews labelled as full-text reads and requests one bounded refresh',()=>{
  const entry=corpus()
  write('source.md','Title: Observed trial\nLength: 100000 chars\nFormat: markdown\n\n---\n\nA short excerpt.\n… [truncated]')
  const results=runQualityGates(ws,undefined,{outputDir:out,minSources:1,minEvidence:0,requirePlanCompletion:false}).results
  const integrity=results.find(r=>r.gate==='full_text_artifact_integrity')!
  expect(integrity.passed).toBe(false);expect(integrity.blockers[0]).toContain(entry.id);expect(integrity.blockers[0]).toContain('refresh:true')
  write('source.md','Title: Observed trial\nLength: 15 chars\n\n---\n\nComplete source')
  expect(runQualityGates(ws,undefined,{outputDir:out,minSources:1,minEvidence:0,requirePlanCompletion:false}).results.find(r=>r.gate==='full_text_artifact_integrity')?.passed).toBe(true)
})

it('does not punish successful rejection of discovery noise and does not direct failed sources into empty read batches',()=>{
  const entry=corpus()
  executeTool('plan_research',{question:'Observed trial',sub_questions:['Read available data','Reproducibility'],output_dir:out},ws)
  const failed={...entry,id:'failed',url:'https://example.invalid/unavailable',title:'Unavailable source',localPath:undefined,readStatus:'failed',status:'candidate',readPriority:'high',subQuestions:['Q2']}
  const rejected=Array.from({length:20},(_,i)=>({...entry,id:`noise-${i}`,url:`https://example.invalid/noise-${i}`,screeningStatus:'rejected',readStatus:'not_read',status:'rejected'}))
  write('corpus.jsonl',[{...entry,subQuestions:['Q1']},failed,...rejected].map(e=>JSON.stringify(e)).join('\n'))
  const results=runQualityGates(ws,undefined,{outputDir:out,minSources:1,minEvidence:0,requirePlanCompletion:false}).results
  expect(results.find(r=>r.gate==='noise_ratio')?.passed).toBe(true)
  const plan=results.find(r=>r.gate==='plan_section_coverage')!.blockers.join('\n')
  expect(plan).toContain('assigned items already failed');expect(plan).not.toContain('read_full_text_batch (failed)')
  expect(results.find(r=>r.gate==='high_priority_availability')?.blockers[0]).toContain('reject_corpus_items')
  write('corpus.jsonl',[{...entry,semanticOnTopic:false},...rejected].map(e=>JSON.stringify(e)).join('\n'))
  expect(runQualityGates(ws,undefined,{outputDir:out,minSources:1,minEvidence:0,requirePlanCompletion:false}).results.find(r=>r.gate==='noise_ratio')?.passed).toBe(false)
})

it('keeps abstract-only artifacts usable as labelled evidence but never counts them as full-text reads',async()=>{
  const {corpusStats,markCorpusItemRead}=await import('../electron/corpus')
  const entry=corpus()
  markCorpusItemRead(ws,entry.id,entry.localPath,'read','abstract only via Europe PMC (full text unavailable)',out)
  expect(corpusStats(ws,out)).toMatchObject({selectedRead:0,read:0,abstractOnly:1})
  executeTool('record_evidence',{claim:'Observed abstract result.',corpus_ids:entry.id,quote:entry.snippet,output_dir:out},ws)
  expect(loadEvidence(ws,out)[0].notes).toContain('abstract-only evidence')
  const results=runQualityGates(ws,undefined,{outputDir:out,minSources:1,minEvidence:0,minFullTextReads:1,requirePlanCompletion:false} as any).results
  expect(results.find(r=>r.gate==='full_text_coverage')?.passed).toBe(false)
})

it('never counts a failed current read as successful because of a stale legacy status',async()=>{
 const {isFullTextRead,markCorpusItemRead,corpusStats}=await import('../electron/corpus')
 const entry=corpus()
 expect(isFullTextRead({...entry,readStatus:'failed',status:'read'} as any)).toBe(false)
 markCorpusItemRead(ws,entry.id,undefined,'failed','Current fetch failed',out)
 expect(corpusStats(ws,out).selectedRead).toBe(0)
})

it('archives rejected-source claims without deleting them and can replace source links through a stable claim id',async()=>{
 const {loadActiveEvidence,evidenceStats}=await import('../electron/evidence')
 const entry=corpus()
 executeTool('record_evidence',{claim:'An observed result.',corpus_ids:entry.id,quote:entry.snippet,confidence:'high',output_dir:out},ws)
 const id=loadEvidence(ws,out)[0].id
 executeTool('reject_corpus_items',{ids:entry.id,reason:'Unavailable full text',output_dir:out},ws)
 expect(loadEvidence(ws,out)).toHaveLength(1);expect(loadActiveEvidence(ws,out)).toHaveLength(0)
 expect(evidenceStats(ws,out).total).toBe(0)
 const good={...entry,id:'replacement',url:'https://example.invalid/replacement',snippet:'A new independent trial enrolled 42 participants.',localPath:out+'/new.md'}
 write('new.md',good.snippet)
 const old=JSON.parse(fs.readFileSync(path.join(ws,out,'corpus.jsonl'),'utf8').trim())
 write('corpus.jsonl',[old,good].map(e=>JSON.stringify(e)).join('\n'))
 const result=executeTool('record_evidence',{claim_id:id,claim:'The new trial enrolled 42 participants.',corpus_ids:good.id,quote:good.snippet,sources:'',notes:'',output_dir:out},ws)
 expect(result).toContain('Updated evidence '+id+': supported')
 expect(loadActiveEvidence(ws,out)).toMatchObject([{id,corpusIds:['replacement'],sourceIdxs:[],confidence:'high'}])
 expect(loadEvidence(ws,out)).toHaveLength(1)
})

it('recognizes explicit review self-description in saved full text after a truncated discovery abstract',async()=>{
  const {loadCorpus}=await import('../electron/corpus')
  const entry=corpus()
  write('corpus.jsonl',JSON.stringify({...entry,publicationType:'method',snippet:'Post-training refines model behavior. (Discovery abstract cut here.)'})+'\n')
  for(const text of ['# Deep Dive\n\n## Abstract\nThis survey provides a systematic exploration of post-training methodologies.', '# Unified View\n\nThis paper presents a comprehensive review of post-training methods.']){
    write('source.md',text)
    expect(['survey','review']).toContain(loadCorpus(ws,out)[0].publicationType)
  }
  for(const text of ['We evaluate a new algorithm against survey baselines.', '# Method\nWe improve optimization.\n## Related Work\nThis survey provides an overview.', '# Method\n'+('x'.repeat(16000))+'This survey describes prior work.']){
    write('source.md',text)
    expect(loadCorpus(ws,out)[0].publicationType).toBe('method')
  }
  write('source.md','This survey covers the field.')
  write('corpus.jsonl',JSON.stringify({...entry,publicationType:'method',textKind:'abstract'})+'\n')
  expect(loadCorpus(ws,out)[0].publicationType).toBe('method')
})

it('rejects quote-free extraction before it can create a false supported row and a repair loop',()=>{
  corpus()
  const args={corpus_id:'known',claim:'The trial enrolled exactly 120 participants.',output_dir:out}
  for(const quote of [undefined,'   ']){
    expect(executeTool('extract_evidence_from_corpus_item',{...args,quote},ws)).toContain('quote is required')
    expect(loadEvidence(ws,out)).toHaveLength(0)
  }
  expect(executeTool('extract_evidence_from_corpus_item',{...args,quote:'The trial enrolled exactly 120 participants'},ws)).toContain('Recorded evidence')
  expect(loadEvidence(ws,out)).toHaveLength(1)
})

it('accepts direct fetched web documents under Web but never launders them into an academic-only whitelist',()=>{
 const entry=corpus();write('corpus.jsonl',JSON.stringify({...entry,sourceTool:'fetch_url'})+'\n')
 const check=(allowedSearchTools:string[])=>{
  write('run.json',JSON.stringify({allowedSearchTools}))
  return runQualityGates(ws,undefined,{outputDir:out,researchKind:'general',minSources:1,minEvidence:0,requirePlanCompletion:false}).results.find(g=>g.gate==='allowed_search_sources')!
 }
 expect(check(['search_web']).passed).toBe(true)
 expect(check(['search_arxiv']).passed).toBe(false)
})

it('rejects speedup ranges invented by combining separate measurements and estimates',async()=>{
 const {parseGroundedSynthesis}=await import('../electron/report-grounding')
 const a='[aaaaaaaaaa](https://example.org/a)',b='[bbbbbbbbbb](https://example.org/b)'
 const evidence='Measured 2.1× vs FP16 '+a+'\nPotential 11.6× vs FP16 '+b
 const check=(line:string)=>parseGroundedSynthesis(JSON.stringify({tldr:[line],conclusion:'Results differ '+a}),evidence)
 expect(()=>check('Ускорение в ~2–11 раз '+a+' '+b)).toThrow('Unsupported multiplier')
 expect(()=>check('Ускорение 11.6× '+a)).toThrow('Unsupported multiplier')
 expect(check('В 2,1 раза быстрее '+a).tldr).toHaveLength(1)
})

it('rejects synthetic intervals even when both endpoints appear in the same paper',async()=>{
 const {parseGroundedSynthesis}=await import('../electron/report-grounding')
 const link='[aaaaaaaaaa](https://example.org/a)'
 const evidence='A: 0.01–0.34 and 0.79–1.5%, B: 4.41–7.34 and 11–22% '+link
 const check=(line:string)=>parseGroundedSynthesis(JSON.stringify({tldr:[line+' '+link],conclusion:'Results differ '+link}),evidence)
 expect(()=>check('0.01–7.34')).toThrow('Unsupported numeric range')
 expect(()=>check('0,79–22%')).toThrow('Unsupported numeric range')
 expect(check('A: 0,01–0,34. B: 11-22%').tldr).toHaveLength(1)
})

it('overlaps only distinct hosts, commits in order and reuses cached pages',async()=>{
  const {executeToolAsync}=await import('../electron/tools')
  const pages=await import('../electron/url-fetch')
  const cache=await import('../electron/search-cache')
  const stored=new Map<string,string>()
  const get=vi.spyOn(cache,'get').mockImplementation((_,key)=>stored.get(JSON.stringify(key)) ?? null)
  const set=vi.spyOn(cache,'set').mockImplementation((_,key,value)=>{stored.set(JSON.stringify(key),value)})
  const entry={...corpus(),readStatus:'queued',status:'candidate',localPath:undefined}
  const rows=['a','b','c','c'].map((host,i)=>({...entry,id:'doc'+i,url:'https://'+host+'.invalid/'+i}))
  const seed=()=>write('corpus.jsonl',rows.map(row=>JSON.stringify(row)).join('\n')+'\n')
  seed()
  let running=0, peak=0
  const active=new Set<string>(),duplicates:string[]=[]
  const fetch=vi.spyOn(pages,'fetchMarkdownAsync').mockImplementation(async url=>{
    const host=new URL(url).hostname
    if(active.has(host))duplicates.push(host)
    active.add(host)
    peak=Math.max(peak,++running)
    await new Promise(resolve=>setImmediate(resolve))
    running--
    active.delete(host)
    const content=('Full article '+url+' with a detailed explanation of measured effects. ').repeat(24)
    return {url,finalUrl:url,title:url,format:'markdown',content,contentType:'text/html',length:content.length}
  })
  try {
    const run=()=>executeToolAsync('read_full_text_batch',{output_dir:out},ws,{})
    const result=await run()
    expect(peak).toBe(2)
    expect(duplicates).toEqual([])
    expect(result.indexOf('## doc0:')).toBeLessThan(result.indexOf('## doc1:'))
    for(const row of rows)expect(fs.readFileSync(path.join(ws,out,'fulltext',row.id+'.md'),'utf8')).toContain(row.url)
    seed()
    await run()
    expect(fetch).toHaveBeenCalledTimes(4)
  } finally { fetch.mockRestore();set.mockRestore();get.mockRestore() }
})

it('reports full-text progress, stops between documents and resumes only pending reads',async()=>{
  const {executeToolAsync}=await import('../electron/tools')
  const row={...corpus(),readStatus:'queued',status:'candidate'}
  write('next.md',row.snippet)
  write('corpus.jsonl',[row,{...row,id:'next',title:'Second',localPath:out+'/next.md',url:'https://example.invalid/next'}].map(e=>JSON.stringify(e)).join('\n')+'\n')
  const reads:string[]=[]
  const cancel=new AbortController()
  const run=()=>executeToolAsync('read_full_text_batch',{output_dir:out},ws,{
    signal:reads.length ? undefined : cancel.signal,
    onFullText:(index,total,title)=>{
      reads.push(index+'/'+total+' '+title)
      if(reads.length===1)setImmediate(()=>cancel.abort())
    }
  })
  expect(await run()).toContain('batch canceled')
  expect(reads).toEqual(['1/2 Observed trial'])
  expect(await run()).toContain('Reading 1 selected')
  expect(reads).toEqual(['1/2 Observed trial','1/1 Second'])
})

it('flags an omitted managed quote immediately and accepts a verified correction on the same row',()=>{
  const entry=corpus()
  const opts={outputDir:out,corpusIds:[entry.id]}
  const claim='The trial measured a 10% change.'
  expect(recordEvidence(ws,claim,[],opts)).toContain('needs_review')
  const [saved]=loadEvidence(ws,out)
  expect(saved.status).toBe('needs_review')
  expect(recordEvidence(ws,claim,[],{...opts,claimId:saved.id,quote:entry.snippet})).toContain('supported')
  expect(loadEvidence(ws,out)).toMatchObject([{id:saved.id,status:'supported',quote:entry.snippet}])
})

it('rejects a real quotation assigned to the wrong measurement column',()=>{
  corpus()
  const quote='| Llama 2 13B | QuIP# | 0.0152 | 66 |'
  write('source.md','| Model | Method | sec/token ↓ | tok/s ↑ |\n| --- | --- | --- | --- |\n'+quote)
  for (const claim of ['Перплексия составила 0,0152.', 'Throughput was 0.0152.', 'Latency was 0.0152 seconds per token.']) {
    recordEvidence(ws,claim,[],{outputDir:out,corpusIds:['known'],quote} as any)
  }
  expect(loadEvidence(ws,out).map(e=>e.status)).toEqual(['needs_review','needs_review','supported'])
  repairEvidenceQuotes(ws,out)
  expect(loadEvidence(ws,out).map(e=>e.quote)).toEqual([quote,quote,quote])
})

it('renders only grounded comparisons between distinct supplied sources',()=>{
  const a='[Q1] [C-a] Observed 15 ms [1234567890](https://example.invalid/a)'
  const b='[Q2] [C-b] Estimated 8 ms [abcdef1234](https://example.invalid/b)'
  const pair={left:'C-a',right:'C-b',relation:'different_settings',reason:'Измерение сравнивается с оценкой.'}
  const evidence=a+'\n'+b
  expect(comparisonBlock([pair,{...pair,left:'C-b',right:'C-a'}],evidence,true)).toEqual([
    '## Сопоставление результатов','','**Разные условия**. '+pair.reason,'',
    '- Observed 15 ms [1234567890](https://example.invalid/a)','- Estimated 8 ms [abcdef1234](https://example.invalid/b)',''
  ])
  expect(comparisonBlock([pair],evidence,true,()=>false)).toEqual([])
  expect(comparisonBlock([pair],a,true)).toEqual([])
  expect(comparisonBlock([pair],evidence.replace('/b)','/a)'),true)).toEqual([])
  expect(comparisonBlock([pair],evidence.replace('abcdef1234','1234567890'),true)).toEqual([])
  const quant=evidence.replace('15 ms','2-битное сжатие').replace('8 ms','4-битный метод, потеря 3%')
  const explanation='Различия между 2 и 4 битами зависят от модели, потеря составила 3%.'
  expect(comparisonBlock([{...pair,reason:explanation}],quant,true).join(' ')).toContain(explanation)
  for (const reason of [explanation.replace('3%','4%'),explanation.replace('2 и 4','2–4'),explanation.replace('2 и 4','2 и 8')]) {
    expect(comparisonBlock([{...pair,reason}],quant,true)).toEqual([])
  }
  for (const reason of ['Improvement of 14.5%','See https://invalid.example','Another [source]']) {
    expect(comparisonBlock([{...pair,reason}],evidence,false)).toEqual([])
  }
  expect(comparisonBlock([{...pair,relation:'divergent',reason:'Observed opposite effects.'}],evidence,false).join(' ')).toContain('Possible disagreement')
})

it('checks the model and rate for a table observation without guessing across tied columns',async()=>{
  const {tableMeasurementIssue}=await import('../electron/research-tables')
  const row='| Llama 2 13B | 0.0152 | 66 |'
  const table='| Model | sec/token ↓ | tok/s ↑ |\n| --- | --- | --- |\n'+row
  expect(tableMeasurementIssue('Llama 2 7B reached 66 tok/s',row,[table])).toContain('13B')
  expect(tableMeasurementIssue('Llama 2 13B reached 0.0152 tokens/s',row,[table])).toContain('latency')
  expect(tableMeasurementIssue('Llama 2 13B reached 66 токенов/с',row,[table])).toBeUndefined()
  expect(tableMeasurementIssue('PPL 66',row.replace('0.0152','66'),[table.replace('0.0152','66')])).toBeUndefined()
})

it('points a short section at a different read paper before asking for another finding',()=>{
  const entry={...corpus(),subQuestions:['Q1']}
  executeTool('plan_research',{question:'Observed trial',sub_questions:['Read available data','Reproducibility'],output_dir:out},ws)
  const other={...entry,id:'alternate',url:'https://example.invalid/alternate',title:'Independent study',localPath:out+'/other.md'}
  write('other.md','Independent replication.')
  write('corpus.jsonl',[entry,other].map(e=>JSON.stringify(e)).join('\n'))
  write('evidence.jsonl',JSON.stringify({id:'C-1',claim:'The trial enrolled 120 participants.',status:'supported',support:'supports',confidence:'high',quote:entry.snippet,sourceIdxs:[],corpusIds:['known'],planItemId:'Q1'}))
  const gates=runQualityGates(ws,undefined,{outputDir:out,minSources:1,minEvidence:1}).results
  const gap=gates.find(g=>g.gate==='plan_section_coverage')!.blockers.find(b=>b.startsWith('Q1:'))
  expect(gap).toContain('alternate')
  expect(gap).not.toContain('known')
})

it('keeps undated surveys out of strict year runs across screening, evidence reconciliation and repeated checks',async()=>{
  const { screenCorpus, loadCorpus } = await import('../electron/corpus')
  const { loadActiveEvidence } = await import('../electron/evidence')
  const e=corpus()
  const params={question:'reinforcement learning survey',strictDateRange:true,yearFrom:2024,yearTo:2026,minSelected:3}
  ensureResearchRunSpec(ws,out,{screenParams:params})
  const base={...e,title:'A Survey of Reinforcement Learning',year:undefined}
  write('corpus.jsonl',[base,{...base,id:'pinned',pinnedStatus:'selected'},{...base,id:'eligible',year:2025}].map(row=>JSON.stringify(row)).join('\n')+'\n')
  write('evidence.jsonl',JSON.stringify({id:'c',claim:e.snippet,corpusIds:[e.id],status:'supported'})+'\n')
  for(let i=0;i<2;i++){
    screenCorpus(ws,params,out)
    const result=runQualityGates(ws,undefined,{outputDir:out})
    expect(result.results.find(r=>r.gate==='date_range_compliance')?.passed).toBe(true)
    expect(loadCorpus(ws,out).filter(x=>x.screeningStatus==='selected').map(x=>x.id)).toEqual(['eligible'])
    expect(loadActiveEvidence(ws,out)).toHaveLength(0)
    expect(loadEvidence(ws,out)).toHaveLength(1)
  }
})

it('only suggests reassessing a borderline review when the full text actually changed',async()=>{
  const {pendingReviewCandidate,corpusReviewExcerpt}=await import('../electron/evidence')
  const {createHash}=await import('node:crypto')
  const review={...corpus(),title:'JEPA survey',screeningStatus:'needs_review',semanticOnTopic:true,semanticRelevanceScore:41} as any
  const policy={strictDateRange:true,yearFrom:2024,yearTo:2026}
  expect(pendingReviewCandidate(ws,review,policy)).toBe(true)
  review.semanticFullTextHash=createHash('sha256').update(corpusReviewExcerpt(ws,review)).digest('hex')
  expect(pendingReviewCandidate(ws,review,policy)).toBe(false)
  write('source.md','An updated publication, with the full survey body.')
  expect(pendingReviewCandidate(ws,review,policy)).toBe(true)
  expect(pendingReviewCandidate(ws,{...review,year:2023},policy)).toBe(false)
})

it('retains the original strict year bounds when a legacy run repeats screening with no dates',()=>{
  const question='reinforcement learning survey'
  ensureResearchRunSpec(ws,out,{screenParams:{question,strictDateRange:true,yearFrom:2024,yearTo:2026}})
  write('corpus.jsonl',JSON.stringify({...corpus(),year:undefined})+'\n')
  executeTool('screen_corpus',{question,output_dir:out},ws)
  expect(ensureResearchRunSpec(ws,out).screenParams).toMatchObject({
    yearFrom:2024,yearTo:2026,fromDate:'2024-01-01',toDate:'2026-12-31',strictDateRange:true
  })
  expect(JSON.parse(fs.readFileSync(path.join(ws,out,'corpus.jsonl'),'utf8')).screeningStatus).not.toBe('selected')
})

it('checks percentages against the cited work and ignores unrelated source IDs and URLs',async()=>{
 const {parseGroundedSynthesis}=await import('../electron/report-grounding')
 const a='[aaaaaaaaaa](https://example.org/61%20paper)', b='[bbbbbbbbbb](https://example.org/b)'
 const evidence='Best energy models reduced MASE by 47.5% '+a+'\nOther task: 61% '+b
 const check=(text:string)=>parseGroundedSynthesis(JSON.stringify({tldr:[text],conclusion:'Different tasks '+b}),evidence)
 expect(check('Снижение на 47,5 % '+a).tldr).toHaveLength(1)
 expect(()=>check('Снижение на 61% '+a)).toThrow('Unsupported percentage')
 expect(()=>check('Снижение на 47.5% '+b)).toThrow('Unsupported percentage')
})

it('bounds semantic revisions by the original citations and the evidence for each question',async()=>{
 const {reviewSynthesis}=await import('../electron/report-grounding')
 const a='[aaaaaaaaaa](https://example.org/a)',b='[bbbbbbbbbb](https://example.org/b)'
 const draft={tldr:['Always succeeds '+a,'Measured result '+b],conclusion:'A cautious conclusion '+a}
 const evidence='[Q1] [C-1] Often helps '+a+'\n[Q2] [C-2] Observed 47% '+b
 const reviewed=reviewSynthesis(draft,evidence,JSON.stringify({
   T1:'Often helped in this setting [aaaaaaaaaa].',T2:'Unrelated substituted work [aaaaaaaaaa].',
   conclusion:'Unobserved 49% gain [aaaaaaaaaa].',
   Q1:'A result from another question [bbbbbbbbbb].',Q2:'Observed a 47% change in the sample [bbbbbbbbbb].',
   Q3:'Unrequested extrapolation [bbbbbbbbbb].',
 }))
 expect(reviewed.tldr).toEqual(['Often helped in this setting '+a+'.',draft.tldr[1]])
 expect(reviewed.conclusion).toBe(draft.conclusion)
 expect([...reviewed.answers]).toEqual([['Q2','Observed a 47% change in the sample '+b+'.']])
 expect(reviewSynthesis(draft,evidence,'{')).toEqual({...draft,answers:new Map()})
})

it('keeps the original finding if a revision corrupts a word but accepts a separate foreign name',async()=>{
 const {reviewSynthesis,parseGroundedSynthesis}=await import('../electron/report-grounding')
 const link='[aaaaaaaaaa](https://example.org/a)'
 const evidence='[Q1] [C-1] Два разных обзора '+link
 const draft={tldr:['Обзоры охватывают разные области '+link],conclusion:'Требуется сравнение '+link}
 const bad='Эти два обзора не提出ют общую таксономию '+link
 const good='Обзор проекта 北京 охватывает другую область '+link
 const result=reviewSynthesis(draft,evidence,JSON.stringify({T1:bad,Q1:bad,conclusion:good}))
 expect(result).toEqual({tldr:draft.tldr,conclusion:good,answers:new Map()})
 expect(()=>parseGroundedSynthesis(JSON.stringify({...draft,tldr:[bad]}),evidence)).toThrow('mixed-script')
})

it('only retries unanswered questions with their own available evidence and context',async()=>{
 const {unansweredSections}=await import('../electron/report-grounding')
 const groups=unansweredSections('Topic\nQ1 Done\nQ2 Missing\nQ3 No data',
   'Context one\n[Q1] [C-1] A\nContext two\n[Q2] [C-2] B [bbbbbbbbbb](https://example.org/b)\n[Q20] [C-3] C',new Map([['Q1','Already answered']]))
 expect([...groups]).toEqual([['Q2','Q2 Missing\nContext two\nB [bbbbbbbbbb]']])
})

it('preserves only complete and cited review members when the model hits its output limit',async()=>{
 const {reviewSynthesis}=await import('../electron/report-grounding')
 const link='[aaaaaaaaaa](https://example.org/a)'
 const draft={tldr:['Mandatory in all cases '+link],conclusion:'Original '+link}
 const evidence='[Q1] [C-1] Often helpful '+link
 const review='{"T1":"Helpful for some workloads [aaaaaaaaaa].","Q1":"Cites a different study [bbbbbbbbbb].","conclusion":"Never, ever [aaaaaaaaaa]'
 const result=reviewSynthesis(draft,evidence,review)
 expect(result.tldr).toEqual(['Helpful for some workloads '+link+'.'])
 expect(result.conclusion).toBe(draft.conclusion)
 expect(result.answers.size).toBe(0)
})
