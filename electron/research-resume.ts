import * as fs from 'fs'
import * as path from 'path'
import { corpusStats } from './corpus'
import { evidenceStats } from './evidence'
import { parsePlan, planProgress } from './planner'
import { latestQualityGateFailure } from './quality-gates'
import { resolveResearchDir } from '../research-paths'
import { OBSERVATION_MARKER } from './request-observations'
import { ensureResearchRunSpec, formatWorkflowGuidance } from './research-workflow'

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
    formatWorkflowGuidance(spec),
    `Plan progress: ${progress.done}/${progress.total} (${progress.pct}%)`,
    `Corpus: ${stats.selected} selected, ${stats.selectedRead} selected read, ${stats.failed} failed reads, ${stats.selectedReviewLike} review/survey in selected.`,
    `Evidence: ${evidence.total} claims (${evidence.supported} supported, ${evidence.needsReview} needs review).`,
    reportExists ? 'Final report.md: exists (verify quality gates before overwriting).' : 'Final report.md: not created yet.',
    evidenceReportExists ? 'Technical evidence-report.md: exists.' : 'Technical evidence-report.md: not created yet.',
  ]

  if (blockers) {
    lines.push('', 'Quality gate blockers:', blockers.split('\n').map((b) => `- ${b}`).join('\n'))
  } else if (fs.existsSync(path.join(abs, 'quality-gates.json'))) {
    lines.push('', 'Quality gates: last run passed.')
  }

  lines.push(
    '',
    'Resume instructions:',
    `- Always pass \`output_dir: "${dir}"\` to research tools.`,
    '- The workflow state and Allowed next tools above are authoritative. Choose one allowed tool; ignore preset advice that suggests a disallowed tool.',
    '- Continue by taking the next valid pipeline action, not by brainstorming alternative report-writing strategies.',
    '- Do NOT repeat record_evidence for claims that already exist — use list_evidence / verify_claims first.',
    '- If many existing claims lack quotes, call repair_evidence_quotes once, then verify_claims and run_quality_gates.',
    '- The only valid final report action is generate_evidence_report. Never use write_file, edit_file, append_file, or generate_report for managed research report.md.',
    '- If data/evidence gates fail, fix the listed blockers with concrete tools and then rerun run_quality_gates once.',
    '- If quality gates pass, or only final_report_structure fails, call generate_evidence_report for report.md.',
    '- If context was compressed, rely on on-disk artifacts in this directory rather than chat history.',
  )

  return {
    dir,
    brief: lines.join('\n'),
    detail: `${dir} · plan ${progress.done}/${progress.total} · corpus ${stats.selected} · evidence ${evidence.total}`,
    statusLine: `📂 Продолжаю тот же research run: \`${dir}\`. На диске: corpus (${stats.selected} источников), evidence (${evidence.total} claims), plan (${progress.pct}%). Все артефакты в .research/ — качество сохранено.`,
  }
}

/** Parse only the app's explicit, user-authored kickoff, never an instrument observation. */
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
  return requested
}

/** Recover the user's screening policy before the model's first screen call, also on resume. */
export function managedKickoffScreenParams(text: string, outputDir: string) {
  if (!managedKickoffThresholds(text, outputDir)) return null
  const dates = text.match(/^Date range: (\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/m)
  const strict = text.match(/^Strict date range: (yes|no)\s*$/m)?.[1]
  const max = text.match(/^(?:- )?screen_corpus:[^\n]*?\bmax_selected(?:[ \t]*:[ \t]*|[ \t]+)([1-9]\d*)\b/m)?.[1]
  return {
    ...(dates ? { fromDate: dates[1], toDate: dates[2] } : {}),
    ...(strict ? { strictDateRange: strict === 'yes' } : {}),
    ...(max && Number(max) <= 10000 ? { maxSelected: Number(max) } : {}),
  }
}
