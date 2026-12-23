import { expect, it } from 'vitest'
import { evidenceRoute, planCoverage, researchProgress } from '../electron/research-progress'
import { selectionBudgetGap } from '../electron/research-resume'
import { pendingSelectionCandidate, type EvidenceClaim } from '../electron/evidence'
import { sourceToCorpusEntry, type CorpusEntry } from '../electron/corpus'

const plan=['Q1','Q2'].map(id=>({id,text:id,done:true,level:0,children:[]}))
const target={min:2,reads:2,perSection:1}
function paper(id:string, subQuestions:string[], changes:Partial<CorpusEntry>={}):CorpusEntry {
  return {...sourceToCorpusEntry({title:id,url:'https://example.org/'+id,sourceTool:'search_arxiv'}),
    id,screeningStatus:'selected',readStatus:'read',textKind:'fulltext',subQuestions,...changes}
}
function finding(id:string,question:string,source:string,changes:Partial<EvidenceClaim>={}):EvidenceClaim {
  return {id,claim:'A verified finding '+id,planItemId:question,sourceIdxs:[],corpusIds:[source],
    status:'supported',support:'supports',confidence:'high',quote:'Direct text '+id,createdAt:1,...changes}
}

it('counts distinct findings even under completed nested checkboxes and prefers the full version',()=>{
  const nested=[{...plan[0],children:[plan[1]]}]
  const a=paper('a',['Q1'],{arxivId:'2601.01234v1',textKind:'abstract'})
  const b=paper('b',['Q1'],{arxivId:'2601.01234v2'})
  const row=finding('claim','Q1','b')
  const rows=[row,{...row,id:'duplicate'},finding('held','Q2','b',{deferredReason:'wrong question'})]
  const coverage=planCoverage(nested,[a,b],rows,2)
  expect(coverage.map(g=>[g.have,g.need])).toEqual([[1,1],[0,2]])
  expect(coverage[0].assigned.map(e=>e.id)).toEqual(['b'])
  expect(researchProgress(nested,[a,b],rows,rows,target).missing).toBe(1)
})

it('tries another question with an untried passage from the same paper',()=>{
  const ledger=[finding('held','Q1','a',{deferredReason:'context only'})]
  const progress=researchProgress(plan,[paper('a',['Q1','Q2'])],[],ledger,target)
  expect(progress.focus?.gap.item.id).toBe('Q2')
  expect(progress.focus?.fresh.map(e=>e.id)).toEqual(['a'])
  expect(progress.ready).toBe(false)
})

it('prioritizes new readable assignments, never unavailable or rejected sources',()=>{
  const selected=[paper('a',['Q1'],{readStatus:'failed'}), paper('b',['Q1'],{pinnedStatus:'rejected'}),
    paper('c',['Q2'],{readStatus:'not_read'})]
  const progress=researchProgress(plan,selected,[],[],target)
  expect(progress.unread?.id).toBe('c')
  expect(progress.full).toHaveLength(0)
  expect(evidenceRoute(progress,['read_corpus_item'],false,false,true)).toBe('read')
  expect(evidenceRoute(progress,['run_quality_gates'],false,false,true)).toBe('inspect')
})

it('merges before repair or audit, honours allowed actions and refuses premature completion',()=>{
  const selected=[paper('a',['Q1']),paper('b',['Q2'])]
  const rows=[finding('1','Q1','a'),finding('2','Q2','b'),finding('3','Q2','b')]
  const action=['build_corpus','record_evidence','run_quality_gates']
  const progress=researchProgress(plan,selected,rows,rows,target)
  expect(progress.ready).toBe(true)
  expect(evidenceRoute(progress,action,true,true,false)).toBe('merge')
  expect(evidenceRoute(progress,action,false,true,false)).toBe('repair')
  expect(evidenceRoute(progress,action,false,false,false)).toBe('check')
  expect(evidenceRoute(progress,[],false,false,false)).toBe('inspect')
  expect(researchProgress(plan,selected,rows,rows,target,4).ready).toBe(false)
  const short=researchProgress(plan,selected,rows.slice(0,1),rows,{...target,min:3})
  expect(evidenceRoute(short,action,false,false,true)).toBe('check')
  expect(evidenceRoute(short,action,false,false,false)).toBe('inspect')
})

it('does not spin at the limit on eight off-topic candidates and 14 of 15 selected',()=>{
  const entries=Array.from({length:120},(_,i)=>paper('source'+i,[],{
    screeningStatus:i<14?'selected':i<22?'needs_review':'rejected',readStatus:i<14?'read':'not_read',
    semanticOnTopic:i<14,semanticRelevanceScore:i<14?75:42,
  }))
  const gap=()=>selectionBudgetGap(entries,120,15,e=>pendingSelectionCandidate('.',e,{}))
  expect(gap()).toEqual({selected:14,minimum:15,limit:120})
  entries[14].semanticOnTopic=true
  expect(gap()).toBeUndefined()
  entries[14].url=entries[0].url
  expect(gap()?.selected).toBe(14)
  entries[14].screeningStatus='raw'
  expect(gap()).toBeUndefined()
})

it('counts nested quotations only once per paper and question, preserving distinct results',async()=>{
  const {distinctSupportingPassages}=await import('../electron/research-progress')
  const excerpt='The model reduced the number of parameters by a factor of 26.'
  const another='The method transferred to unseen domains.'
  const rows=[
    finding('long','Q1','a',{quote:'Study design. '+excerpt+' '+another}),
    finding('short','Q1','a',{quote:excerpt.replace('model reduced','model\nreduced')}),
    finding('restated','Q1','a',{quote:excerpt}),
    finding('different','Q1','a',{quote:another}),
    finding('another question','Q2','a',{quote:excerpt}),
    finding('another source','Q1','b',{quote:excerpt}),
  ]
  expect(distinctSupportingPassages(rows).map(r=>r.id)).toEqual(['short','different','another question','another source'])
  const selected=[paper('a',['Q1','Q2'])]
  expect(planCoverage(plan,selected,rows.slice(0,3),2)[0]).toMatchObject({have:1,need:1})
  expect(planCoverage(plan,selected,rows.slice(0,4),2)[0]).toMatchObject({have:2,need:0})
})
