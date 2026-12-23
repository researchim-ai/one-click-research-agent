import * as fs from 'fs'
import * as path from 'path'
import { corpusStats, uniqueCorpusWorks, type CorpusEntry } from './corpus'
import { evidenceStats } from './evidence'
import { parsePlan, planProgress } from './planner'
import { latestQualityGateFailure, isQualityGateSnapshotFresh } from './quality-gates'
import { resolveResearchDir } from '../research-paths'
import { OBSERVATION_MARKER } from './request-observations'
import { ensureResearchRunSpec } from './research-workflow'

// JS \b is ASCII-oriented: it never ends a Cyrillic word before whitespace.
const RESUME_RE = /^(?:продолжай|продолжи|продолжайте|continue|resume|go on|дальше|продолжить|продолжение)(?=$|[^\p{L}\p{N}_])/iu
// A path copied from a report or fulltext artifact still identifies its containing
// run, never an independent nested workflow. Do not accept traversal components.
function normalizeExtractedOutputDir(value: string): string | null {
  const normalized = value.replace(/\\/g, '/')
  if (normalized.split('/').some(part => part === '..')) return null
  const run = normalized.match(/^\.research\/([\p{L}\p{N}_][\p{L}\p{N}_.-]*)/u)?.[1]
  return run && !run.endsWith('.json') && !run.endsWith('.jsonl') && !run.endsWith('.md')
    ? `.research/${run}` : null
}

export function isResearchResumeMessage(text: string): boolean {
  return researchResumeIntent(text) !== 'none'
}

/** A qualified continuation must reach the model before any automatic repair. */
export function researchResumeIntent(text: string): 'none' | 'plain' | 'qualified' {
  const input = String(text || '').trim()
  const command = RESUME_RE.exec(input)
  if (!command) return 'none'
  return /^[.!…]*$/.test(input.slice(command[0].length)) ? 'plain' : 'qualified'
}

// After switching to chat, "continue" belongs to the conversation. Only a
// command naming the investigation (or its explicit budget) reopens it.
export function resumesArchivedResearch(text:string, inDiscussion:boolean):boolean {
  const intent=researchResumeIntent(text)
  if (intent==='plain') return !inDiscussion
  if (intent!=='qualified') return false
  const rest=text.trim().replace(RESUME_RE,'').trim()
  return /^(?:\/sources\s+\d+|(?:the\s+)?(?:deep\s+)?(?:research|investigation|report)|исследование|рес[её]рч|отч[её]т)(?=$|[^\p{L}\p{N}_])/iu.test(rest)
}

/** User asks to continue with minimal GPU context (e.g. «продолжай меленький»). */
export function isCompactResumeMessage(text: string): boolean {
  const t = String(text || '').trim()
  if (!isResearchResumeMessage(t)) return false
  return /(?:^|[^\p{L}\p{N}_])(?:меленьк\p{L}*|компакт\p{L}*|compact|small|minimal|лёгк\p{L}*|легк\p{L}*)(?=$|[^\p{L}\p{N}_])/iu.test(t)
}

export function decideResearchCommandIntent(opts: {
  resumeLike: boolean
  approvalLike: boolean
  approvalPromptPending: boolean
  hasOutputDir: boolean
  hasSavedPlan: boolean
  contextModeOff: boolean
}): { planApproved: boolean; planBootstrapApproved: boolean; researchResume: boolean } {
  const approvalForKnownRun = !opts.contextModeOff && opts.hasOutputDir && opts.approvalLike
  const planApproved = !opts.contextModeOff
    && opts.hasOutputDir
    && opts.approvalLike
    && opts.hasSavedPlan
  const planBootstrapApproved = !opts.contextModeOff
    && opts.hasOutputDir
    && opts.approvalLike
    && !opts.hasSavedPlan
  const researchResume = !planApproved
    && !planBootstrapApproved
    && opts.hasOutputDir
    && (opts.resumeLike || (approvalForKnownRun && !opts.approvalPromptPending))
  return { planApproved, planBootstrapApproved, researchResume }
}

export function findLatestResearchRunDir(workspace: string): string | null {
  const root = path.join(workspace, '.research')
  if (!fs.existsSync(root)) return null
  const runs = fs.readdirSync(root)
    .filter((name) => /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_/.test(name))
    .map((name) => {
      const full = path.join(root, name)
      let mtime = 0
      try { mtime = fs.statSync(full).mtimeMs } catch {}
      return { name, mtime }
    })
    .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name))
  return runs.length ? `.research/${runs[runs.length - 1].name}` : null
}

export function extractResearchOutputDirFromText(text: string): string | null {
  const raw = String(text ?? '').replace(/\\/g, '/')
  const explicit = raw.match(/output_dir:\s*["'`]?(\.research\/[^\s"'`]+)["'`]?/i)?.[1]
  if (explicit) return normalizeExtractedOutputDir(explicit)
  const labeled = raw.match(/Research artifact directory:\s*["'`]?(\.research\/[^\s"'`]+)["'`]?/i)?.[1]
  if (labeled) return normalizeExtractedOutputDir(labeled)
  const artifact = raw.match(/(\.research\/\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_[^\s"'`]+)/)?.[1]
  if (artifact) return normalizeExtractedOutputDir(artifact)
  return null
}

export function extractResearchOutputDirFromMessages(messages: Array<{ role?: string; content?: string }>): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'user' || message.content?.startsWith(OBSERVATION_MARKER)) continue
    const dir = extractResearchOutputDirFromText(String(message.content ?? ''))
    if (dir) return dir
  }
  return null
}

export function trimResumeSystemPrompt(content: string): string {
  let s = content
  for (const marker of ['\n\n## Summary of earlier', '\n\n## Working memory']) {
    const idx = s.indexOf(marker)
    if (idx >= 0) s = s.slice(0, idx)
  }
  return s
}

/** Strip chat history before worker load — resume rebuilds state from .research/ on disk. */
export function compactSessionForWorkerResume<T extends { messages: Array<{ role?: string; content?: string }>; researchOutputDir?: string | null; task?: { protocol?: string } }>(session: T): T {
  if (session.task?.protocol === 'general') return session
  const outputDir = session.researchOutputDir || extractResearchOutputDirFromMessages(session.messages)
  if (!outputDir) return session
  const system = session.messages.find((m) => m.role === 'system')
  if (!system) {
    return {
      ...session,
      messages: outputDir ? [{ role: 'user', content: `[Resume checkpoint]\noutput_dir: "${outputDir}"` }] : [],
    }
  }
  const messages: Array<{ role?: string; content?: string }> = [
    { ...system, content: trimResumeSystemPrompt(String(system.content ?? '')) },
  ]
  if (outputDir) messages.push({ role: 'user', content: `[Resume checkpoint]\noutput_dir: "${outputDir}"` })
  return {
    ...session,
    messages,
  }
}

export function buildResearchResumeBrief(workspace: string, outputDir?: string): string {
  const summary = researchRunProgressSummary(workspace, outputDir)
  return summary?.brief ?? ''
}

export function researchRunProgressSummary(workspace: string, outputDir?: string): {
  dir: string
  brief: string
  detail: string
  statusLine: string
} | null {
  const dir = outputDir || findLatestResearchRunDir(workspace)
  if (!dir) return null

  const abs = resolveResearchDir(workspace, dir)
  const spec = ensureResearchRunSpec(workspace, dir)
  const stats = corpusStats(workspace, dir)
  const evidence = evidenceStats(workspace, dir)
  const plan = parsePlan(workspace, dir)
  const progress = planProgress(plan)
  const blockers = latestQualityGateFailure(workspace, dir)
  const reportExists = fs.existsSync(path.join(abs, 'report.md'))
  const evidenceReportExists = fs.existsSync(path.join(abs, 'evidence-report.md'))

  const lines = [
    '[Research resume checkpoint — continue this run, do NOT restart from scratch]',
    '',
    `Artifact directory: \`${dir}\``,
    `Saved phase: ${spec.state}. Follow the latest research state for the next action.`,
    `Requested thresholds: ${JSON.stringify(spec.requestedThresholds ?? spec.thresholds ?? {})}`,
    `Screening constraints: ${JSON.stringify(spec.requestedScreenParams ?? {})}`,
    `Plan progress: ${progress.done}/${progress.total} (${progress.pct}%)`,
    `Corpus: ${stats.selected} selected, ${stats.selectedRead} selected read, ${stats.failed} failed reads, ${stats.selectedReviewLike} review/survey in selected.`,
    `Evidence: ${evidence.total} claims (${evidence.supported} supported, ${evidence.needsReview} needs review).`,
    reportExists ? 'Final report.md: exists (verify quality gates before overwriting).' : 'Final report.md: not created yet.',
    evidenceReportExists ? 'Technical evidence-report.md: exists.' : 'Technical evidence-report.md: not created yet.',
  ]

  if (blockers) {
    lines.push('', 'Quality gate blockers:', blockers.split('\n').map((b) => `- ${b}`).join('\n'))
  } else if (fs.existsSync(path.join(abs, 'quality-gates.json'))) {
    lines.push('', isQualityGateSnapshotFresh(workspace, dir) ? 'Quality gates: last run passed.' : 'Quality checks are stale. Verify the current artifacts.')
  }

  lines.push(`Continue in output_dir "${dir}". Reuse saved work. Update disputed findings by claim_id. Do not duplicate existing rows.`)

  return {
    dir,
    brief: lines.join('\n'),
    detail: `${dir} · plan ${progress.done}/${progress.total} · corpus ${stats.selected} · evidence ${evidence.total}`,
    statusLine: `📂 Продолжаю тот же research run: \`${dir}\`. На диске: corpus (${stats.selected} источников), evidence (${evidence.total} claims), plan (${progress.pct}%). Все артефакты в .research/ — качество сохранено.`,
  }
}

/** Parse only the app's explicit, user-authored kickoff, never an instrument observation. */
export function managedSourceLimit(text: string, outputDir: string): number | undefined {
  if (!managedKickoffThresholds(text, outputDir)) return
  const limit = Number(text.match(/^Max sources: (\d+)\s*$/m)?.[1])
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined
}

export function managedKickoffThresholds(text: string, outputDir: string): Record<string, number | boolean | string> | null {
  if (!/^# Start managed research run\s*$/m.test(text) || !text.trimStart().startsWith('# Start managed research run')
    || extractResearchOutputDirFromText(text) !== outputDir) return null
  const requested: Record<string, number | boolean | string> = {}
  for (const [label,key] of [['Minimum selected sources','minSelected'],['Minimum full-text reads','minFullTextReads'],['Evidence per plan section','evidencePerSection']]) {
    const raw = text.match(new RegExp('^'+label+': ([0-9]+)\\s*$','m'))?.[1]
    if (raw !== undefined && Number(raw) <= 10000) requested[key] = Number(raw)
  }
  const quality = text.match(/^Require quality pass before report: (yes|no)\s*$/m)?.[1]
  if (quality) requested.requireQualityPass = quality === 'yes'
  const kind = text.match(/^- run_quality_gates:[^\n]*research_kind: ['"](academic|general)['"]/m)?.[1]
  if (kind) requested.researchKind = kind
  const policy = text.match(/^Review policy: (required|supplementary)$/m)?.[1]
  if (kind === 'academic' && policy) requested.reviewPolicy = policy
  return requested
}

/** Recover the user's screening policy before the model's first screen call, also on resume. */
export function managedKickoffScreenParams(text: string, outputDir: string) {
  if (!managedKickoffThresholds(text, outputDir)) return null
  const dates = text.match(/^Date range: (\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/m)
  // Automatic screening has no model-provided dates. Persist year presets too.
  const years = text.match(/^Date range: [^\n]*\(years (\d{4})[–-](\d{4})\)\s*$/m)
  const strict = text.match(/^Strict date range: (yes|no)\s*$/m)?.[1]
  const max = text.match(/^(?:- )?screen_corpus:[^\n]*?\bmax_selected(?:[ \t]*:[ \t]*|[ \t]+)([1-9]\d*)\b/m)?.[1]
  return {
    ...(dates ? { fromDate: dates[1], toDate: dates[2] }
      : years ? { fromDate: years[1]+'-01-01', toDate: years[2]+'-12-31' } : {}),
    ...(strict ? { strictDateRange: strict === 'yes' } : {}),
    ...(max && Number(max) <= 10000 ? { maxSelected: Number(max) } : {}),
  }
}


// Only the new user turn may raise a pinned run's candidate budget. Absolute
// values make retries idempotent and avoid authorizing changes from tool text.
export function extendedSourceLimit(message: string, current: number): number {
  const match = /^(?:продолжай|continue) +\/sources +([1-9]\d{0,2})$/iu.exec(message.trim())
  const limit = Number(match?.[1])
  return limit > current && limit <= 200 ? limit : current
}

export function selectionBudgetGap(entries: CorpusEntry[], limit: number, minimum: number, canInspect:(entry:CorpusEntry)=>boolean = ()=>true) {
  if (entries.length < limit || entries.some(e => !e.screeningStatus || e.screeningStatus === 'raw')) return
  const accepted = entries.filter(e => e.screeningStatus === 'selected' && e.pinnedStatus!=='rejected')
  const selected = uniqueCorpusWorks(accepted).length
  // Leave room for inspection of borderline sources, but never count them
  // as accepted or undo a rejection to satisfy the quota.
  const candidates = entries.filter(e => e.screeningStatus==='needs_review' && e.pinnedStatus!=='rejected' &&
    e.readStatus!=='failed' && e.semanticOnTopic!==false && canInspect(e))
  const possible = uniqueCorpusWorks([...accepted,...candidates]).length
  if (possible < minimum) return { selected, minimum, limit }
}
