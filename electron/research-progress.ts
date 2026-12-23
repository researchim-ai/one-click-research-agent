import { isFullTextRead, uniqueCorpusWorks, type CorpusEntry } from './corpus'
import { citedPlanSources, normalizeClaimKey, type EvidenceClaim } from './evidence'
import type { PlanItem } from './planner'

function claimKey(claim: { claim: string; planItemId?: string; topic?: string }): string {
  return `${claim.planItemId || claim.topic || ''}:${normalizeClaimKey(claim.claim)}`
}

export function uniqueClaims<T extends { claim: string; planItemId?: string; topic?: string; quote?: string; notes?: string; sourceIdxs: number[]; corpusIds?: string[]; sourceUrls?: string[]; status: string; support?: string; confidence?: string }>(rows: T[]): T[] {
  const byKey = new Map<string, T>()
  for (const row of rows) {
    const key = claimKey(row)
    const prev = byKey.get(key)
    if (!prev) {
      byKey.set(key, row)
      continue
    }
    byKey.set(key, {
      ...prev,
      ...row,
      quote: prev.quote || row.quote,
      notes: [prev.notes, row.notes].filter(Boolean).join(' '),
      sourceIdxs: [...new Set([...(prev.sourceIdxs ?? []), ...(row.sourceIdxs ?? [])])],
      corpusIds: [...new Set([...(prev.corpusIds ?? []), ...(row.corpusIds ?? [])])],
      sourceUrls: [...new Set([...(prev.sourceUrls ?? []), ...(row.sourceUrls ?? [])])],
      status: prev.status === 'supported' || row.status === 'supported' ? 'supported' : row.status,
    } as T)
  }
  return [...byKey.values()]
}

export function flattenPlan(items: PlanItem[]): PlanItem[] {
  const out: PlanItem[] = []
  const walk = (list: PlanItem[]) => {
    for (const item of list) {
      out.push(item)
      if (item.children.length) walk(item.children)
    }
  }
  walk(items)
  return out
}

// Two paraphrases of one passage are not independent confirmations. Keep
// distinct spans in the same paper and never merge across plan questions.
// Prefer the narrowest span so a pasted abstract cannot subsume two results.
export function distinctSupportingPassages(rows:EvidenceClaim[]) {
  const seen=new Map<string,string[]>()
  const redundant=new Set<number>()
  const indexed=rows.map((row,index)=>({row,index,text:row.quote?.replace(/\s+/g,' ').trim()??''}))
  for (const {row,index,text} of indexed.sort((a,b)=>a.text.length-b.text.length)) {
    if (!text || row.status!=='supported' || row.deferredReason || row.corpusIds?.length!==1) continue
    const key=JSON.stringify([row.planItemId||row.topic,row.corpusIds[0]])
    const passages=seen.get(key)??[]
    if (passages.some(p=>text.includes(p))) redundant.add(index)
    else { passages.push(text); seen.set(key,passages) }
  }
  return rows.filter((_,index)=>!redundant.has(index))
}

// Gates, plan checkboxes and both request projections count the same findings.
// Match assignments before collapsing preprint and publisher versions, since
// only one of the versions may carry the citation or the question ID.
export function planCoverage(plan: PlanItem[], selected: CorpusEntry[], evidence: EvidenceClaim[], target: number) {
  const rejected = new Set(selected.filter(e=>e.pinnedStatus==='rejected' || e.screeningStatus==='rejected').map(e=>e.id))
  const supported = distinctSupportingPassages(uniqueClaims(evidence.filter(row => !row.deferredReason && !row.corpusIds?.some(id=>rejected.has(id)))).filter(row => row.status === 'supported'))
  const eligible = selected.filter(e => e.pinnedStatus !== 'rejected' && e.screeningStatus !== 'rejected')
  return flattenPlan(plan).map(item => {
    const rows = supported.filter(row => (row.planItemId || row.topic) === item.id)
    const used = new Set(rows.flatMap(row=>row.corpusIds ?? []))
    const cited = citedPlanSources(rows,item.id)
    const assigned = uniqueCorpusWorks(eligible.filter(e => e.subQuestions?.includes(item.id) || cited.has(e.id))
      .sort((a,b)=>Number(isFullTextRead(b))-Number(isFullTextRead(a)) || Number(used.has(b.id))-Number(used.has(a.id))))
    const read = assigned.filter(isFullTextRead)
    const unread = assigned.filter(e => !['failed','read'].includes(e.readStatus ?? e.status))
    const linked = eligible.filter(e => isFullTextRead(e) && used.has(e.id))
    const unused = read.filter(e=>!used.has(e.id))
    const need = Math.max(0, target - rows.length)
    return {item, assigned, read, unread, linked, unused, have:rows.length, need, short: need>0 || !read.length}
  })
}

export function researchGaps(plan:PlanItem[], selected:CorpusEntry[], evidence:EvidenceClaim[], target:number) {
  return planCoverage(plan,selected,evidence,target).filter(g=>g.short).sort((a,b)=>a.have-b.have)
}

type Gap = ReturnType<typeof planCoverage>[number]
export function rankResearchGaps(gaps:Gap[], ledger:EvidenceClaim[]) {
  // A passage rejected for Q1 cannot disqualify an entire paper for Q2.
  // Prefer an untried text over a question that already exhausted its sources.
  const options = gaps.filter(g=>g.short).map(gap=>{
    const held = ledger.filter(e=>e.deferredReason && (e.planItemId || e.topic)===gap.item.id)
    const excluded = new Set(held.flatMap(e=>e.corpusIds ?? []))
    const fresh = gap.unused.filter(e=>!excluded.has(e.id))
    const priority = fresh.length ? 0 : gap.unread.some(e=>!excluded.has(e.id)) ? 1 : held.length ? 3 : 2
    return {gap, fresh, excluded, priority}
  })
  return options.sort((a,b)=>a.priority-b.priority || a.gap.have-b.gap.have)
}


// Decide from persisted facts only. A recommendation is never permission to
// run a tool. Automatic execution also requires a matching successful receipt.
export function researchProgress(plan:PlanItem[], selected:CorpusEntry[], active:EvidenceClaim[], ledger:EvidenceClaim[],
    target:{min:number,reads:number,perSection:number}, minEvidence=3) {
  const coverage = planCoverage(plan,selected,active,target.perSection)
  const gaps = rankResearchGaps(coverage,ledger)
  const focus = gaps[0]
  const supported = distinctSupportingPassages(uniqueClaims(active).filter(e=>e.status==='supported'))
  const covered = new Set(supported.flatMap(e=>e.corpusIds ?? []))
  // A deliberately excluded passage ends inspection of that work. It does
  // not satisfy a question or count towards the evidence minimum.
  const inspected = new Set([...covered,...ledger.filter(e=>e.deferredReason && e.review?.verdict!=='unknown')
    .flatMap(e=>e.corpusIds ?? [])])
  const eligible = selected.filter(e=>e.pinnedStatus!=='rejected' && e.screeningStatus!=='rejected')
  const read = eligible.filter(isFullTextRead)
  const works = uniqueCorpusWorks(eligible)
  const full = uniqueCorpusWorks(read)
  const missing = Math.max(0,target.min-works.length)
  const unread = focus?.gap.unread.find(e=>!focus.excluded.has(e.id))
  const searchFocus = [...gaps].sort((a,b)=>a.gap.assigned.length-b.gap.assigned.length ||
    a.gap.have-b.gap.have)[0]?.gap.item
  const ready = coverage.length>0 && !gaps.length && full.length>=target.reads &&
    supported.length>=minEvidence && !active.some(e=>e.status==='needs_review') &&
    uniqueCorpusWorks(read.filter(e=>inspected.has(e.id))).length===full.length
  return {coverage,focus,searchFocus,missing,unread,ready,full,supported,covered}
}

export function evidenceRoute(progress:ReturnType<typeof researchProgress>, allowed:string[], pendingMerge:boolean,
    needsReview:boolean, reopenSelection:boolean) {
  if (pendingMerge && allowed.includes('build_corpus')) return 'merge'
  if (needsReview && allowed.includes('record_evidence')) return 'repair'
  if (progress.unread && !progress.focus?.fresh.length && allowed.includes('read_corpus_item')) return 'read'
  if ((progress.ready || (reopenSelection && progress.missing && progress.supported.length)) &&
      allowed.includes('run_quality_gates')) return 'check'
  return 'inspect'
}
