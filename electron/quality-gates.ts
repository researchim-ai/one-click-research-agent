import { distinctSupportingPassages, planCoverage, uniqueClaims } from './research-progress'
import { reviewTarget } from '../research-limits'
export { reviewTarget } from '../research-limits'
import * as fs from 'fs'
import * as path from 'path'
import { createHash } from 'node:crypto'
import { runScreenParams, isReviewLike, loadCorpus, corpusStats, uniqueCorpusWorks, isFullTextRead, MIN_SELECTABLE_TOPICAL_PRECISION, violatesStrictCorpusDateWindow } from './corpus'
import { pendingReviewCandidate, loadEvidence, loadActiveEvidence, verifyClaims, reconcileSelectedFromEvidence, evidenceProvenanceFindings, type EvidenceClaim, type ProvenanceCode, hasReadableCorpusArtifact, hasTruncatedCorpusArtifact } from './evidence'
import { getSourceTracker } from './sources'
import { parsePlan, planProgress, updatePlanItem } from './planner'
import { resolveResearchDir } from '../research-paths'
import { normalizeAllowedSearchTools, isAllowedDiscoverySource } from '../search-sources'

export interface GateResult {
  claimFailures?: Array<{ id: string, status: EvidenceClaim['status'], codes: ProvenanceCode[] }>
  synthesisFailed?: boolean
  gate: string
  passed: boolean
  score?: number
  blockers: string[]
  warnings: string[]
}

interface QualityGateFile {
  summary?: string
  results?: GateResult[]
  at?: number
  inputFingerprint?: string
}

export function qualityInputsFingerprint(workspace: string, outputDir?: string): string {
  const dir = researchDir(workspace, outputDir), hash = createHash('sha256')
  // Preserve the status of already delivered reports. Pending runs must
  // recheck coverage before they can use an older passing snapshot.
  hash.update(fs.existsSync(path.join(dir,'report.md'))
    ? 'quality-policy-v3:complete-text-unique-sources-active-evidence\0'
    : 'quality-policy-v6:distinct-reviewed-passages\0')
  for (const file of ['corpus.jsonl', 'evidence.jsonl', 'plan.md', 'report.md', 'synthesis-attempts.json']) {
    hash.update(file + '\0')
    try { hash.update(fs.readFileSync(path.join(dir, file))) } catch { hash.update('<missing>') }
  }
  for (const entry of loadCorpus(workspace, outputDir)) {
    if (!entry.localPath) continue
    hash.update(entry.id + '\0')
    try {
      const file = path.resolve(workspace, entry.localPath), stat = fs.statSync(file)
      hash.update(JSON.stringify([fs.realpathSync(file), stat.size, stat.mtimeMs, stat.ctimeMs]))
    } catch { hash.update('<missing-artifact>') }
  }
  try {
    const run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'))
    if (run.requestedThresholds?.reviewPolicy === 'supplementary') hash.update(String(reviewedSearch(run)))
    hash.update(JSON.stringify({ thresholds: run.thresholds ?? {}, requestedThresholds: run.requestedThresholds ?? {}, screenParams: run.screenParams ?? {}, allowedSearchTools: run.allowedSearchTools ?? null }))
  } catch { hash.update(JSON.stringify({ thresholds: {}, requestedThresholds: {}, screenParams: {}, allowedSearchTools: null })) }
  return hash.digest('hex')
}

function researchDir(workspace: string, outputDir?: string): string {
  return resolveResearchDir(workspace, outputDir)
}

function qualityPath(workspace: string, outputDir?: string): string {
  return path.join(researchDir(workspace, outputDir), 'quality-gates.json')
}

function pass(gate: string, score: number, warnings: string[] = []): GateResult {
  return { gate, passed: true, score, blockers: [], warnings }
}

function fail(gate: string, blockers: string[], score = 0, warnings: string[] = []): GateResult {
  return { gate, passed: false, score, blockers, warnings }
}

function numericThreshold(value: unknown, fallback: number, minimum: number): number {
  return value == null || !Number.isFinite(Number(value)) ? fallback : Math.max(minimum, Math.floor(Number(value)))
}

export { uniqueClaims } from './research-progress'

/**
 * Mark plan.md checkboxes done for items that actually have enough supported evidence from an
 * assigned+read selected source (the same "covered" bar as plan_section_coverage). Only ever
 * checks boxes (never unchecks), so it is safe to run on every gate pass and keeps plan_progress
 * aligned with real coverage instead of the model's memory of update_plan_status.
 */
function reconcilePlanFromEvidence(workspace: string, outputDir: string | undefined, evidencePerSection: number): void {
  try {
    const plan = parsePlan(workspace, outputDir)
    if (plan.length === 0) return
    const selected = loadCorpus(workspace, outputDir).filter(e => e.screeningStatus === 'selected')
    const rows = loadActiveEvidence(workspace, outputDir)
    for (const {item,short} of planCoverage(plan,selected,rows,evidencePerSection)) {
      if (!item.done && !short) updatePlanItem(workspace,item.id,true,outputDir)
    }
  } catch {}
}

// Only a committed search in the current run qualifies. All pending results
// must be incorporated before the supplementary-review policy can take effect.
export function reviewedSearch(run: {requestedThresholds?:Record<string,unknown>, searchSignatures?:string[], searchCallsTotal?:number, searchCallsAtLastBuild?:number, allowedSearchTools?:string[]}) {
  if (run.requestedThresholds?.reviewPolicy !== 'supplementary' || !run.searchCallsTotal ||
      run.searchCallsAtLastBuild !== run.searchCallsTotal) return false
  const allowed = normalizeAllowedSearchTools(run.allowedSearchTools)
  return Array.isArray(run.searchSignatures) && run.searchSignatures.some(signature=>{
    const [tool,query] = signature.split('|')
    return !!query && (!allowed || isAllowedDiscoverySource(tool,allowed)) &&
      /\b(surveys?|reviews?|overview|meta[- ]analysis|taxonomy)\b|обзор/iu.test(query)
  })
}

export function runQualityGates(workspace: string, sessionId?: string, opts?: { minSources?: number; minEvidence?: number; requirePlanCompletion?: boolean; outputDir?: string; researchKind?: string }): { results: GateResult[]; summary: string } {
  // 'general' = non-academic web research. It reuses the whole tuned pipeline but
  // relaxes the academic-only gates (survey/review coverage and recency), because
  // general web pages rarely are surveys and often carry no publication year.
  // 'academic' (default) keeps the science pipeline byte-for-byte unchanged.
  const general = String(opts?.researchKind || 'academic') === 'general'
  const minSources = numericThreshold(opts?.minSources, 5, 1)
  const minEvidence = numericThreshold(opts?.minEvidence, 3, 0)
  const minSelected = numericThreshold((opts as any)?.minSelected, Math.min(12, minSources), 1)
  const minFullTextReads = numericThreshold((opts as any)?.minFullTextReads, Math.min(8, Math.ceil(minSelected * 0.6)), 0)
  const evidencePerSection = Math.max(1, Number((opts as any)?.evidencePerSection) || 2)
  const minReviewLike = reviewTarget(minSelected, (opts as any)?.minReviewLike)
  const results: GateResult[] = []

  // Invariant: any read source cited by supported evidence counts as selected. Run this
  // BEFORE reading corpus stats so selected_corpus_minimum / full_text_coverage reflect the
  // sources the pipeline actually used (fixes general/web runs where cross-language screening
  // under-selected everything and the gates saw selected = 0 despite real evidence).
  reconcileSelectedFromEvidence(workspace, opts?.outputDir)

  // Auto-reconcile plan checkboxes from REAL evidence coverage. plan_progress used to depend
  // purely on whether the model remembered to call update_plan_status — which conflicts with
  // the (correct) rule that checkboxes must never be used to fake gate coverage. That left the
  // model dithering and plan_progress stuck. Here we mark an item done iff it genuinely has an
  // assigned+read selected source and enough supported evidence rows (same bar as
  // plan_section_coverage). Monotonic: we only CHECK items, never uncheck — so manual/earlier
  // progress is preserved and plan_progress now tracks substance, consistent with coverage.
  reconcilePlanFromEvidence(workspace, opts?.outputDir, Math.max(1, Number((opts as any)?.evidencePerSection) || 2))

  const tracker = sessionId ? getSourceTracker(sessionId) : null
  const sourceCount = tracker?.count() ?? 0
  const corpus = corpusStats(workspace, opts?.outputDir)
  const totalSources = opts?.outputDir ? corpus.total : Math.max(sourceCount, corpus.total)
  results.push(totalSources >= minSources
    ? pass('source_coverage', Math.min(100, Math.round(totalSources / minSources * 100)))
    : fail('source_coverage', [`Only ${totalSources} source(s); target is at least ${minSources}.`], Math.round(totalSources / minSources * 100)))

  const claims = uniqueClaims(loadActiveEvidence(workspace, opts?.outputDir))
  // Count nested passages once, but check provenance for every claim below.
  const distinct=distinctSupportingPassages(claims)
  const eStats = {total:distinct.length,supported:distinct.filter(e=>e.status==='supported').length,
    needsReview:claims.filter(e=>e.status==='needs_review').length}
  results.push(eStats.total >= minEvidence
    ? pass('evidence_coverage', Math.min(100, Math.round(eStats.supported / Math.max(1, eStats.total) * 100)), eStats.needsReview ? [`${eStats.needsReview} claim(s) still need review.`] : [])
    : fail('evidence_coverage', [`Only ${eStats.total} evidence claim(s); target is at least ${minEvidence}.`], Math.round(eStats.total / Math.max(1, minEvidence) * 100)))

  const provenanceCorpus = loadCorpus(workspace, opts?.outputDir)
  const provenance = new Map(claims.map(c => [c.id, evidenceProvenanceFindings(workspace, c, provenanceCorpus)]))
  const groundedCount = claims.filter(c => c.status === 'supported' && !provenance.get(c.id)?.length).length
  results.push(groundedCount > 0 ? pass('evidence_base_integrity', 100)
    : fail('evidence_base_integrity', ['No grounded evidence claim is available. Read an accessible source and record a verifiable passage; an empty report cannot satisfy research completion.']))
  const unresolved = claims.filter((claim) => {
    const hasStableSource = claim.sourceIdxs.length > 0 || Boolean(claim.corpusIds?.length) || Boolean(claim.sourceUrls?.length)
    return !hasStableSource || claim.status !== 'supported' || Boolean(provenance.get(claim.id)?.length)
  })
  results.push(unresolved.length === 0
    ? pass('claim_support', 100)
    : {
        ...fail('claim_support', unresolved.slice(0, 5).map(c =>
          `${c.id}: ${c.status}; ${(provenance.get(c.id) ?? []).map(issue => issue.message).join(' ') || 'Inspect the source and update this claim_id with a supported finding and a verbatim quote, or explicitly defer it with a reason.'}`),
          Math.max(0, 100 - unresolved.length * 20)),
        claimFailures: unresolved.map(c => ({
          id: c.id, status: c.status, codes: (provenance.get(c.id) ?? []).map(issue => issue.code),
        })),
      })

  const plan = parsePlan(workspace, opts?.outputDir)
  const progress = planProgress(plan)
  if (plan.length > 0 || opts?.requirePlanCompletion) {
    results.push(progress.pct >= 80
      ? pass('plan_progress', progress.pct)
      : fail('plan_progress', [`Plan is ${progress.pct}% complete (${progress.done}/${progress.total}).`], progress.pct))
  }

  const entries = loadCorpus(workspace, opts?.outputDir)
  const currentYear = new Date().getFullYear()
  const fresh = entries.filter((e) => e.year && e.year >= currentYear - 1).length
  if (entries.length > 0) {
    results.push(general || fresh > 0
      ? pass('recency', general ? 100 : Math.min(100, Math.round(fresh / entries.length * 100)), general
        ? ['Recency is not enforced for general (web) research; web pages often lack a publication year.']
        : [`${fresh}/${entries.length} corpus item(s) are from ${currentYear - 1}+.`])
      : fail('recency', ['No recent corpus item found from the last two years.'], 0))
  }

  const selected = uniqueCorpusWorks(entries.filter((e) => e.screeningStatus === 'selected')
    .sort((a,b) => Number(isFullTextRead(b)) - Number(isFullTextRead(a))))
  let supplementarySearch = false
  try {
    const run = JSON.parse(fs.readFileSync(path.join(researchDir(workspace, opts?.outputDir), 'run.json'), 'utf8'))
    supplementarySearch = reviewedSearch(run)
    const allowed = normalizeAllowedSearchTools(run.allowedSearchTools)
    if (allowed) {
      const outside = selected.filter(e => !isAllowedDiscoverySource(e.sourceTool, allowed))
      results.push(outside.length
        ? fail('allowed_search_sources', outside.map(e => `${e.id}: discovery source ${e.sourceTool || 'unknown'} is outside the configured whitelist. Replace or reject this source.`))
        : pass('allowed_search_sources', 100))
    }
  } catch { /* No persisted source policy for this run. */ }
  const selectedRead = selected.filter(isFullTextRead)
  const missingArtifacts = selectedRead.filter(e => !hasReadableCorpusArtifact(workspace, e) || hasTruncatedCorpusArtifact(workspace,e))
  results.push(!missingArtifacts.length ? pass('full_text_artifact_integrity', 100)
    : fail('full_text_artifact_integrity', missingArtifacts.slice(0, 8).map(e => hasTruncatedCorpusArtifact(workspace,e)
      ? `${e.id}: stored full-text artifact is truncated. Call read_corpus_item with this id and refresh:true once, then inspect the complete saved source; a preview is not a full-text read.`
      : `${e.id}: marked read but no accessible nonempty local text; fetch the source again or correct its read status.`)))
  const highPriority = selected.filter((e) => e.readPriority === 'high')
  const highPriorityRead = highPriority.filter(isFullTextRead)
  const screenParams = runScreenParams(workspace, opts?.outputDir)
  const reviewCandidates = selected.filter(isReviewLike)
  const selectedReviewLike = minFullTextReads > 0 ? reviewCandidates.filter(isFullTextRead) : reviewCandidates
  const unreadReviews = reviewCandidates.filter(e => !isFullTextRead(e) && e.readStatus !== 'failed' && e.readStatus !== 'read')
  const weakTopicSelected = selected.filter((e) => (e.topicalPrecisionScore ?? e.relevanceScore ?? 0) < MIN_SELECTABLE_TOPICAL_PRECISION)
  const failedHighPriority = highPriority.filter((e) => e.readStatus === 'failed' || (e.readStatus === 'read' && !isFullTextRead(e)))
  const rawUnscreened = entries.filter((e) => !e.screeningStatus || e.screeningStatus === 'raw').length
  results.push(selected.length >= minSelected
    ? pass('selected_corpus_minimum', Math.min(100, Math.round(selected.length / minSelected * 100)))
    : fail('selected_corpus_minimum', [
      rawUnscreened > 0
        // The corpus already holds enough sources — they are just not screened yet. Tell
        // the agent to screen (cheap, local) instead of interpreting this as "search more".
        ? `Only ${selected.length} selected corpus item(s); target is at least ${minSelected}. ${rawUnscreened} corpus item(s) are still UNSCREENED — run screen_corpus (min_selected: ${minSelected}) to screen and promote on-topic items FIRST; do not search for more sources until the existing corpus has been screened.`
        // Corpus is fully screened and still short → screening is EXHAUSTED. Re-running it is a
        // no-op. The only way to reach the target is to GATHER MORE: search again with NEW,
        // different queries and a shifted/widened date window, then build_corpus (auto-screens).
        : `Only ${selected.length} selected corpus item(s); target is at least ${minSelected}. The corpus is fully screened — re-screening will NOT add more. Gather genuinely new sources with specific queries for thin plan subtopics, synonyms, method/author names and permitted indexes. Preserve the user's date range and source restrictions; widening them requires the user's instruction. Then build_corpus. Do not repeat identical searches or fabricate sources to meet a count. Document a genuine availability shortfall.`,
    ], Math.round(selected.length / minSelected * 100)))

  const reviewLimitation = supplementarySearch && !general && !unreadReviews.length && !rawUnscreened &&
    selectedReviewLike.length < minReviewLike && (opts as any)?.minReviewLike == null
  results.push(general || selected.length === 0 || selectedReviewLike.length >= minReviewLike || reviewLimitation
    ? pass('review_source_coverage', selected.length ? Math.min(100, Math.round(selectedReviewLike.length / minReviewLike * 100)) : 100, general && selected.length
      ? ['Survey/review coverage is not required for general (web) research.']
      : reviewLimitation ? [`Targeted search found ${selectedReviewLike.length}/${minReviewLike} qualifying reviews. Disclose the shortfall in the report.`] : [])
    : fail('review_source_coverage', [
      `Only ${selectedReviewLike.length} selected review/survey source(s)${minFullTextReads ? ' with full text read' : ''}; target is at least ${minReviewLike}. ${unreadReviews.length ? 'Read selected reviews first via read_corpus_item: '+unreadReviews.slice(0,3).map(e=>e.id).join(', ') : 'Add accessible survey/review papers before synthesis.'}`,
      ...entries.filter(e => pendingReviewCandidate(workspace, e, screenParams))
        .slice(0, 3).map(e => `Review candidate already in corpus: ${e.id}: ${e.title}. Relevance=${e.topicalPrecisionScore ?? 'unassessed'}, read=${e.readStatus ?? 'unread'}. Inspect with read_corpus_item and reassess relevance/date eligibility before another search. This is a candidate, not an accepted source; never select it just to meet the quota.`),
    ], Math.round(selectedReviewLike.length / minReviewLike * 100)))

  results.push(weakTopicSelected.length === 0
    ? pass('topical_precision', 100)
    : fail('topical_precision', [
      `${weakTopicSelected.length} selected source(s) are off-topic (precision < ${MIN_SELECTABLE_TOPICAL_PRECISION}). Remove them with reject_corpus_items (ids: ${weakTopicSelected.slice(0, 12).map((e) => e.id).join(',')}) — rejection is sticky and will not be undone by later screening. Do NOT search for replacements just to keep the count.`,
      ...weakTopicSelected.slice(0, 8).map((e) => `${e.id}: precision=${e.topicalPrecisionScore ?? e.relevanceScore ?? 0}; ${e.title}`),
    ], Math.max(0, 100 - weakTopicSelected.length * 10)))

  const readTarget = minFullTextReads
  results.push(readTarget === 0 || selectedRead.length >= readTarget
    ? pass('full_text_coverage', selected.length ? Math.round(selectedRead.length / selected.length * 100) : 100, highPriority.length ? [`High-priority read coverage: ${highPriorityRead.length}/${highPriority.length}.`] : [])
    : fail('full_text_coverage', [`Only ${selectedRead.length}/${selected.length} selected item(s) read; target is at least ${readTarget}.`], selected.length ? Math.round(selectedRead.length / selected.length * 100) : 0))

  results.push(failedHighPriority.length === 0
    ? pass('high_priority_availability', 100)
    : fail('high_priority_availability', failedHighPriority.slice(0, 8).map((e) => `${e.id}: ${e.title}; ${e.readReason ?? 'failed full-text read'}. Do not repeat batch reads of this failed item. Find a genuinely accessible open-access copy, or reject_corpus_items this unavailable item and gather an accessible replacement within the original date/source constraints.`), Math.max(0, 100 - failedHighPriority.length * 15)))

  const unreadTop = selected
    .filter((e) => e.readStatus !== 'read' && e.status !== 'read')
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
  results.push(unreadTop.length === 0 || selectedRead.length >= readTarget
    ? pass('unread_top_sources', 100, unreadTop.length ? [`${unreadTop.length} top selected source(s) still unread but minimum read threshold is met.`] : [])
    : fail('unread_top_sources', unreadTop.map((e) => `${e.id}: ${e.title}`), 0))

  const corpusLinked = claims.filter((claim) => claim.corpusIds?.length).length
  results.push(claims.length === 0 || corpusLinked >= Math.ceil(claims.length * 0.8)
    ? pass('evidence_to_corpus_linkage', claims.length ? Math.round(corpusLinked / claims.length * 100) : 100)
    : fail('evidence_to_corpus_linkage', [`Only ${corpusLinked}/${claims.length} evidence claim(s) link to stable corpus IDs.`], Math.round(corpusLinked / Math.max(1, claims.length) * 100)))

  if (plan.length > 0) {
    const held=loadEvidence(workspace,opts?.outputDir).filter(e=>e.review && e.deferredReason)
    const coverage = planCoverage(plan,entries.filter(e=>e.screeningStatus==='selected'),claims,evidencePerSection)
    const missingPlan=coverage.filter(d=>d.short)
    // Count each useful addition, even while the same question remains open.
    const coverageScore=Math.floor(100*coverage.reduce((sum,c)=>sum+(c.read.length ? Math.min(evidencePerSection,c.have) : 0),0)/(coverage.length*evidencePerSection))
    // Precise, actionable blockers: the recurring failure mode is NOT missing sources but
    // under-extraction — the model reads N sources for a subtopic then never mines evidence from
    // them. So when read sources exist for a short section, name their IDs and say exactly how many
    // more claims to extract, instead of the misleading "needs selected+read sources".
    results.push(missingPlan.length === 0
      ? pass('plan_section_coverage', 100)
      : fail('plan_section_coverage', missingPlan.slice(0, 8).map(({ item, assigned, read:readForPlan, unused, have }) => {
          const reviewed=held.filter(e=>(e.planItemId||e.topic)===item.id)
          if (reviewed.length) {
            const ids=reviewed.slice(0,5).map(e=>e.id+'='+e.review!.verdict).join(', ')
            return `${item.id}: only ${have}/${evidencePerSection} direct findings. Passage review excluded ${ids}. Check the exact relationship. For inference, narrow the claim to the observation with claim_id only if it answers this question. For context, find a different passage or an independent source. Unknown means the review could not run. Never restate a rejected conclusion to fill a quota.`
          }
          if (readForPlan.length > 0) {
            const preferUnused = have > 0 && unused.length > 0
            const ids = (preferUnused ? unused : readForPlan).slice(0, 5).map((e) => e.id).join(', ')
            const hint = preferUnused ? ' Prefer these unused sources for an independent finding. Do not translate or restate a finding already recorded in this section.' : ''
            return `${item.id}: only ${have}/${evidencePerSection} evidence — extract ${Math.max(1, evidencePerSection - have)} more via extract_evidence_from_corpus_item from ALREADY-READ source(s): ${ids}.${hint}`
          }
          const reachable = assigned.filter(e => e.readStatus !== 'failed' && !(e.readStatus === 'read' && !isFullTextRead(e)))
          if (reachable.length > 0) {
            const ids = reachable.slice(0, 5).map((e) => e.id).join(', ')
            return `${item.id}: ${reachable.length} assigned source(s) not read yet — read_full_text_batch (${ids}), then extract evidence.`
          }
          return `${item.id}: no accessible selected source assigned${assigned.length ? ' (assigned items already failed; do not retry an empty read batch)' : ''} — assign_corpus_to_plan a genuinely relevant read source and extract evidence, or discover an accessible source within the original constraints. Do not invent coverage; disclose a genuine availability shortfall under the configured quality policy.`
        }), coverageScore))
  }

  const dateViolations = entries.filter(e => e.screeningStatus === 'selected').filter((e) => violatesStrictCorpusDateWindow(e, screenParams)
    || e.screeningReason?.toLowerCase().includes('outside strict date range'))
  results.push(dateViolations.length === 0
    ? pass('date_range_compliance', 100)
    : fail('date_range_compliance', [`${dateViolations.length} selected source(s) outside the strict window or missing a confirmed date: ${dateViolations.map(e => e.id).join(', ')}. Run screen_corpus with the original bounds. Do not waive the date requirement.`], 0))

  // Rejected discovery hits are a successful screening outcome, not report noise.
  // Counting them forced endless re-screening of correctly rejected/out-of-date hits.
  const selectedNoise = selected.filter(e => e.semanticOnTopic === false || (e.topicalPrecisionScore ?? e.relevanceScore ?? 0) < MIN_SELECTABLE_TOPICAL_PRECISION)
  const excluded = entries.filter(e => e.screeningStatus === 'rejected').length
  results.push(selectedNoise.length === 0
    ? pass('noise_ratio',100,excluded ? [`${excluded} rejected discovery hit(s) excluded from the evidence base.`] : [])
    : fail('noise_ratio',selectedNoise.slice(0,8).map(e => `${e.id}: noisy/off-topic selected source; reject it instead of recycling rejected discovery hits.`),Math.max(0,100-selectedNoise.length*10)))

  const quoteLinked = claims.filter((claim) => claim.quote || claim.notes?.toLowerCase().includes('abstract')).length
  results.push(claims.length === 0 || quoteLinked >= Math.ceil(claims.length * 0.7)
    ? pass('report_citation_coverage', claims.length ? Math.round(quoteLinked / claims.length * 100) : 100)
    : fail('report_citation_coverage', [`Only ${quoteLinked}/${claims.length} evidence claim(s) have a quote/passage or explicit abstract-only caveat.`], Math.round(quoteLinked / Math.max(1, claims.length) * 100)))

  const reportPath = path.join(researchDir(workspace, opts?.outputDir), 'report.md')
  if (fs.existsSync(reportPath)) {
    const report = fs.readFileSync(reportPath, 'utf-8')
    let synthesisFailed = /^## (Синтез требует проверки|Synthesis Requires Review)$/m.test(report)
    try { synthesisFailed ||= JSON.parse(fs.readFileSync(path.join(researchDir(workspace, opts?.outputDir), 'synthesis-attempts.json'), 'utf8')).status === 'failed' } catch {}
    const headings = (report.match(/^##\s+/gm) || []).length
    const tables = (report.match(/^\|.+\|\s*$/gm) || []).length
    const markdownLinks = (report.match(/\[[^\]]+\]\((https?:\/\/|[^)#][^)]+)\)/g) || []).length
    const localArtifactLinks = (report.match(/\[[^\]]*(?:full text|полный текст|локальный артефакт)[^\]]*\]\((?:\.\/)?fulltext\/[^)]+\)/gi) || []).length
    const sourceIdLinks = (report.match(/\[[a-f0-9]{10}\]\(https?:\/\/[^)]+\)/gi) || []).length
    const metadataOnlyMentions = (report.match(/metadata-only|abstract-only|только метаданн|только аннотац/gi) || []).length
    const qSections = (report.match(/^##\s+Q\d+\./gm) || []).length
    const evidenceDumpIndex = report.search(/Приложение: evidence claims|Приложение: доказательные утверждения|Appendix: evidence claims/i)
    const evidenceDumpTooEarly = evidenceDumpIndex >= 0 && evidenceDumpIndex < Math.max(2500, report.length * 0.65)
    // Must match the headings composeSynthesisReport actually emits in each language
    // (RU: "## Недоступные источники высокого приоритета", EN: "## Unavailable High-Priority Sources").
    // A mismatch here makes the gate impossible to satisfy and the agent regenerates forever.
    const unavailableSection = /Недоступные источники высокого приоритета|Недоступные high-priority источники|Unavailable High-Priority Sources/i.test(report)
    const analyticalSections = [
      /executive summary|резюме|кратк/i,
      /method|метод|подход/i,
      /benchmark|метрик|оценк/i,
      /limitations|ограничен|риски/i,
      /future|trend|направлен|тренд/i,
      /матрица направлений|direction matrix/i,
    ].filter((rx) => rx.test(report)).length
    const appendixMatch = report.search(/Evidence matrix|Selected Corpus Appendix|Приложение: selected corpus/i)
    const appendixHeavy = appendixMatch >= 0 && appendixMatch < Math.max(800, report.length * 0.35)
    // General (web) reports are consumer-shaped: still a structured, link-rich narrative
    // grounded in read sources, but without the academic survey skeleton (Q-sections,
    // mandatory "unavailable high-priority sources" block, metadata-only caveats, local
    // fulltext artifacts). Academic reports keep the full, stricter contract unchanged.
    const interactiveEnough = general
      ? markdownLinks >= 6 && sourceIdLinks >= 4
      : markdownLinks >= 12 && localArtifactLinks >= 3 && sourceIdLinks >= 8
    const narrativeEnough = general
      ? report.length >= 2500 && headings >= 4 && analyticalSections >= 3
      : report.length >= 7500 && headings >= 8 && analyticalSections >= 5 && qSections >= Math.min(4, plan.length || 4)
    const structuredEnough = general
      ? tables >= 2
      : tables >= 8 && unavailableSection && metadataOnlyMentions >= 1
    const structure = narrativeEnough && structuredEnough && interactiveEnough && !appendixHeavy && !evidenceDumpTooEarly && !synthesisFailed
      ? pass('final_report_structure', 100)
      : fail('final_report_structure', [
        ...(synthesisFailed ? ['Automatic synthesis failed JSON/citation validation. Inspect synthesis-attempts.json and regenerate; do not present template-only sections as completed synthesis.'] : []),
        `report.md must be an interactive narrative synthesis${general ? ' (general/web shape)' : ''}: length=${report.length}, h2=${headings}, q_sections=${qSections}, analytical_sections=${analyticalSections}, table_rows=${tables}, markdown_links=${markdownLinks}, source_links=${sourceIdLinks}, local_artifact_links=${localArtifactLinks}, metadata_mentions=${metadataOnlyMentions}${appendixHeavy ? ', appendix appears too early' : ''}${evidenceDumpTooEarly ? ', evidence dump appears too early' : ''}${!general && !unavailableSection ? ', missing unavailable-source section' : ''}.`,
      ], Math.min(100, Math.round(report.length / 60)))
    if (synthesisFailed) structure.synthesisFailed = true
    results.push(structure)
  }

  const passed = results.filter((r) => r.passed).length
  const summary = `Quality gates: ${passed}/${results.length} passed.`
  try {
    fs.mkdirSync(path.dirname(qualityPath(workspace, opts?.outputDir)), { recursive: true })
    fs.writeFileSync(qualityPath(workspace, opts?.outputDir), JSON.stringify({ summary, results, at: Date.now(), inputFingerprint: qualityInputsFingerprint(workspace, opts?.outputDir) }, null, 2), 'utf-8')
  } catch {}
  return { results, summary }
}

/** Persist a (possibly post-processed) set of gate results to quality-gates.json. */
export function writeQualityGateSnapshot(workspace: string, outputDir: string | undefined, results: GateResult[]): void {
  const passed = results.filter((r) => r.passed).length
  const summary = `Quality gates: ${passed}/${results.length} passed.`
  try {
    fs.mkdirSync(path.dirname(qualityPath(workspace, outputDir)), { recursive: true })
    fs.writeFileSync(qualityPath(workspace, outputDir), JSON.stringify({ summary, results, at: Date.now(), inputFingerprint: qualityInputsFingerprint(workspace, outputDir) }, null, 2), 'utf-8')
  } catch {}
}

function safeMtimeMs(p: string): number {
  try { return fs.statSync(p).mtimeMs } catch { return 0 }
}

/**
 * Quality-gate results are authoritative ONLY if they were computed AFTER the latest
 * change to corpus/evidence. Otherwise the snapshot reflects an older, smaller run
 * (e.g. gates run at 4 selected, then the corpus grew to 70) and must NOT drive state
 * inference or be shown as current blockers — that is what made runs flap between
 * EVIDENCE and GATES_FAILED and chase stale "Only 4 selected" blockers in circles.
 */
export function isQualityGateSnapshotFresh(workspace: string, outputDir?: string): boolean {
  const dir = researchDir(workspace, outputDir)
  const gatesMs = safeMtimeMs(path.join(dir, 'quality-gates.json'))
  if (gatesMs === 0) return false
  const snapshot = readQualityGateFile(workspace, outputDir)
  if (snapshot?.inputFingerprint) return snapshot.inputFingerprint === qualityInputsFingerprint(workspace, outputDir)
  return gatesMs >= safeMtimeMs(path.join(dir, 'corpus.jsonl'))
    && gatesMs >= safeMtimeMs(path.join(dir, 'evidence.jsonl'))
    && gatesMs >= safeMtimeMs(path.join(dir, 'plan.md'))
}

export function isResearchReportReady(workspace: string, outputDir?: string): boolean {
  return fs.existsSync(path.join(researchDir(workspace, outputDir), 'report.md'))
    && isQualityGateSnapshotFresh(workspace, outputDir)
    && readQualityGateSnapshot(workspace, outputDir)?.allPassed === true
}

/** update_task can mirror plan questions and lag behind evidence reconciliation.
 * Only close matching questions on a current, fully covered report. Other
 * deliverables, verification criteria and project gates remain independent. */
export function reconcileVerifiedPlanSteps(workspace: string, outputDir: string, task: import('./task-state').AgentTask): void {
  if (task.protocol !== 'research' || !task.steps.some(step => step.status !== 'done') ||
      !isResearchReportReady(workspace, outputDir)) return
  const coverage = readQualityGateFile(workspace, outputDir)?.results?.find(r => r.gate === 'plan_section_coverage')
  if (!coverage?.passed || coverage.score !== 100) return
  const plan = parsePlan(workspace, outputDir)
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  for (const step of task.steps) {
    if (step.status === 'done') continue
    const matches = plan.filter(item => item.id.toLowerCase() === step.id.toLowerCase())
    if (matches.length !== 1 || !matches[0].done) continue
    const item = matches[0]
    const question = words(item.text.slice(item.id.length))
    const title = words(step.title)
    // Accept a shortened question, never extra instructions sharing the ID.
    if (!title.length || (title.length !== question.length && title.length < 5)) continue
    if (title.every((word, i) => question[i] === word)) step.status = 'done'
  }
}

export function latestQualityGateFailure(workspace: string, outputDir?: string, opts?: { ignoreGates?: string[] }): string | null {
  // Stale gate results (older than the current corpus/evidence) describe a run state
  // that no longer exists — surfacing them just confuses the agent. Ignore until re-run.
  if (!isQualityGateSnapshotFresh(workspace, outputDir)) return null
  const snap = readQualityGateSnapshot(workspace, outputDir)
  if (!snap || snap.allPassed) return null
  const ignored = new Set(opts?.ignoreGates ?? [])
  const failed = snap.failed.filter((r) => !ignored.has(r.gate))
  if (failed.length === 0) return null
  return failed.map((r) => `${r.gate}: ${r.blockers.join('; ') || 'failed'}`).join('\n')
}

function readQualityGateFile(workspace: string, outputDir?: string): QualityGateFile | null {
  const p = qualityPath(workspace, outputDir)
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8')) as QualityGateFile
  } catch {
    return null
  }
}

/** New snapshots carry all claim IDs independently of the five displayed examples.
 * Only legacy snapshots require decoding the original English diagnostic. */
export function rejectedQuotationIds(failure?: GateResult): Set<string> {
  const ids = new Set<string>()
  if (!failure || failure.passed || failure.gate !== 'claim_support') return ids
  if (failure.claimFailures !== undefined) {
    if (Array.isArray(failure.claimFailures)) for (const row of failure.claimFailures) {
      if (row?.status === 'needs_review' && row.codes?.length === 1 && ['quote_not_found','title_only'].includes(row.codes[0])) ids.add(row.id)
    }
    return ids
  }
  const suffix = ': needs_review; Quotation not found in the linked local source text or abstract; re-read and copy a real passage.'
  for (const line of failure.blockers) {
    if (line.startsWith('C-') && line.endsWith(suffix)) ids.add(line.slice(0, -suffix.length))
  }
  return ids
}

export function readQualityGateSnapshot(workspace: string, outputDir?: string): {
  passed: number
  total: number
  failed: GateResult[]
  allPassed: boolean
} | null {
  const data = readQualityGateFile(workspace, outputDir)
  if (!data) return null
  const results = data.results || []
  const failed = results.filter((r) => !r.passed)
  const passed = results.filter((r) => r.passed).length
  return { passed, total: results.length, failed, allPassed: failed.length === 0 && results.length > 0 }
}

// Internal gate names → calm, non-technical phrases for the end user. We deliberately
// avoid exposing gate names, tool names ("generate_evidence_report"), IDs or HTTP errors
// in the chat: this is an auto-research run, the user just needs a friendly progress note.
// The full technical blockers still go to the model via the supervisor directive.
const GATE_FRIENDLY: Record<string, { ru: string; en: string }> = {
  source_coverage: { ru: 'расширяю список источников', en: 'broadening the source list' },
  evidence_coverage: { ru: 'добираю доказательства', en: 'gathering more evidence' },
  claim_support: { ru: 'перепроверяю утверждения', en: 'double-checking claims' },
  plan_progress: { ru: 'закрываю пункты плана', en: 'wrapping up the plan' },
  recency: { ru: 'добавляю свежие источники', en: 'adding recent sources' },
  selected_corpus_minimum: { ru: 'отбираю больше источников', en: 'selecting more sources' },
  review_source_coverage: { ru: 'добавляю обзорные статьи', en: 'adding survey/review sources' },
  topical_precision: { ru: 'уточняю релевантность источников', en: 'refining source relevance' },
  full_text_coverage: { ru: 'дочитываю источники', en: 'finishing full-text reads' },
  high_priority_availability: { ru: 'заменяю недоступные источники', en: 'replacing unavailable sources' },
  unread_top_sources: { ru: 'дочитываю ключевые источники', en: 'reading key sources' },
  evidence_to_corpus_linkage: { ru: 'связываю доказательства с источниками', en: 'linking evidence to sources' },
  plan_section_coverage: { ru: 'довожу покрытие по подзадачам', en: 'filling coverage per subtopic' },
  date_range_compliance: { ru: 'привожу источники к нужному периоду', en: 'aligning sources to the date range' },
  noise_ratio: { ru: 'чищу список источников', en: 'cleaning up the source list' },
  report_citation_coverage: { ru: 'добавляю цитаты к выводам', en: 'adding citations to findings' },
}

/** Friendly, non-technical gate progress for the chat UI (auto-research). */
export function formatQualityGateUserStatus(
  workspace: string,
  outputDir?: string,
  lang: 'ru' | 'en' = 'ru',
  afterReport = false,
): string | null {
  const snap = readQualityGateSnapshot(workspace, outputDir)
  if (!snap) return null
  const ru = lang === 'ru'

  if (snap.allPassed) {
    if (afterReport) {
      if (!isResearchReportReady(workspace, outputDir)) return null
      return ru ? '✅ Отчёт готов и проверен.' : '✅ Report ready and verified.'
    }
    return ru
      ? '✅ Проверки качества пройдены — формирую финальный отчёт…'
      : '✅ Quality checks passed — building the final report…'
  }

  if (snap.failed.length > 0 && snap.failed.every((r) => r.gate === 'final_report_structure')) {
    return ru
      ? '📝 Данные готовы — дорабатываю и переписываю отчёт…'
      : '📝 Data is ready — polishing and rewriting the report…'
  }

  const phrases: string[] = []
  for (const r of snap.failed) {
    const phrase = GATE_FRIENDLY[r.gate]?.[lang] ?? (ru ? 'довожу качество данных' : 'polishing the data')
    if (!phrases.includes(phrase)) phrases.push(phrase)
    if (phrases.length >= 3) break
  }
  const joined = phrases.join(ru ? ', ' : ', ')
  return ru
    ? `🔧 Проверки пока не пройдены — ${joined}.`
    : `🔧 Quality checks pending — ${joined}.`
}

export function formatGateResults(workspace: string, sessionId: string | undefined, outputDir: string | undefined, results: GateResult[], summary: string): string {
  const lines = [`# Research Quality Gates`, '', summary, '']
  for (const r of results) {
    lines.push(`## ${r.passed ? 'PASS' : 'FAIL'} ${r.gate}${r.score !== undefined ? ` (${r.score}%)` : ''}`)
    for (const b of r.blockers) lines.push(`- Blocker: ${b}`)
    for (const w of r.warnings) lines.push(`- Warning: ${w}`)
    if (r.blockers.length === 0 && r.warnings.length === 0) lines.push('- No issues.')
    lines.push('')
  }
  if (loadEvidence(workspace, outputDir).length > 0) {
    lines.push('---', '', verifyClaims(workspace, sessionId, outputDir))
  }
  return lines.join('\n')
}

export function formatGateReport(workspace: string, sessionId?: string, outputDir?: string): string {
  const stored = readQualityGateFile(workspace, outputDir)
  if (stored?.results?.length) {
    const summary = stored.summary || `Quality gates: ${stored.results.filter((r) => r.passed).length}/${stored.results.length} passed.`
    return formatGateResults(workspace, sessionId, outputDir, stored.results, summary)
  }

  const { results, summary } = runQualityGates(workspace, sessionId, { outputDir })
  return formatGateResults(workspace, sessionId, outputDir, results, summary)
}
