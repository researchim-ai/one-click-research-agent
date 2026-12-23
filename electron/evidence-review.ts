import { createHash } from 'node:crypto'
import { renderPrompt } from './prompts'
import { type CorpusEntry, isFullTextRead, loadCorpus, runScreenParams, uniqueCorpusWorks, violatesStrictCorpusDateWindow } from './corpus'
import { evidenceProvenanceIssues, loadEvidence, saveEvidence, type EvidenceClaim } from './evidence'
import { parsePlan, type PlanItem } from './planner'
import { rankResearchGaps, researchGaps } from './research-progress'

export type Verdict = 'direct' | 'context' | 'inference' | 'unsupported' | 'unknown'
export type ClaimReview = { key: string; verdict: Verdict }

export function parseVerdicts(raw:string, count:number): Verdict[] {
  let obj: Record<string,unknown> = {}
  try {
    const parsed = JSON.parse(raw.trim())
    if (parsed && typeof parsed==='object' && !Array.isArray(parsed)) obj=parsed
  } catch { /* malformed output is never a positive verdict */ }
  return Array.from({length:count}, (_,i)=>{
    const label=obj[String(i+1)]
    return label==='direct'||label==='context'||label==='inference'||label==='unsupported' ? label : 'unknown'
  })
}

function questions(items:PlanItem[]): [string,string][] {
  return items.flatMap(p=>[[p.id,p.text] as [string,string], ...questions(p.children)])
}

// Apply decisions before counting coverage. Keep the original text and source in
// the ledger so a user can audit exclusions and the agent can repair by claim_id.
export async function reviewEvidence(workspace:string, dir:string,
  chat:(system:string,input:string,timeout:number)=>Promise<string>, signal?:AbortSignal) {
  const plan=new Map(questions(parsePlan(workspace,dir)))
  if (!plan.size) return
  const rubric=renderPrompt('evidence.entailment')
  // Independently check relevance without revealing the proposed interpretation.
  const relevanceRubric=renderPrompt('evidence.relevance')
  const rows=loadEvidence(workspace,dir)
  const corpus=loadCorpus(workspace,dir)
  const sources=new Map(corpus.map(e=>[e.id,e]))
  const params=runScreenParams(workspace,dir)
  const pending: {row:EvidenceClaim; key:string; input:string}[]=[]
  const decisions=new Map<string,ClaimReview>()
  for (const row of rows) {
    const question=plan.get(row.planItemId || row.topic || '')
    if (!row.corpusIds?.length) continue
    const held=row.review && row.review.verdict!=='direct'
    if (!held && (row.status!=='supported' || row.deferredReason)) continue
    const linked=row.corpusIds.map(id=>sources.get(id))
    if (linked.some(e=>!e || e.pinnedStatus==='rejected' || e.screeningStatus==='rejected' || violatesStrictCorpusDateWindow(e,params))) continue
    const quote=row.quote?.trim() || (linked.length===1 && row.notes?.toLowerCase().includes('abstract') ? linked[0]!.snippet : undefined)
    if (!quote) continue
    const input=JSON.stringify({question,source:linked.map(e=>e!.title),claim:row.claim,quote})
    const key=createHash('sha256').update(JSON.stringify([rubric,relevanceRubric,row.corpusIds,row.support,row.evidenceType,input])).digest('hex')
    if (row.review?.key===key && row.review.verdict!=='unknown') continue
    if (evidenceProvenanceIssues(workspace,row,corpus).length) continue
    if (!question || linked.length!==1) decisions.set(row.id,{key,verdict:'unknown'})
    else if (row.support==='background' || row.evidenceType==='background') decisions.set(row.id,{key,verdict:'context'})
    else pending.push({row,key,input})
  }
  const deadline=Date.now()+90000
  // An incomplete JSON response is not a negative result. Retry only
  // undecided rows, within the original time budget, before asking the
  // agent to search again. Never reconsider a substantive rejection.
  let retries=2
  async function judge(prompt:string, inputs:string[]) {
    const request=async (items:string[],limit:number)=>{
      signal?.throwIfAborted()
      const payload='{'+items.map((input,i)=>'"'+(i+1)+'":'+input).join(',')+'}'
      const remaining=deadline-Date.now()
      if (remaining<=500 || payload.length>12000) return ''
      try { return await chat(prompt,payload,Math.min(limit,remaining)) } catch { return '' }
    }
    const raw=await request(inputs,30000)
    signal?.throwIfAborted()
    const labels=parseVerdicts(raw,inputs.length)
    const missing=labels.flatMap((label,i)=>label==='unknown'?[i]:[])
    if (missing.length && retries>0 && raw.trim() && deadline-Date.now()>500) {
      retries--
      const retry=await request(missing.map(i=>inputs[i]),10000)
      signal?.throwIfAborted()
      const repaired=parseVerdicts(retry,missing.length)
      missing.forEach((index,i)=>{labels[index]=repaired[i]})
    }
    return labels
  }
  while (pending.length) {
    signal?.throwIfAborted()
    const batch=pending.splice(0,1)
    let size=batch[0].input.length
    while (batch.length<6 && pending.length && size+pending[0].input.length<10000) {
      size+=pending[0].input.length
      batch.push(pending.shift()!)
    }
    const labels=await judge(rubric,batch.map(p=>p.input))
    const positives=batch.flatMap((_,i)=>labels[i]==='direct' ? [i] : [])
    if (positives.length) {
      const blind=positives.map(index=>{
        const {question,source,quote}=JSON.parse(batch[index].input)
        return JSON.stringify({question,source,quote})
      })
      const relevance=await judge(relevanceRubric,blind)
      positives.forEach((index,i)=>{ labels[index]=relevance[i] })
    }
    batch.forEach((p,i)=>decisions.set(p.row.id,{key:p.key,verdict:labels[i]}))
  }
  signal?.throwIfAborted()
  if (!decisions.size) return
  // Never overwrite edits made while inference was running.
  const current=loadEvidence(workspace,dir)
  if (JSON.stringify(current)!==JSON.stringify(rows) || JSON.stringify(questions(parsePlan(workspace,dir)))!==JSON.stringify([...plan]))
    throw new Error('Evidence or plan changed during review. Run quality checks again.')
  let changed=false
  for (const row of rows) {
    const review=decisions.get(row.id)
    if (!review || (row.review?.key===review.key && row.review.verdict===review.verdict)) continue
    row.review=review
    if (review.verdict==='direct') {
      delete row.deferredReason
      row.status='supported'
    } else {
      row.status='needs_review'
      row.deferredReason='Passage review: '+review.verdict+'. Excluded from direct evidence. Supply a narrower supported claim and a passage addressing this question.'
    }
    changed=true
  }
  if (changed) saveEvidence(workspace,rows,dir)
}

// Both context projections must offer the same route out of an evidence gap.
// A paper rejected for one question can still be useful for another.
export function passageRepair(question:string, rows:EvidenceClaim[], selected:CorpusEntry[],
  allowed:string[], canSearch:boolean, inspected:ReadonlySet<string>=new Set()):string | undefined {
  const held=rows.filter(e=>e.review && e.deferredReason && (e.planItemId||e.topic)===question &&
    e.corpusIds?.some(id=>selected.some(c=>c.id===id)))
  if (!held.length) return
  const tried=new Set(rows.filter(e=>(e.planItemId||e.topic)===question).flatMap(e=>e.corpusIds??[]))
  const fresh=selected.filter(e=>e.subQuestions?.includes(question) && !tried.has(e.id))
  const read=fresh.find(e=>isFullTextRead(e) && !inspected.has(e.id))
  const next=fresh.find(e=>e.readStatus!=='failed' && e.readStatus!=='read')
  const note='Passage review excluded '+held.slice(0,5).map(e=>e.id+'='+e.review!.verdict+' ('+e.corpusIds?.join(',')+')').join(', ')+'. '
  if (held.some(e=>e.review?.verdict==='unknown')) return note+
    'Check for a valid plan_item_id, a single corpus_id and a concise contiguous quote. An unavailable review cannot confirm or refute the claim.'
  if (read && allowed.includes('extract_evidence_from_corpus_item'))
    return note+'Inspect '+read.id+' ('+read.localPath+') for a direct observation before extracting a new finding. If it is only background, try another work. Do not reread the same ranges.'
  if (next && allowed.includes('read_corpus_item'))
    return note+'Call read_corpus_item for '+next.id+'. Check that it directly connects the requested concepts.'
  if (canSearch && allowed.some(a=>a.startsWith('search_')) && allowed.includes('build_corpus'))
    return note+'Search an allowed index for the exact relationship with new terminology. Merge the results before further searches.'
  return note+'Use record_evidence with claim_id to narrow an inference only when a passage directly answers this question. Otherwise leave the gap explicit. Never promote context or a hypothesis.'
}

export function exhaustedPassageReview(workspace:string,dir:string,perQuestion=2,requireIndependentAttempts=false) {
  const corpus=loadCorpus(workspace,dir)
  if (corpus.some(e=>e.screeningStatus==='raw' ||
    (e.screeningStatus==='selected' && e.readStatus!=='read' && e.readStatus!=='failed'))) return false
  const works=corpus.filter(e=>e.screeningStatus==='selected' && e.pinnedStatus!=='rejected')
  const ledger=loadEvidence(workspace,dir)
  // Reaching the search budget does not exhaust existing full texts. A
  // passage held for one question must not close another question early.
  const gaps=researchGaps(parsePlan(workspace,dir),works,ledger,perQuestion)
  if (rankResearchGaps(gaps,ledger).some(option=>option.fresh.length)) return false
  const selected=new Set(works.map(e=>e.id))
  const held=ledger.filter(e=>e.review && e.deferredReason && e.corpusIds?.some(id=>selected.has(id)))
  // Before the hard source limit, only stop after independent attempts
  // for EVERY open question. Never treat a review outage as negative evidence.
  if (requireIndependentAttempts && (!gaps.length || gaps.some(({item})=>{
    const tried=new Set(held.filter(e=>(e.planItemId||e.topic)===item.id).flatMap(e=>e.corpusIds??[]))
    return uniqueCorpusWorks(works.filter(w=>tried.has(w.id))).length < 2
  }))) return false
  return held.length>0 && held.every(e=>e.review?.verdict!=='unknown')
}
