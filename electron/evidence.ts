import { tableMeasurementIssue } from './research-tables'
import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import { getSourceTracker } from './sources'
import { isReviewLike, type CorpusScreenOptions, runScreenParams, violatesStrictCorpusDateWindow, loadCorpus, saveCorpus, isFullTextRead, type CorpusEntry } from './corpus'
import { resolveResearchDir } from '../research-paths'

export interface EvidenceClaim {
  id: string
  topic?: string
  claim: string
  sourceIdxs: number[]
  corpusIds?: string[]
  sourceUrls?: string[]
  passageId?: string
  localPath?: string
  quoteStart?: number
  quoteEnd?: number
  planItemId?: string
  evidenceType?: 'primary_result' | 'survey_statement' | 'benchmark' | 'safety_claim' | 'background'
  quote?: string
  confidence: 'high' | 'medium' | 'low' | 'speculative'
  support: 'supports' | 'contradicts' | 'background' | 'weak'
  status: 'supported' | 'contested' | 'unsupported' | 'needs_review'
  review?: import('./evidence-review').ClaimReview
  deferredReason?: string
  notes?: string
  createdAt: number
}

function researchDir(workspace: string, outputDir?: string): string {
  return resolveResearchDir(workspace, outputDir)
}

function evidencePath(workspace: string, outputDir?: string): string {
  return path.join(researchDir(workspace, outputDir), 'evidence.jsonl')
}

function claimsPath(workspace: string, outputDir?: string): string {
  return path.join(researchDir(workspace, outputDir), 'claims.jsonl')
}

function makeId(): string {
  return `C-${crypto.randomUUID().slice(0, 8)}`
}

export function loadEvidence(workspace: string, outputDir?: string): EvidenceClaim[] {
  const p = evidencePath(workspace, outputDir)
  if (!fs.existsSync(p)) return []
  try {
    const rows: EvidenceClaim[] = []
    const corpus = loadCorpus(workspace,outputDir)
    for (const line of fs.readFileSync(p, 'utf-8').split('\n')) {
      if (!line.trim()) continue
      try {
        rows.push(annotateAbstractEvidence(normalizeEvidenceClaim(JSON.parse(line) as EvidenceClaim),corpus))
      } catch {
        // Keep the evidence store usable even if one JSONL row was truncated.
      }
    }
    return rows
  } catch { return [] }
}

function normalizeEvidenceClaim(row: EvidenceClaim): EvidenceClaim {
  const sourceIdxs = Array.isArray(row.sourceIdxs) ? row.sourceIdxs : []
  const corpusIds = Array.isArray(row.corpusIds) ? row.corpusIds : []
  const sourceUrls = Array.isArray(row.sourceUrls) ? row.sourceUrls : []
  const support = normalizeSupport(row.support)
  return {
    ...row,
    sourceIdxs,
    corpusIds,
    sourceUrls,
    support,
    confidence: normalizeConfidence(row.confidence),
    status: row.status,
  }
}

function annotateAbstractEvidence(row: EvidenceClaim, corpus: CorpusEntry[]): EvidenceClaim {
  const linked = corpus.filter(entry => row.corpusIds?.includes(entry.id))
  if (linked.length && linked.every(entry => entry.readStatus === 'read' && !isFullTextRead(entry)) && !row.notes?.toLowerCase().includes('abstract-only')) {
    row.notes = [row.notes,'abstract-only evidence: the accessible artifact is an abstract, not the full paper.'].filter(Boolean).join(' ')
  }
  return row
}

/** Preserve rejected-source observations in the ledger, without using them to
 * satisfy completion checks or synthesize the current report. Unknown links stay
 * active so provenance checks still fail rather than silently hiding bad IDs. */
// A bare corpus ID is not a substitute for an actual passage from the work.
export function citedPlanSources(rows: EvidenceClaim[], question: string) {
  return new Set(rows.filter(c => !c.deferredReason && c.status === 'supported' &&
    (c.planItemId || c.topic) === question && c.support === 'supports' && c.quote?.trim() &&
    c.corpusIds?.length === 1).map(c => c.corpusIds![0]))
}

export function loadActiveEvidence(workspace: string, outputDir?: string): EvidenceClaim[] {
  const params = runScreenParams(workspace, outputDir)
  const excluded = new Set(loadCorpus(workspace,outputDir).filter(e => violatesStrictCorpusDateWindow(e, params) || e.pinnedStatus === 'rejected' || e.screeningStatus === 'rejected').map(e => e.id))
  return loadEvidence(workspace,outputDir).filter(row => !row.deferredReason && !(row.corpusIds ?? []).some(id => excluded.has(id)))
}

/**
 * Enforce the invariant: a corpus source that was actually READ and is cited by at least
 * one SUPPORTED evidence claim must be part of the `selected` set. Screening is a heuristic
 * pre-filter and can under-select — most notably for general (web) research where a
 * cross-language query (e.g. a Russian question over English web pages) drives topical
 * precision below the selection threshold, leaving `selected = 0`. Without this, the pipeline
 * can read sources, extract grounded evidence, and still render an EMPTY report (0 selected →
 * 0 presented), which is exactly the "info collected but 0 read sources" symptom.
 *
 * We only promote sources the agent genuinely read AND grounded a supported claim in, so we
 * never inject unread/off-topic noise. Manually pinned rejections are always respected.
 * Returns the number of newly promoted sources.
 */
export function reconcileSelectedFromEvidence(workspace: string, outputDir?: string): number {
  const evidenced = new Set<string>()
  for (const claim of loadEvidence(workspace, outputDir)) {
    if (claim.deferredReason || claim.status !== 'supported') continue
    for (const cid of claim.corpusIds || []) if (cid) evidenced.add(cid)
  }
  if (evidenced.size === 0) return 0
  const corpus = loadCorpus(workspace, outputDir)
  const params = runScreenParams(workspace, outputDir)
  let promoted = 0
  for (const entry of corpus) {
    const isRead = entry.readStatus === 'read' || entry.status === 'read'
    if (!isRead) continue
    if (!evidenced.has(entry.id) || violatesStrictCorpusDateWindow(entry, params)) continue
    if (entry.pinnedStatus === 'rejected') continue
    if (entry.screeningStatus === 'selected') continue
    entry.screeningStatus = 'selected'
    if (!entry.readPriority || entry.readPriority === 'low') entry.readPriority = 'medium'
    entry.screeningReason = `Auto-selected: read and cited by supported evidence. ${entry.screeningReason ?? ''}`.trim()
    entry.updatedAt = Date.now()
    promoted++
  }
  if (promoted > 0) saveCorpus(workspace, corpus, outputDir)
  return promoted
}

export function saveEvidence(workspace: string, rows: EvidenceClaim[], outputDir?: string): void {
  const p = evidencePath(workspace, outputDir)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf-8')
  try {
    fs.writeFileSync(claimsPath(workspace, outputDir), rows.map((row) => JSON.stringify({
      id: row.id,
      claim: row.claim,
      status: row.status,
      review: row.review,
      confidence: row.confidence,
      sources: row.sourceIdxs,
      corpusIds: row.corpusIds ?? [],
      planItemId: row.planItemId,
      evidenceType: row.evidenceType,
    })).join('\n') + (rows.length ? '\n' : ''), 'utf-8')
  } catch {}
}

function normalizeConfidence(value: string | undefined): EvidenceClaim['confidence'] {
  return ['high', 'medium', 'low', 'speculative'].includes(String(value)) ? value as EvidenceClaim['confidence'] : 'medium'
}

function normalizeSupport(value: string | undefined): EvidenceClaim['support'] {
  return ['supports', 'contradicts', 'background', 'weak'].includes(String(value)) ? value as EvidenceClaim['support'] : 'supports'
}

export function normalizeClaimKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ')
}

function supportedStatus(support: EvidenceClaim['support'], sourceIdxs: number[], corpusIds: string[], sourceUrls: string[]): EvidenceClaim['status'] {
  if (support === 'contradicts') return 'contested'
  if (support === 'weak') return 'needs_review'
  return sourceIdxs.length > 0 || corpusIds.length > 0 || sourceUrls.length > 0 ? 'supported' : 'needs_review'
}

export type EvidenceSaved = (change: {
  id: string
  deferred?: boolean
  previous?: EvidenceClaim['status']
  status: EvidenceClaim['status']
}) => void

// Retrieval only. A matching phrase locates a passage, never proves a claim.
// Bind each choice to this row and the current file so stale IDs fail closed.
export function quoteRepairChoices(workspace: string, row: EvidenceClaim, corpus: CorpusEntry[]) {
  const contested = row.status === 'contested' && row.support === 'contradicts'
  if ((!contested && row.status !== 'needs_review') || !row.quote || row.corpusIds?.length !== 1) return
  const entry = corpus.find(c => c.id === row.corpusIds![0])
  if (!entry || entry.pinnedStatus === 'rejected' || entry.screeningStatus !== 'selected' || !isFullTextRead(entry)) return
  // A contradiction is not a typo. An inspection token can only exclude
  // this row. A correction must provide its own exact quote and support.
  if (contested) {
    const source = readLocalText(workspace, entry.localPath)
    if (!source.trim()) return
    const digest = crypto.createHash('sha256').update(JSON.stringify([row.id,entry.id,row.claim,row.quote,source])).digest('hex')
    return {claim_id:row.id,corpus_ids:entry.id,plan_item_id:row.planItemId,claim:row.claim,
      passage_id:'excerpt-contested-'+digest.slice(0,12),passage:'',previous_quote:row.quote.slice(0,1200)}
  }
  const issues = evidenceProvenanceFindings(workspace, row, [entry])
  if (issues.length !== 1 || !['quote_not_found','title_only'].includes(issues[0].code)) return
  const source = readLocalText(workspace, entry.localPath)
  const body = source.replace(/^[\s\S]{0,3000}?\r?\n---\r?\n/, '')
  const words = (s: string) => s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const phrases = (tokens: string[]) => new Set(tokens.slice(4).map((_, i) => tokens.slice(i, i + 5).join(' ')))
  const keys = phrases(words(row.quote.slice(0, 4000)))
  if (!body.trim()) return
  let best = '', score = 0
  for (const paragraph of (keys.size && issues[0].code!=='title_only' ? body.split(/\r?\n\s*\r?\n/) : [])) {
    // Overlap windows in long PDF paragraphs, but never concatenate separate spans.
    for (let i = 0; i < paragraph.length; i += 800) {
      const span = paragraph.slice(i, i + 1200).trim()
      let hits = 0
      for (const phrase of phrases(words(span))) if (keys.has(phrase)) hits++
      if (hits > score) { best = span; score = hits }
      if (i + 1200 >= paragraph.length) break
    }
  }
  // A completely invented quotation has no matching span. Bind a rejection
  // token to the exact source and row so it can still be inspected and set
  // aside. An empty passage can never be copied into supported evidence.
  const digest = crypto.createHash('sha256').update(JSON.stringify([row.id, entry.id, row.claim, row.quote, source])).digest('hex')
  return { claim_id: row.id, corpus_ids: entry.id, plan_item_id: row.planItemId, claim: row.claim,
    passage_id: 'excerpt-' + (best ? '' : 'unmatched-') + digest.slice(0, 12), passage: best }
}

export function recordEvidence(
  workspace: string,
  claim: string,
  sourceRefs: string | number[] | undefined,
  opts?: { claimId?: string; deferReason?: string; passageId?: string; quote?: string; confidence?: string; support?: string; topic?: string; notes?: string; sessionId?: string; outputDir?: string },
  onSaved?: EvidenceSaved,
): string {
  const trimmed = String(claim ?? '').trim()
  if (!trimmed) return 'Error: claim is required.'
  const sourceIdxs = Array.isArray(sourceRefs)
    ? sourceRefs.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : String(sourceRefs ?? '').split(/[,\s]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0)
  const support = normalizeSupport(opts?.support)
  const corpusIds = parseStringList((opts as any)?.corpusIds)
  const sourceUrls = parseStringList((opts as any)?.sourceUrls)
  const row: EvidenceClaim = {
    id: makeId(),
    topic: opts?.topic,
    claim: trimmed,
    sourceIdxs,
    corpusIds,
    sourceUrls,
    localPath: (opts as any)?.localPath,
    passageId: (opts as any)?.passageId,
    planItemId: (opts as any)?.planItemId,
    evidenceType: normalizeEvidenceType((opts as any)?.evidenceType),
    quote: opts?.quote,
    confidence: normalizeConfidence(opts?.confidence),
    support,
    status: supportedStatus(support, sourceIdxs, corpusIds, sourceUrls),
    notes: opts?.notes,
    createdAt: Date.now(),
  }
  const rows = loadEvidence(workspace, opts?.outputDir)
  const corpus = loadCorpus(workspace, opts?.outputDir)
  const key = normalizeClaimKey(row.claim)
  const existingIdx = opts?.claimId ? rows.findIndex(prev => prev.id === opts.claimId) : rows.findIndex((prev) =>
    normalizeClaimKey(prev.claim) === key
    && (row.planItemId ? prev.planItemId === row.planItemId : true)
    && arraysOverlap(prev.corpusIds ?? [], row.corpusIds ?? [])
  )
  if (opts?.claimId && existingIdx < 0) return `Error: evidence claim ${opts.claimId} does not exist in this run. No row was created. For a NEW claim omit claim_id and supply corpus_ids, plan_item_id and an exact quote. For an update use an existing C-... ID from list_evidence.`
  if (typeof opts?.passageId === 'string' && opts.passageId.startsWith('excerpt-')) {
    const choice = opts.claimId && quoteRepairChoices(workspace, rows[existingIdx], corpus)
    if (!choice || choice.passage_id !== opts.passageId || corpusIds.length !== 1 || corpusIds[0] !== choice.corpus_ids ||
        (row.planItemId && row.planItemId !== choice.plan_item_id) || (row.quote && row.quote !== choice.passage)) {
      return 'Error: invalid or stale passage_id, mismatched source, section or quote. No changes saved. Use the current excerpt ID without quote, or supply only a verbatim quote.'
    }
    if (opts.deferReason !== undefined) {
      const current = rows[existingIdx]
      if (!opts.deferReason.trim() || current.deferredReason || (current.support !== 'supports' && current.status !== 'contested') || opts.quote ||
          current.claim !== trimmed || current.planItemId !== choice.plan_item_id) {
        return 'Error: only the unchanged rejected finding may be deferred with a reason.'
      }
      current.deferredReason = opts.deferReason.trim().slice(0,500)
      saveEvidence(workspace, rows, opts.outputDir)
      onSaved?.({id:current.id,previous:current.status,status:current.status,deferred:true})
      return 'Deferred '+current.id+' from synthesis. The original remains in the ledger. Check coverage and obtain replacement evidence if needed.'
    }
    if (!choice.passage) return 'Error: no matching passage. Supply a verbatim quote without passage_id, or defer the disputed row after inspection.'
    row.quote = choice.passage
  } else if (opts?.deferReason !== undefined) return 'Error: deferral requires a current excerpt ID.'
  annotateAbstractEvidence(row, corpus)
  const original = rows[existingIdx]
  const previous = original?.status
  if (existingIdx >= 0) {
    const prev = rows[existingIdx]
    const replace = Boolean(opts?.claimId)
    const mergedSources = replace && sourceRefs !== undefined ? row.sourceIdxs : [...new Set([...(prev.sourceIdxs ?? []), ...row.sourceIdxs])]
    const mergedCorpus = replace && (opts as any)?.corpusIds !== undefined ? row.corpusIds : [...new Set([...(prev.corpusIds ?? []), ...(row.corpusIds ?? [])])]
    const mergedUrls = replace && (opts as any)?.sourceUrls !== undefined ? row.sourceUrls : [...new Set([...(prev.sourceUrls ?? []), ...(row.sourceUrls ?? [])])]
    const mergedSupport = replace && opts?.support === undefined ? prev.support : row.support
    rows[existingIdx] = {
      ...prev,
      ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)),
      id: prev.id,
      sourceIdxs: mergedSources,
      corpusIds: mergedCorpus,
      sourceUrls: mergedUrls,
      support: mergedSupport,
      confidence: replace && opts?.confidence === undefined ? prev.confidence : row.confidence,
      quote: replace && opts?.quote !== undefined ? row.quote : row.quote || prev.quote,
      notes: replace && opts?.notes !== undefined ? row.notes : row.notes && !prev.notes?.includes(row.notes) ? [prev.notes, row.notes].filter(Boolean).join(' ') : prev.notes,
      createdAt: prev.createdAt,
      status: supportedStatus(mergedSupport,mergedSources,mergedCorpus ?? [],mergedUrls ?? []),
    }
  } else {
    rows.push(row)
  }
  const saved = existingIdx >= 0 ? rows[existingIdx] : row
  // Give immediate repair feedback; accepting a fabricated/stitched quotation as
  // "supported" deferred the same error to gates and sent the model into repair loops.
  // Managed corpus claims need provenance even when the model omitted the
  // quote entirely. A documented abstract remains subject to the same rules as at gates.
  if (saved.quote && saved.corpusIds?.length === 1 && !opts?.passageId) {
    const linked = corpus.find(c => c.id === saved.corpusIds![0])
    if (linked && isFullTextRead(linked)) {
      saved.quote = restoreBibliographySpan(readLocalText(workspace, linked.localPath), saved.quote) ?? saved.quote
    }
  }
  const quoteIssues = saved.quote || (opts?.outputDir && saved.corpusIds?.length)
    ? evidenceProvenanceIssues(workspace, saved, corpus) : []
  if (quoteIssues.length && saved.status === 'supported') saved.status = 'needs_review'
  if (saved.review) {
    const unchanged = original && original.claim===saved.claim && original.quote===saved.quote &&
      original.support===saved.support && original.evidenceType===saved.evidenceType &&
      (original.planItemId || original.topic)===(saved.planItemId || saved.topic) &&
      JSON.stringify(original.corpusIds)===JSON.stringify(saved.corpusIds)
    if (unchanged && saved.review.verdict!=='direct' && !quoteIssues.length)
      return 'No-op: passage review excluded '+saved.id+' ('+saved.review.verdict+'). Use another passage or narrow the claim to the observation. Changing confidence alone cannot establish support.'
    if (!unchanged || quoteIssues.length) {
      if (saved.review.verdict !== 'direct') delete saved.deferredReason
      delete saved.review
    }
  }
  if (saved.status === 'supported' && opts?.claimId && saved.quote && !quoteIssues.length) delete saved.deferredReason
  saveEvidence(workspace, rows, opts?.outputDir)
  onSaved?.({ id: saved.id, previous, status: saved.status })
  if (opts?.sessionId && sourceIdxs.length > 0) {
    const tracker = getSourceTracker(opts.sessionId)
    for (const idx of sourceIdxs) tracker.find(idx)
  }
  const savedId = existingIdx >= 0 ? rows[existingIdx].id : row.id
  return `${existingIdx >= 0 ? 'Updated' : 'Recorded'} evidence ${savedId}: ${saved.status}, confidence=${saved.confidence}, sources=[${saved.sourceIdxs.join(', ')}], corpus=[${saved.corpusIds?.join(', ')}].`
    + (saved.status==='supported' && !saved.review && opts?.outputDir ? ' Source linkage recorded. Passage meaning and question coverage still require review.' : '')
    + (quoteIssues.length ? `\n${quoteIssues.join('\n')} Update this SAME row with claim_id: ${savedId}, a claim the source actually supports and ONE contiguous verbatim quote. Do not concatenate passages with ellipses.` : '')
}

function parseStringList(value: unknown): string[] {
  // Compact model schemas expose lists as strings. Some servers serialize
  // the array into that string instead of returning CSV. Never guess an ID.
  if (typeof value === 'string' && value.trimStart().startsWith('[')) {
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) value = parsed
    } catch { /* malformed IDs must still fail provenance checks */ }
  }
  if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean)
  return String(value ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
}

function arraysOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return a.length === b.length
  const set = new Set(a)
  return b.some((x) => set.has(x))
}

function normalizeEvidenceType(value: string | undefined): EvidenceClaim['evidenceType'] {
  return ['primary_result', 'survey_statement', 'benchmark', 'safety_claim', 'background'].includes(String(value))
    ? value as EvidenceClaim['evidenceType']
    : undefined
}

export function listEvidence(workspace: string, status?: string, max = 30, outputDir?: string): string {
  let rows = loadEvidence(workspace, outputDir)
  const active = new Set(loadActiveEvidence(workspace,outputDir).map(row => row.id))
  if (status) rows = rows.filter((row) => row.status === status)
  rows = rows.slice(0, Math.max(1, Math.min(100, max)))
  if (rows.length === 0) return 'No evidence claims recorded yet.'
  return rows.map((row, i) => [
    `${i + 1}. ${row.id}: ${row.claim}`,
    `   Status: ${row.status} | support=${row.support} | confidence=${row.confidence}`,
    active.has(row.id) ? null : row.deferredReason ? '   Deferred: '+row.deferredReason : '   Excluded from active evidence/report: linked source was rejected.',
    row.sourceIdxs.length ? `   Sources: [${row.sourceIdxs.join('], [')}]` : '   Sources: none',
    row.corpusIds?.length ? `   Corpus: ${row.corpusIds.join(', ')}` : null,
    row.planItemId ? `   Plan item: ${row.planItemId}` : null,
    row.localPath ? `   Local: ${row.localPath}` : null,
    row.quote ? `   Quote: "${row.quote.slice(0, 300)}${row.quote.length > 300 ? '…' : ''}"` : null,
    row.notes ? `   Notes: ${row.notes}` : null,
  ].filter(Boolean).join('\n')).join('\n\n')
}

export function evidenceMatrix(workspace: string, outputDir?: string): string {
  const rows = loadEvidence(workspace, outputDir)
  const active = new Set(loadActiveEvidence(workspace,outputDir).map(row => row.id))
  if (rows.length === 0) return 'No evidence matrix yet. Use record_evidence first.'
  const lines = [
    '| Claim ID | Plan | Claim | Sources | Corpus | Confidence | Status |',
    '|---|---|---|---:|---|---|---|',
  ]
  for (const row of rows) {
    lines.push(`| ${row.id} | ${row.planItemId ?? '-'} | ${row.claim.replace(/\|/g, '\\|')} | ${row.sourceIdxs.map((idx) => `[${idx}]`).join(', ') || '-'} | ${row.corpusIds?.join(', ') || '-'} | ${row.review && row.review.verdict!=='direct' ? '—' : row.confidence} | ${row.review?.verdict ?? row.status}${active.has(row.id) ? '' : row.deferredReason ? ' (deferred)' : ' (excluded source)'} |`)
  }
  return lines.join('\n')
}

export function evidenceStats(workspace: string, outputDir?: string) {
  const rows = loadActiveEvidence(workspace, outputDir)
  return {
    total: rows.length,
    supported: rows.filter((r) => r.status === 'supported').length,
    contested: rows.filter((r) => r.status === 'contested').length,
    unsupported: rows.filter((r) => r.status === 'unsupported').length,
    needsReview: rows.filter((r) => r.status === 'needs_review').length,
    withCorpus: rows.filter((r) => r.corpusIds && r.corpusIds.length > 0).length,
    withQuotes: rows.filter((r) => !!r.quote).length,
  }
}

function tokenizeForQuoteMatch(text: string): string[] {
  return [...new Set(String(text || '')
    .toLowerCase()
    .replace(/[^a-zа-яё0-9]+/gi, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 5)
    .slice(0, 40))]
}

function candidatePassages(text: string): string[] {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+|\n{2,}/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 80 && s.length <= 900 && !/[\u0000\ufffd]/.test(s))
    .slice(0, 2000)
}

function bestQuoteForClaim(text: string, claim: string): string | null {
  const terms = tokenizeForQuoteMatch(claim)
  if (terms.length === 0) return null
  let best = ''
  let bestScore = 0
  for (const passage of candidatePassages(text)) {
    const lower = passage.toLowerCase()
    const hits = terms.filter((t) => lower.includes(t)).length
    const score = hits / Math.sqrt(Math.max(1, passage.length / 160))
    if (score > bestScore) {
      bestScore = score
      best = passage
    }
  }
  if (bestScore <= 0) return null
  return best.length > 500 ? best.slice(0, 497) + '...' : best
}

function readLocalText(workspace: string, localPath?: string): string {
  if (!localPath) return ''
  const root = path.resolve(workspace)
  const resolved = path.resolve(workspace, localPath)
  if (!resolved.startsWith(root + path.sep) && resolved !== root) return ''
  try {
    const realRoot = fs.realpathSync(root), real = fs.realpathSync(resolved)
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return ''
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return ''
    return fs.readFileSync(resolved, 'utf-8').slice(0, 500_000)
  } catch {
    return ''
  }
}

// Only unwrap line-end word breaks in our extracted PDF body. Keep the
// original available for matching real hyphenated compounds and literal text.
function unwrapPdfWords(text: string, compounds?: Set<string>): string {
  const header = text.match(/^# [^\n]+\n\nSource: [^\n]+\nOpen-access PDF: [^\n]+\nPages: (?:\d+|unknown)\n\n---\n\n/)
  if (!header) return text
  return header[0] + text.slice(header[0].length)
    // One passage can mix "com-\nplete" with "fine-\ntuning". Allow
    // retaining a printed hyphen only at an actual PDF line break.
    .replace(/(?<!\p{L})(\p{L}+)([-\u00ad])\r?\n[ \t]*(?=(\p{Ll}\p{L}*))/gu,
      (_, left, mark, right) => mark === '-' && compounds?.has(left+'-'+right) ? left+'-' : left)
    // Keep the hyphen in split numeric compounds such as "2-\nbit".
    .replace(/(\d[-–])\r?\n[ \t]*(?=[\d\p{L}])/gu, '$1')
}

/** Checks provenance, not semantic entailment. A real quotation may still be misinterpreted. */
export function evidenceProvenanceIssues(workspace: string, row: EvidenceClaim, corpus: CorpusEntry[]): string[] {
  return evidenceProvenanceFindings(workspace, row, corpus).map(issue => issue.message)
}

export type ProvenanceCode = 'missing_link' | 'unknown_source' | 'title_only' | 'quote_not_found' | 'measurement_mismatch' | 'missing_quote'

export function evidenceProvenanceFindings(workspace: string, row: EvidenceClaim, corpus: CorpusEntry[]) {
  const issues: { code: ProvenanceCode, message: string }[] = []
  const byId = new Map(corpus.map(e => [e.id, e]))
  const ids = row.corpusIds ?? [], linked = ids.map(id => byId.get(id)).filter((e): e is CorpusEntry => Boolean(e))
  if (!ids.length) issues.push({ code: 'missing_link', message: 'Missing stable corpus id link.' })
  const missing = ids.filter(id => !byId.has(id))
  if (missing.length) issues.push({ code: 'unknown_source', message: `Unknown corpus IDs: ${missing.join(', ')}.` })
  // PDF/HTML extraction and model output routinely differ only in typographic
  // apostrophes/quotes. Treat those glyph variants as equivalent, preserving every
  // word, number and interior ellipsis so fabricated/stitched passages still fail.
  // arXiv HTML adds zero-width break opportunities around range dashes.
  // Keep the dash, endpoints and any ordinary whitespace unchanged here.
  const normalized = (s: string) => s.normalize('NFKC')
    .replace(/(\d)\u200b*([-–—])\u200b*(?=\d)/g, '$1$2')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim()
  const visible = (s:string, source=false) => {
    const code:string[]=[]
    // Protect literal code before stripping prose emphasis: __init__ and
    // wildcard operators inside code are contents, not Markdown formatting.
    const markdown = source && s.startsWith('Title: ') && /^Format: markdown\r?$/m.test(s.slice(0,1000))
    const text=s.replace(/(`+)([\s\S]*?)\1/g,(_match,_delimiter,body)=>`\u0000${code.push(body)-1}\u0000`)
      .replace(/\[([^\]\n]+)\]\([^\s)]+(?:\s+"[^"\n]*")?\)/g, '$1')
      .replace(/(^|[\s([{])([*_]{1,2})(?=\S)([^\n]*?\S)\2(?=$|[\s)\]},.;:!?])/g, '$1$3')
      // HTML-to-Markdown exporters escape identifiers (llama\_2) and notation (d\*).
      // Never rewrite literal code, PDFs, or an arbitrary quote from the model.
      .replace(/([\p{L}\p{N}])\\_(?=[\p{L}\p{N}])/gu,(match,left)=>markdown ? left+'_' : match)
      .replace(/([\p{L}\p{N}])\\\*/gu,(match,left)=>markdown ? left+'*' : match)
      .replace(/\u0000(\d+)\u0000/g,(_match,index)=>code[Number(index)])
    return normalized(text)
  }
  if (row.quote?.trim()) {
    const quotes=[normalized(row.quote),visible(row.quote)].map(q=>q.replace(/(?:\.\.\.|…)$/, '').trim()).filter(Boolean)
    if (linked.some(e=>e.title && visible(e.title).toLowerCase()===visible(row.quote!).toLowerCase())) {
      issues.push({ code: 'title_only', message: 'The quotation is only the source title. Cite a passage from the body that supports this finding.' })
    }
    const compounds = new Set(row.quote.match(/(?<!\p{L})\p{L}+-\p{Ll}\p{L}*/gu) ?? [])
    // A search index can describe another revision, or supply words
    // missing from a damaged PDF. Never silently substitute its abstract
    // for a passage attributed to the downloaded article.
    const full = linked.filter(isFullTextRead)
    const texts = (full.length ? full : linked).flatMap(e => {
      const raw = readLocalText(workspace, e.localPath)
      const unwrapped = unwrapPdfWords(raw)
      const mixed = compounds.size && unwrapped !== raw ? unwrapPdfWords(raw, compounds) : ''
      return [raw, unwrapped === raw ? '' : unwrapped, mixed === unwrapped ? '' : mixed, full.length ? '' : e.snippet ?? '']
    }).filter(Boolean)
    if (!quotes.length || /[\u0000\ufffd]/.test(row.quote) || !texts.some(text => quotes.some(quote=>normalized(text).includes(quote)||visible(text,true).includes(quote)))) issues.push({ code: 'quote_not_found', message: full.length
      ? 'Quotation not found intact in the local full text. Copy a different complete passage from the file, not the search snippet. Avoid damaged PDF characters.'
      : 'Quotation not found in the linked local source text or abstract; re-read and copy a real passage.' })
    else {
      const mismatch = tableMeasurementIssue(row.claim, row.quote, texts)
      if (mismatch) issues.push({ code: 'measurement_mismatch', message: mismatch })
    }
  } else if (linked.some(isFullTextRead) || !(row.notes?.toLowerCase().includes('abstract') && linked.some(e => (e.snippet?.trim().length ?? 0) > 20))) {
    issues.push({ code: 'missing_quote', message: 'No verifiable quotation or accessible abstract with an explicit abstract-only caveat.' })
  }
  return issues
}

// Restore the actual Markdown span, never accept a shortened quotation as
// verbatim. Only numbered arXiv bibliography anchors with citation labels
// can be absent. Preserve prose links, math, qualifications and punctuation.
export function restoreBibliographySpan(source: string, quote: string): string | undefined {
  if (!source.startsWith('Title: ') || !/^Format: markdown\r?$/m.test(source.slice(0,1000)) ||
      !source.includes('](#bib.') || !quote.trim() || source.includes(quote)) return
  const label = String.raw`(?:\d{1,4}|[\p{L}.'’ -]{1,90}\s\((?:19|20)\d{2}[a-z]?\))`
  const link = String.raw`\[${label}\]\(#bib\.bib\d+\)`
  const group = new RegExp(String.raw` ${link}(?:[;,] ${link})*(?=[.,;:!? ]|$)`, 'gu')
  for (const line of source.split(/\r?\n/)) {
    if (!line.includes('](#bib.') || line.includes('`')) continue
    let visible = '', cursor = 0
    const offsets: { at: number; length: number }[] = []
    for (const match of line.matchAll(group)) {
      visible += line.slice(cursor, match.index)
      offsets.push({at:visible.length,length:match[0].length})
      cursor = match.index + match[0].length
    }
    visible += line.slice(cursor)
    const start = visible.indexOf(quote)
    if (start < 0) continue
    const end = start + quote.length
    const shift = (pos:number) => offsets.reduce((sum,o)=>sum+(o.at < pos ? o.length : 0),0)
    const span = line.slice(start + shift(start+1), end + shift(end))
    if (span.length > quote.length && span.replace(group,'') === quote) return span
  }
}

/** Replay only a previously rejected verbatim Markdown passage. Never infer
 * support from similarity, or turn a manual review into an automatic approval. */
export function markdownQuoteRetry(workspace: string, outputDir: string, ids: ReadonlySet<string>) {
  if (!ids.size) return
  const corpus = loadCorpus(workspace,outputDir)
  for (const row of loadActiveEvidence(workspace,outputDir)) {
    if (!ids.has(row.id) || row.status!=='needs_review' || row.support!=='supports' ||
        !['high','medium'].includes(row.confidence) || !row.quote || row.corpusIds?.length !== 1) continue
    const quote = row.quote
    const raw = quote.replace(/([\p{L}\p{N}])\*/gu, '$1\\*')
    const entry = corpus.find(e => e.id === row.corpusIds![0])
    if (!entry || !isFullTextRead(entry) || entry.screeningStatus !== 'selected') continue
    const source = readLocalText(workspace, entry.localPath)
    const restored = restoreBibliographySpan(source,quote)
    if (!restored && (raw === quote || !source.startsWith('Title: ') || !/^Format: markdown\r?$/m.test(source.slice(0,1000)) || !source.includes(raw))) continue
    if (evidenceProvenanceIssues(workspace, {...row,quote:restored ?? quote}, [{ ...entry, snippet: '' }]).length) continue
    return {output_dir:outputDir,claim_id:row.id,claim:row.claim,quote:restored ?? quote,corpus_ids:row.corpusIds[0],
      evidence_type:row.evidenceType,plan_item_id:row.planItemId,confidence:row.confidence,support:row.support}
  }
}

/** Bounded, workspace-validated context for revisiting a borderline metadata score. */
export function corpusReviewExcerpt(workspace: string, entry: CorpusEntry, maxChars = 6000): string {
  if (entry.readStatus !== 'read' && entry.status !== 'read') return ''
  return unwrapPdfWords(readLocalText(workspace, entry.localPath).slice(0, maxChars))
}

/** A second screening of identical text cannot change the cached relevance score. */
export function pendingReviewCandidate(workspace: string, entry: CorpusEntry, params: Partial<CorpusScreenOptions>): boolean {
  return isReviewLike(entry) && pendingSelectionCandidate(workspace,entry,params)
}

export function pendingSelectionCandidate(workspace:string, entry:CorpusEntry, params:Partial<CorpusScreenOptions>):boolean {
  if (entry.screeningStatus !== 'needs_review' || entry.pinnedStatus === 'rejected' ||
      entry.readStatus === 'failed' || violatesStrictCorpusDateWindow(entry, params)) return false
  if (entry.semanticOnTopic === false || (entry.semanticRelevanceScore ?? 30) < 30) return false
  if (entry.readStatus !== 'read' && entry.status !== 'read') return true
  const excerpt = corpusReviewExcerpt(workspace, entry)
  return isFullTextRead(entry) && !!excerpt && entry.semanticFullTextHash !== crypto.createHash('sha256').update(excerpt).digest('hex')
}

export function hasReadableCorpusArtifact(workspace: string, entry: CorpusEntry): boolean {
  return readLocalText(workspace, entry.localPath).trim().length > 0
}

export function hasTruncatedCorpusArtifact(workspace: string, entry: CorpusEntry): boolean {
  const text = readLocalText(workspace,entry.localPath)
  const declared = Number(text.match(/^Length: (\d+) chars\s*$/m)?.[1])
  const divider = text.indexOf('\n\n---\n\n')
  return divider >= 0 && declared > text.length-divider-'\n\n---\n\n'.length && /\n… \[truncated\]\s*$/.test(text)
}

export function repairEvidenceQuotes(workspace: string, outputDir?: string, maxItems = 40): string {
  const rows = loadEvidence(workspace, outputDir)
  const active = new Set(loadActiveEvidence(workspace,outputDir).map(row => row.id))
  if (rows.length === 0) return 'No evidence claims recorded yet.'

  const corpus = loadCorpus(workspace, outputDir)
  const corpusById = new Map(corpus.map((item) => [item.id, item]))
  const limit = Math.max(1, Math.min(100, Number(maxItems) || 40))
  let repaired = 0
  let caveated = 0
  let alreadyQuoted = 0
  const unresolved: string[] = []
  const changedIds: string[] = []
  const needsManualReview: string[] = []

  for (const row of rows) {
    if (!active.has(row.id)) continue
    const issues = evidenceProvenanceIssues(workspace, row, corpus)
    // An accurate quotation with a mistaken interpretation needs a new claim.
    // Replacing it by textual similarity would erase the conflicting measurement.
    if (issues.some(issue => issue.startsWith('Quoted table reports '))) {
      needsManualReview.push(row.id)
      continue
    }
    if (!issues.length) {
      alreadyQuoted++
      continue
    }
    if (repaired >= limit) break
    const beforeRepair = JSON.stringify(row)
    if (row.quote) { row.quote = undefined; row.status = 'needs_review' }

    const linked = (row.corpusIds || []).map((id) => corpusById.get(id)).filter(Boolean)
    let quote: string | null = null
    let quoteSource = ''

    const hasFull = linked.some(item => item && isFullTextRead(item))
    for (const item of linked) {
      if (!item) continue
      if (hasFull && !isFullTextRead(item)) continue
      const fullText = readLocalText(workspace, item.localPath)
      quote = fullText ? bestQuoteForClaim(fullText, row.claim) : null
      if (quote) {
        quoteSource = item.localPath || item.id
        break
      }
      if (hasFull) continue
      quote = bestQuoteForClaim(item.snippet ?? '', row.claim)
      if (quote) {
        quoteSource = `${item.id} metadata/abstract`
        row.notes = [row.notes, 'abstract-only caveat: quote repaired from metadata/snippet because full text passage was unavailable.'].filter(Boolean).join(' ')
        break
      }
    }

    if (quote) {
      row.quote = quote
      row.localPath = row.localPath || quoteSource
      changedIds.push(row.id)
      repaired++
      continue
    }

    // No verbatim passage could be extracted. This is common and legitimate: the
    // full text may be empty/paywalled/non-machine-readable, or the claim is a
    // cross-language paraphrase/synthesis of the source (e.g. a Russian claim over
    // an English paper) so lexical overlap finds nothing. We must NOT fabricate a
    // quote, and we must NOT leave the run stuck forever on report_citation_coverage.
    // If the claim is genuinely grounded in a linked source, attach an HONEST
    // provenance caveat: it tells the reader this is a paraphrase of the cited
    // source (not a verbatim quote) while keeping the corpus link intact. This
    // guarantees forward progress toward an honest report. Claims with no source
    // link at all stay unresolved — those are a linkage problem for other gates.
    const hasSourceLink = linked.length > 0
    if (hasSourceLink) {
      const caveat = 'Unverified paraphrase: no supporting passage could be recovered. Re-read the linked source and provide a genuine quote or revise/remove this claim; source linkage alone does not verify it.'
      if (!row.notes?.includes(caveat)) row.notes = [row.notes, caveat].filter(Boolean).join(' ').trim()
      row.status = 'needs_review'
      needsManualReview.push(row.id)
      // A repeated failure is a no-op, not new evidence or a reason to reset
      // the supervisor's stagnation counter.
      if (JSON.stringify(row) !== beforeRepair) {
        changedIds.push(row.id)
        caveated++
        repaired++
      }
      continue
    }

    unresolved.push(`${row.id}: ${row.claim.slice(0, 90)}`)
  }

  if (repaired > 0) saveEvidence(workspace, rows, outputDir)

  const quotedCount = repaired - caveated
  return [
    `Repaired evidence quotes: ${repaired} (verbatim quotes: ${quotedCount}, honest paraphrase/abstract caveats: ${caveated}).`,
    `Already had quotes/abstract caveats: ${alreadyQuoted}.`,
    unresolved.length
      ? `Still missing quote/caveat (${unresolved.length}) — these have NO corpus/source link, so fix their linkage (assign_corpus_to_plan / re-extract with a corpus_id) rather than re-running this tool:\n${unresolved.slice(0, 20).map((s) => `- ${s}`).join('\n')}`
      : 'Inspect the updated rows: missing passages remain needs_review; a provenance note does not verify a claim.',
    needsManualReview.length ? `Claims requiring source-backed manual repair (automatic repair cannot resolve them): ${needsManualReview.join(', ')}` : null,
    changedIds.length ? `Updated claim ids: ${changedIds.join(', ')}` : null,
    'Next: run verify_claims once, then run_quality_gates with the same output_dir — do not call repair_evidence_quotes again for the same claims.',
  ].filter(Boolean).join('\n')
}

export function verifyClaims(workspace: string, sessionId?: string, outputDir?: string): string {
  const rows = loadActiveEvidence(workspace, outputDir)
  if (rows.length === 0) return 'No claims to verify.'
  const tracker = sessionId ? getSourceTracker(sessionId) : null
  const corpus = loadCorpus(workspace, outputDir)
  const lines = ['# Claim verification\n']
  let blockers = 0
  for (const row of rows) {
    const hasCorpusLink = Boolean(row.corpusIds?.length || row.sourceUrls?.length)
    const missingSources = !hasCorpusLink && (row.sourceIdxs.length === 0 || (tracker && row.sourceIdxs.some((idx) => !tracker.find(idx))))
    const missingCorpus = !row.corpusIds || row.corpusIds.length === 0
    const weak = row.confidence === 'low' || row.confidence === 'speculative' || row.support === 'weak'
    const provenance = evidenceProvenanceIssues(workspace, row, corpus)
    const ok = !missingSources && !missingCorpus && !weak && !provenance.length && row.status === 'supported'
    if (!ok) blockers++
    lines.push([
      `- ${ok ? 'PASS' : 'REVIEW'} ${row.id}: ${row.claim}`,
      missingSources ? '  - Missing or unresolved source reference.' : null,
      missingCorpus ? '  - Missing stable corpus id link.' : null,
      weak ? `  - Weak confidence/support (${row.confidence}/${row.support}).` : null,
      row.status !== 'supported' ? `  - Status is ${row.status}.` : null,
      ...provenance.map(issue => `  - ${issue}`),
    ].filter(Boolean).join('\n'))
  }
  lines.unshift(`Result: ${rows.length - blockers}/${rows.length} claims pass basic provenance checks (not semantic entailment).\n`)
  return lines.join('\n')
}

export function evidenceCoverageByPlan(workspace: string, outputDir?: string): string {
  const rows = loadActiveEvidence(workspace, outputDir)
  if (rows.length === 0) return 'No evidence claims recorded yet.'
  const byPlan = new Map<string, EvidenceClaim[]>()
  for (const row of rows) {
    const key = row.planItemId || row.topic || 'unassigned'
    byPlan.set(key, [...(byPlan.get(key) || []), row])
  }
  const lines = ['# Evidence coverage by plan item', '']
  for (const [plan, items] of [...byPlan.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const corpusLinked = items.filter((i) => i.corpusIds?.length).length
    const quoted = items.filter((i) => i.quote).length
    lines.push(`- ${plan}: ${items.length} claim(s), ${corpusLinked} corpus-linked, ${quoted} with quote`)
  }
  return lines.join('\n')
}
