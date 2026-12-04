import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { retainRequestObservations, OBSERVATION_MARKER } from '../electron/request-observations'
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
  const action=primaryNextAction({state:'GATES_FAILED',reportExists:false,blockers:'Quotation not found in the linked source',selectedRead:27,unreadSelected:0,failedSelected:1,evidenceSupported:10,stalled:true,researchKind:'academic',corpusTotal:70,gatheredSources:70})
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
