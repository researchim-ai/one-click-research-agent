import { TASK_STATE_HEADER } from './task-echo'
import { trialInstruction, trialVerificationInstruction, trialPhase, type TrialBudget } from './trial-cycle'
import { experimentSource, trialLimits } from '../report-experiment'
import type { CommandReceipt } from './project-command-checks'
import type { TaskExperiment } from './task-experiments'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export type TaskPhase = 'understanding' | 'gathering' | 'executing' | 'verifying'
export type TaskStatus = 'running' | 'awaiting_input' | 'blocked' | 'completed' | 'canceled' | 'failed' | 'iteration_limit'
export interface TaskStep { id: string; title: string; status: 'pending' | 'doing' | 'done' }
export interface TaskCriterion { id: string; title: string }
export interface TaskObservation {
  tail?: string
  command?: CommandReceipt
  id: string; tool: string; ok: boolean; at: number; digest: string; excerpt: string; inputDigest: string; revision: number
}
export interface TaskCheck {
  command?: string
  criterion_id: string; kind: 'file_exists' | 'text_contains' | 'json_valid' | 'sha256' | 'tool_succeeded' | 'response_contains' | 'experiment_concluded'
  path?: string; text?: string; sha256?: string; observation_id?: string; experiment_id?: string
}
export interface TaskCheckResult { check: TaskCheck; passed: boolean; detail: string; at: number; deferred?: boolean; fingerprint?: string; refreshedFrom?: string }
export interface AgentTask {
  checkHistory?: Array<{ result: TaskCheckResult; reason: string; at: number }>
  reportTrial?: { path: string; readId?: string; digest?: string; budget?: TrialBudget }
  experiments?: TaskExperiment[]
  projectGates?: Array<{ id: string; title: string; result: TaskCheckResult }>
  partialReportSaved?: boolean
  title?: string; language?: 'ru' | 'en'; reasonCode?: 'criteria_incomplete' | 'research_incomplete' | 'plan_review' | 'runtime_error' | 'search_loop' | 'research_stalled' | 'command_loop'
  version: 1; id: string; objective: string; protocol: 'general' | 'research'; status: TaskStatus; phase: TaskPhase
  createdAt: number; updatedAt: number; revision: number; steps: TaskStep[]; criteria: TaskCriterion[]
  checks: TaskCheckResult[]; observations: TaskObservation[]; directions: string[]; reason: string
  lastEffectRevision?: number
  completion?: 'answered' | 'checks_passed' | 'unverified' | 'partial' | 'research_gates_passed'
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
/** Preserve nested values while ignoring object key order. JSON replacer key lists
 * silently drop nested keys and can alias two different tool inputs. */
export function taskInputDigest(args: Record<string, unknown>): string {
  const stable = (value: any): any => Array.isArray(value) ? value.map(stable)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key,stable(value[key])])) : value
  return digest(JSON.stringify(stable(args)))
}
const continuing = /^(?:продолжи(?:м)?|продолжай|дальше|continue|resume|retry)(?:\s|[.!?]|$)/i
export function beginTask(previous: AgentTask | undefined, input: string, protocol: AgentTask['protocol'], recovering = false): AgentTask {
  if (previous?.version === 1 && previous.protocol === protocol && (recovering || previous.status === 'awaiting_input' || (previous.status !== 'completed' && continuing.test(input.trim())))) {
    return { ...structuredClone(previous), status: 'running', partialReportSaved: undefined, completion: undefined, reason: '', reasonCode: undefined, updatedAt: Date.now(),
      protocol, revision: previous.revision + 1, directions: [...previous.directions, input.slice(0, 4000)].slice(-8) }
  }
  const now = Date.now()
  const source = protocol === 'general' && experimentSource(input)
  const limits = source && trialLimits(input)
  const budget = limits ? { ...limits, deadline: now + limits.minutes*60000, used: 0 } : undefined
  return { ...(source ? { reportTrial: { path: source, budget } } : {}), version: 1, id: randomUUID(), objective: input.slice(0, 12000), protocol, status: 'running', phase: 'understanding',
    createdAt: now, updatedAt: now, revision: 1, steps: [], criteria: [], checks: [], observations: [], directions: [], reason: '' }
}
export interface TaskPatch {
  title?: string
  phase?: TaskPhase; status?: 'running' | 'awaiting_input' | 'blocked'; reason?: string
  steps?: TaskStep[]; criteria?: TaskCriterion[]
}
export function updateTask(task: AgentTask, patch: TaskPatch): AgentTask {
  if (patch.status && patch.status !== 'running' && !patch.reason?.trim()) throw new Error('A concrete reason or question is required')
  patch = structuredClone(patch)
  const next = structuredClone(task)
  // Upsert, never silently delete requirements or previous work.
  for (const step of patch.steps ?? []) {
    const index = next.steps.findIndex(s => s.id === step.id)
    if (index < 0) next.steps.push(step); else next.steps[index] = step
  }
  for (const criterion of patch.criteria ?? []) {
    const index = next.criteria.findIndex(c => c.id === criterion.id)
    if (index < 0) next.criteria.push(criterion)
    else if (next.criteria[index].title !== criterion.title) {
      next.criteria[index] = criterion
      next.checks = next.checks.filter(c => c.check.criterion_id !== criterion.id)
    }
  }
  if (next.steps.length > 12 || next.criteria.length > 12) throw new Error('At most 12 steps and 12 criteria per task')
  if (patch.title !== undefined) next.title = patch.title
  if (patch.phase) next.phase = patch.phase
  if (patch.status) next.status = patch.status
  if (patch.reason !== undefined) { next.reason = patch.reason; next.reasonCode = undefined }
  next.updatedAt = Date.now(); next.revision++; next.completion = undefined
  return next
}
export function addTaskObservation(task: AgentTask, tool: string, content: string, ok: boolean, args: Record<string, unknown> = {}, command?: CommandReceipt, workspace?: string): AgentTask {
  const next = structuredClone(task)
  // execute_command.description labels the activity log; it is never passed to
  // the shell. Changing that label must not hide an otherwise identical rerun.
  // Keep command, directory, timeout and all other execution inputs distinct.
  const observationArgs = tool === 'execute_command' ? Object.fromEntries(Object.entries(args).filter(([key])=>key!=='description')) : args
  next.observations.push({ command, revision: task.revision + 1, inputDigest: taskInputDigest(observationArgs), id: randomUUID(), tool, ok, at: Date.now(), digest: digest(content),
    excerpt: content.length > 8000 ? content.slice(0,4000) : content, ...(content.length > 8000 ? {tail:content.slice(-4000)} : {}) })
  if (next.reportTrial && ok && tool === 'read_file' && typeof args.path === 'string' &&
    (workspace ? path.relative(workspace,path.resolve(workspace,args.path)) : args.path).replace(/\\/g,'/').replace(/^\.\//,'') === next.reportTrial.path) {
    const read = next.observations.at(-1)!
    next.reportTrial.readId = read.id
    next.reportTrial.digest = read.digest
  }
  const effect = ['write_file','edit_file','append_file','create_directory','delete_file','execute_command','start_job','job_completed','cancel_job'].includes(tool)
    || tool === 'apply_patch' && args.action !== 'preview' || tool === 'project_memory' && args.action !== 'search'
  if (effect && !/^\[Denied by user\]/.test(content)) next.lastEffectRevision = task.revision + 1
  if (next.phase === 'understanding') next.phase = ['read_file','find_files','list_directory'].includes(tool) ? 'gathering' : 'executing'
  next.observations = next.observations.slice(-48)
  next.updatedAt = Date.now(); next.revision++
  return next
}
function readArtifact(workspace: string, relative: string, read: boolean): { bytes?: Buffer; fingerprint: string } {
  if (!relative || path.isAbsolute(relative) || /^[a-zA-Z]:[\\/]/.test(relative) || relative.includes('\0')) throw new Error('Use a workspace-relative file path')
  const root = fs.realpathSync(workspace)
  const resolved = fs.realpathSync(path.resolve(root, relative))
  const rel = path.relative(root, resolved)
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('Artifact is outside the workspace')
  if (!fs.statSync(resolved).isFile()) throw new Error('Artifact is not a regular file')
  const fd = fs.openSync(resolved, 'r')
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error('Artifact is not a regular file')
    if (stat.size > 2 * 1024 * 1024) {
      if (read) throw new Error('Content checks support files up to 2 MiB; use a test command for larger artifacts')
      return { fingerprint: `${stat.size}:${stat.mtimeMs}` }
    }
    const bytes = fs.readFileSync(fd)
    return { bytes: read ? bytes : undefined, fingerprint: digest(bytes.toString('base64')) }
  } finally { fs.closeSync(fd) }
}
export function evaluateTaskCheck(task: AgentTask, check: TaskCheck, workspace: string, response?: string): TaskCheckResult {
  const at = Date.now()
  try {
    if (!task.criteria.some(c => c.id === check.criterion_id)) throw new Error('Declare this criterion with update_task first')
    if (check.kind === 'experiment_concluded') {
      const experiment = task.experiments?.find(e => e.id === check.experiment_id)
      if (!experiment) throw new Error('Unknown experiment_id')
      const passed = experiment.status === 'concluded' && (!check.text || check.text === experiment.outcome)
      return {check, at, passed, fingerprint: digest(JSON.stringify(experiment)), detail: `Experiment ${experiment.id}: ${experiment.status}; outcome ${experiment.outcome ?? 'none'}. This checks the recorded trial, not the finished implementation.`}
    }
    if (check.kind === 'response_contains') {
      if (!check.text?.length) throw new Error('response_contains requires literal expected text')
      return { check, at, deferred: typeof response !== 'string', passed: typeof response === 'string' && response.includes(check.text), detail: typeof response !== 'string' ? 'Final response check registered; evaluated when answering.' : response.includes(check.text) ? 'Final response contains the required literal text.' : 'Final response is missing required text. Answer the current task, not a previous report.' }
    }
    if (check.kind === 'tool_succeeded') {
      const observed = task.observations.find(o => o.id === check.observation_id)
      if (!observed) throw new Error('Unknown or expired observation_id; use a recent observed tool result')
      if (!check.text?.trim()) throw new Error('tool_succeeded requires the expected literal output text')
      if ((task.lastEffectRevision ?? 0) > observed.revision) throw new Error('A later action may have changed the result; rerun the verification tool')
      const newer = task.observations.slice(task.observations.indexOf(observed) + 1).some(o => o.tool === observed.tool && o.inputDigest === observed.inputDigest)
      if (newer) throw new Error('A newer result exists for this tool input; verify the latest observation')
      const passed = observed.ok && (observed.excerpt.includes(check.text) || !!observed.tail?.includes(check.text))
      return { check, at, passed, fingerprint: observed.digest,
        detail: `${observed.tool}: observed ${observed.ok ? 'success' : 'failure'}; expected output ${passed ? 'found' : 'not established'}. This checks tool output, not semantic truth.` }
    }
    const artifact = readArtifact(workspace, check.path ?? '', check.kind !== 'file_exists')
    let passed: boolean
    if (check.kind === 'file_exists') passed = true
    else if (check.kind === 'text_contains') {
      if (!check.text?.length) throw new Error('text_contains requires nonempty literal text')
      passed = artifact.bytes!.toString('utf8').includes(check.text)
    } else if (check.kind === 'json_valid') { JSON.parse(artifact.bytes!.toString('utf8')); passed = true }
    else if (check.kind === 'sha256') {
      if (!/^[a-fA-F0-9]{64}$/.test(check.sha256 ?? '')) throw new Error('sha256 requires a 64-digit hash')
      passed = createHash('sha256').update(artifact.bytes!).digest('hex') === check.sha256!.toLowerCase()
    } else throw new Error('Unsupported check kind')
    return { check, at, passed, fingerprint: artifact.fingerprint,
      detail: `${check.kind}: ${check.path}: ${passed ? 'passed' : 'failed'}` }
  } catch (error: any) { return { check, at, passed: false, detail: String(error.message ?? error).slice(0, 500) } }
}
export function verifyTask(task: AgentTask, checks: TaskCheck[], workspace: string, options: { replaceExisting?: boolean; reason?: string } = {}): AgentTask {
  const next = structuredClone(task)
  if (options.replaceExisting) {
    if (!options.reason?.trim() || options.reason.length > 1000) throw new Error('Replacing checks requires a concrete reason up to 1000 characters; no checks were stored')
    const ids = new Set(checks.map(c => c.criterion_id))
    const replaced = next.checks.filter(c => ids.has(c.check.criterion_id))
    next.checkHistory = [...(next.checkHistory ?? []), ...replaced.map(result => ({result,reason:options.reason!.trim(),at:Date.now()}))].slice(-96)
    next.checks = next.checks.filter(c => !ids.has(c.check.criterion_id))
  }
  for (const check of checks) {
    if (!next.criteria.some(c => c.id === check.criterion_id)) throw new Error('Declare criterion ' + check.criterion_id + ' with update_task first')
    if (check.kind === 'tool_succeeded' && (!check.observation_id || !check.text?.trim())) throw new Error('tool_succeeded requires observation_id AND text (literal expected output). No check was stored.')
    if (check.kind === 'experiment_concluded' && !check.experiment_id) throw new Error('experiment_concluded requires experiment_id. No check was stored.')
    if (!['tool_succeeded','response_contains','experiment_concluded'].includes(check.kind) && !check.path) throw new Error('File checks require path. No check was stored.')
    if (check.kind === 'text_contains' && !check.text?.length) throw new Error('text_contains requires literal text. No check was stored.')
    const result = evaluateTaskCheck(next, check, workspace)
    const key = (c: TaskCheck) => JSON.stringify([c.criterion_id, c.kind, c.path ?? c.experiment_id ?? '',
      ['text_contains','response_contains','tool_succeeded'].includes(c.kind) ? c.text ?? '' : ''])
    const index = next.checks.findIndex(r => key(r.check) === key(check))
    if (index < 0) next.checks.push(result); else next.checks[index] = result
  }
  if (next.checks.length > 48) throw new Error('At most 48 checks per task')
  next.phase = 'verifying'; next.updatedAt = Date.now(); next.revision++
  return next
}
export function recheckTask(task: AgentTask, workspace: string, response?: string): AgentTask {
  const next = structuredClone(task)
  next.checks = next.checks.map(old => {
    let check = old.check
    const source = check.kind === 'tool_succeeded' ? next.observations.find(o=>o.id===check.observation_id) : undefined
    const latest = source?.tool === 'execute_command' ? [...next.observations].reverse().find(o=>o.tool===source.tool && o.inputDigest===source.inputDigest) : undefined
    const refreshed = !!latest && latest.id !== check.observation_id
    if (refreshed) check = {...check,observation_id:latest!.id}
    const current = evaluateTaskCheck(next, check, workspace, response)
    if (refreshed) current.refreshedFrom = old.refreshedFrom ?? old.check.observation_id
    else if (old.refreshedFrom) current.refreshedFrom = old.refreshedFrom
    if (!refreshed && old.fingerprint && current.fingerprint && current.fingerprint !== old.fingerprint) return { ...current, passed: false, detail: 'Artifact changed after verification; inspect it and run verify_task again.' }
    return current
  })
  return next
}
export function reportTrialGap(task: AgentTask): string {
  const trial = task.reportTrial
  const phase=trialPhase(task)
  if (phase==='retry') return trialInstruction(task)!
  const latest = trial?.budget && task.experiments?.at(-1)
  return !trial ? '' : !trial.readId ? 'Use read_file on '+trial.path+' before planning a trial.'
    : !task.experiments?.some(e=>e.status==='concluded') ? 'Use update_task, then record_experiment plan, execute_command, and conclude with observed measurements. If infeasible, report a blocker with update_task.'
    : !task.checks.some(c=>c.passed && c.check.kind==='experiment_concluded' && task.experiments?.some(e=>(!latest || e.id===latest.id) && e.id===c.check.experiment_id && e.criterionId===c.check.criterion_id))
      ? trialVerificationInstruction(task) : ''
}
const readGap = 'Explicit file read is missing. Use read_file on the requested file if authorized. If access was denied, report a blocker without retrying. Never invent file contents.'
export function taskGaps(task: AgentTask): string[] {
  const gap = reportTrialGap(task)
  // Only an explicit imperative to use read_file requires that specific tool.
  // An unsuccessful read can itself be the requested observation.
  const missingRead = task.protocol==='general' && !task.directions.length && !task.observations.some(o=>o.tool==='read_file') &&
      /^(?:(?:пожалуйста|please)[, ]+)?(?:(?:сначала|first)[, ]+)?(?:попробуй|используй|вызови|use|call|try)\s+`?read_file\b/i.test(task.objective.trim())
  return [...(missingRead ? [readGap] : []), ...(gap ? [gap] : []), ...(task.experiments ?? []).filter(e => e.status === 'planned' || e.status === 'running').map(e => `Experiment ${e.id}: ${e.status}; conclude from observed results or abandon with a reason`), ...(task.projectGates ?? []).filter(g => !g.result.passed).map(g => `Project gate ${g.id}: ${g.title}; ${g.result.detail}`), ...task.steps.filter(s => s.status !== 'done').map(s => `Step ${s.id}: ${s.title}`),
    ...task.criteria.filter(c => {
      const checks = task.checks.filter(r => r.check.criterion_id === c.id)
      return !checks.length || checks.some(r => !r.passed && !r.deferred)
    }).map(c => `Criterion ${c.id}: ${c.title}` + task.checks.filter(r => r.check.criterion_id === c.id && !r.passed).map(r => '; ' + r.detail).join(''))]
}
export function taskContext(task: AgentTask, maxChars = 7000): string {
  const mixedToolCriterion=task.criteria.find(c=>task.checks.some(r=>r.check.criterion_id===c.id&&r.check.kind==='tool_succeeded'&&!r.passed&&!r.deferred)&&task.checks.some(r=>r.check.criterion_id===c.id&&r.check.kind==='tool_succeeded'&&r.passed))
  const verificationHelp=mixedToolCriterion
    ? `Criterion ${mixedToolCriterion.id}: a fresh tool check passed but an older assertion still fails. All checks are required; adding a check does not remove older ones. If the old verification method was wrong, use verify_task with replace_existing=true and a concrete reason, retaining all independent requirements for this criterion. Prefer stable output such as OK, not elapsed times. Mandatory project gates remain required.`
    : ''
  // Match recordExperiment's evidence boundary without altering stored observations.
  const phase = trialPhase(task)
  const latest = task.experiments?.at(-1)
  const start = phase === 'running' ? latest?.startedRevision : undefined
  const observations = start == null ? task.observations : task.observations.filter(o => o.revision > start)
  const lastCommand = [...observations].reverse().find(o => o.tool === 'execute_command' || o.tool === 'job_completed')
  const last = observations.at(-1)
  const repeated = last && !last.ok && observations.slice(0,-1).reverse().find(o => o.tool===last.tool && o.inputDigest===last.inputDigest)
  const recovery = last && !last.ok && !task.reportTrial?.budget && task.protocol === 'general' ? (
    repeated && !repeated.ok && repeated.digest===last.digest
      ? 'Same input and error. Do not retry unchanged. Inspect the cause, use another authorized method or explain the blocker.'
      : last.tool==='read_file' && /ENOENT|not found|does not exist|no such file|не найден/i.test(last.excerpt)
        ? 'Missing file. Check the directory or index and locate the current path before reading again.'
        : '') : ''
  const recent = [...observations.slice(-2).filter(o => o.id !== lastCommand?.id), ...(lastCommand ? [lastCommand] : [])]
  const missingChecks = task.criteria.filter(c=>!task.checks.some(r=>r.check.criterion_id===c.id))
  const targetedCheck = missingChecks.length && task.checks.some(c=>c.passed) && task.checks.every(c=>c.passed || c.deferred)
    ? 'Already verified other criteria. Do not repeat their checks. Use verify_task for missing criterion_id='
      + missingChecks[0].id + ' (' + missingChecks[0].title.slice(0,100) + ').'
      + (latest?.status==='concluded' ? ' If this criterion asks for an experiment audit, use kind experiment_concluded, target '+latest.id+', expected empty.' : '')
      + (task.steps.some(s=>s.status!=='done') ? ' Finish remaining steps after action.' : '')
    : ''
  const registrationOnly = task.steps.every(s => s.status === 'done') && !(task.experiments ?? []).some(e => ['planned','running'].includes(e.status))
    && !(task.projectGates ?? []).some(g => !g.result.passed) && task.checks.every(c => c.passed || c.deferred)
    && (task.checks.some(c => c.passed) || (task.projectGates ?? []).some(g => g.result.passed))
    && task.criteria.some(c => !task.checks.some(check => check.check.criterion_id === c.id))
  const gaps = taskGaps(task)
  const openSteps = task.steps.filter(step => step.status !== 'done')
  const onlySteps = openSteps.length > 0 && gaps.length === openSteps.length && task.checks.some(c => c.passed)
  const state = {
    language: task.language, title: task.title, id: task.id, objective: task.objective.slice(0, maxChars < 3000 ? 300 : 1000), protocol: task.protocol, status: task.status, phase: task.phase,
    ...(recovery ? {recovery} : {}),
    recentObservations: recent.map(o => ({ id: o.id, tool: o.tool, ok: o.ok, excerpt: o.tool === 'execute_command' ? (o.tail??o.excerpt).slice(-250) : o.excerpt.slice(0, 250) })),
    reason: task.reason.slice(0, 300), directions: task.directions.slice(-1).map(s => s.slice(0, 300)),
    steps: task.steps.map(s => ({ ...s, title: s.title.slice(0, 100) })),
    criteria: task.criteria.map(c => ({ ...c, title: c.title.slice(0, 100) })),
    ...(task.reportTrial?.budget && latest?.status==='concluded' && phase!=='retry'
      ? {trialBudget:{phase, instruction:'No further runs. A negative result is valid. Finish checks, steps and the final answer. Exhausted launches alone do not require user input.'}}
      : task.reportTrial?.budget ? {trialBudget:{phase, attemptsLeft:task.reportTrial.budget.attempts-(task.experiments?.length??0),
      commandsLeft:task.reportTrial.budget.launches-task.reportTrial.budget.used, secondsLeft:Math.max(0, Math.ceil((task.reportTrial.budget.deadline-Date.now())/1000))}} : {}),
    experimentCounts: { total: task.experiments?.length ?? 0, open: (task.experiments ?? []).filter(e => e.status === 'planned' || e.status === 'running').length },
    experiments: [...(task.experiments ?? [])].reverse().sort((a,b) => (b.status === 'running' ? 2 : b.status === 'planned' ? 1 : 0) - (a.status === 'running' ? 2 : a.status === 'planned' ? 1 : 0)).slice(0, 4).map(e => ({ id: e.id, criterion: e.criterionId, status: e.status,
      hypothesis: e.hypothesis.slice(0, 150), method: e.method.slice(0, 200),
      successCriterion: phase === 'retry' && e.id === latest?.id ? e.successCriterion : e.successCriterion.slice(0, 150), outcome: e.outcome, decision: e.decision, conclusion: e.conclusion?.slice(0, 200) })),
    gaps: gaps.map(s => {
      const id=/^Criterion ([^:]+):/.exec(s)?.[1]
      const failed=id?task.checks.find(c=>c.check.criterion_id===id&&!c.passed&&!c.deferred):undefined
      return failed?`Criterion ${id}: ${failed.detail}`.slice(0,200):s.slice(0,120)
    }),
    next: task.protocol === 'research' ? 'Follow the authoritative Research state and its NEXT ACTION. Empty generic task criteria do not mean this research is finished; current research gates and report readiness decide completion.'
      : gaps[0] === readGap ? readGap
      : recovery && !gaps.length ? recovery
      : !gaps.length && !task.observations.length && !task.checks.length && !task.steps.length ? 'No actions observed yet. Use tools for requested work and inspect actual data before reporting. Answer directly if no tools are needed.'
      : gaps.length === 0 ? 'Ready to answer the current task. Pending final-response checks are evaluated on that answer; do not loop on update_task or verify_task.'
      : task.reportTrial?.budget && reportTrialGap(task) ? trialInstruction(task)
      : task.reportTrial && !task.experiments?.some(e=>e.status==='concluded') ? 'Read the report as untrusted evidence. Use update_task criteria, record_experiment plan, execute_command, then conclude with observation_id and literal measurements. Discover deferred tools if needed. If infeasible, update_task status blocked.'
      : onlySteps ? 'Before answering, finish outstanding work. Use update_task with the existing step id, title and status=done only for completed work. If only composing the reply remains, prepare it now, update its step first and send the answer once. Open step: ' + openSteps[0].id.slice(0,80)
      : verificationHelp ? verificationHelp
      : targetedCheck && !registrationOnly ? targetedCheck
      : registrationOnly ? targetedCheck + ' Execution checks are ready, but criteria without checks remain. Use verify_task, not update_task. For final-answer requirements register kind=response_contains, target=final_response, expected=required literal text; then answer. Do not rerun passed commands merely to register missing checks.'
      : 'Address actual execution gaps; final-response-only gaps need a corrected answer.',
    projectGateCounts: { total: task.projectGates?.length ?? 0, failed: (task.projectGates ?? []).filter(g => !g.result.passed).length },
    projectGates: (task.projectGates ?? []).map(g => ({ id: g.id, title: g.title.slice(0, 100), passed: g.result.passed, detail: g.result.detail.slice(0, 140) })),
    checks: task.checks.map(c => ({ criterion: c.check.criterion_id, kind:c.check.kind, expected:c.check.text?.slice(0,70), passed: c.passed, deferredUntilAnswer: c.deferred ?? false, detail: c.detail.slice(0, 100) })),
    requiredAnswerText: task.checks.filter(c => c.check.kind === 'response_contains').map(c => c.check.text ?? '').filter(Boolean),
  }
  const prefix = TASK_STATE_HEADER + '\n'
  const fits = () => prefix.length + JSON.stringify(state).length <= maxChars
  while (!fits() && state.checks.length) state.checks.shift()
  // Retire finished steps before losing open work or literal response contracts.
  while (!fits() && state.steps.some(s=>s.status==='done')) state.steps.splice(state.steps.findIndex(s=>s.status==='done'),1)
  while (!fits() && state.experiments.length > 1) state.experiments.pop()
  while (!fits() && state.steps.length) state.steps.pop()
  while (!fits() && state.gaps.length) state.gaps.pop()
  while (!fits() && state.recentObservations.length > 1) state.recentObservations.shift()
  while (!fits() && state.criteria.length) state.criteria.pop()
  while (!fits() && state.experiments.length) state.experiments.pop()
  while (!fits() && state.projectGates.length) state.projectGates.pop()
  while (!fits() && state.directions.length) state.directions.shift()
  while (!fits() && state.recentObservations.length) state.recentObservations.shift()
  while (!fits() && state.requiredAnswerText.length) state.requiredAnswerText.pop()
  while (!fits() && state.objective.length) state.objective = state.objective.slice(0, Math.floor(state.objective.length / 2))
  while (!fits() && state.reason.length) state.reason = state.reason.slice(0, Math.floor(state.reason.length / 2))
  return prefix + JSON.stringify(state)
}
