import { it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { runQualityGates, writeQualityGateSnapshot, isResearchReportReady, isQualityGateSnapshotFresh } from '../electron/quality-gates'
import { executeTool } from '../electron/tools'
import { ensureResearchRunSpec, applyGateEscapeValve, inferResearchWorkflowState } from '../electron/research-workflow'
import { recordEvidence, loadEvidence, verifyClaims, normalizeClaimKey } from '../electron/evidence'
import { getSourceTracker, SourceTracker } from '../electron/sources'
import { synthesisEvidence, hasGroundedSynthesisCitations } from '../electron/report-grounding'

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
  expect(restoreSynthesisCitationLinks('Claim [C-abcdef1234] stays a claim ID.',evidence)).toBe('Claim [C-abcdef1234] stays a claim ID.')
  expect(()=>parseGroundedSynthesis('{"tldr":["cut off',evidence)).toThrow('Missing synthesis JSON')
})
it('recognizes Russian continuation controls with Unicode word boundaries',async()=>{
 const {isResearchResumeMessage,isCompactResumeMessage}=await import('../electron/research-resume')
 for(const text of ['Продолжай','Продолжи исследование','продолжайте, пожалуйста','continue research'])expect(isResearchResumeMessage(text)).toBe(true)
 expect(isResearchResumeMessage('продолжительность исследования')).toBe(false)
 expect(isCompactResumeMessage('продолжай меленький')).toBe(true)
 expect(isCompactResumeMessage('продолжи компактно')).toBe(true)
})
