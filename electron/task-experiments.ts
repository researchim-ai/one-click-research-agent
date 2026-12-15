import { checkTrialTarget, trialMeasurement } from './trial-measurement'
import { trialPhase } from './trial-cycle'
import type { AgentTask, TaskObservation } from './task-state'

export interface ExperimentEvidence {
  observation: Pick<TaskObservation, 'id' | 'tool' | 'ok' | 'at' | 'digest' | 'inputDigest' | 'revision' | 'command'>
  quote: string
}
export interface TaskExperiment {
  id: string; criterionId: string; hypothesis: string; method: string; successCriterion: string
  report?: { path: string; readId: string; digest: string }
  parentId?: string
  status: 'planned' | 'running' | 'concluded' | 'abandoned'
  createdAt: number; startedRevision?: number; startedAt?: number; concludedAt?: number
  outcome?: 'supported' | 'refuted' | 'inconclusive'
  decision?: 'implement' | 'revise' | 'discard' | 'investigate'
  conclusion?: string
  measurement?: ReturnType<typeof trialMeasurement>
  evidence: ExperimentEvidence[]
}
export interface ExperimentInput {
  action: 'plan' | 'start' | 'conclude' | 'abandon'
  id: string; criterion_id?: string; hypothesis?: string; method?: string; success_criterion?: string; parent_id?: string
  outcome?: TaskExperiment['outcome']; decision?: TaskExperiment['decision']; conclusion?: string
  evidence?: Array<{ observation_id: string; quote: string }>
}
const requiredText = (value: string | undefined, field: string, limit: number) => {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error(`${field} requires nonempty text up to ${limit} characters`)
  return value.trim()
}

/** Record attempts, never execute a command or grant permissions. Frozen evidence survives
 * observation-window eviction. A grounded model interpretation is not an acceptance check. */
export function recordExperiment(task: AgentTask, input: ExperimentInput): AgentTask {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(input.id)) throw new Error('Invalid experiment id')
  // A single declared criterion is unambiguous. Never guess between targets
  // or accept a repeated id that disagrees with the immutable plan.
  if (input.action === 'plan' && input.criterion_id === undefined && task.criteria.length === 1)
    input = { ...input, criterion_id: task.criteria[0].id }
  if (input.action === 'conclude' && input.criterion_id !== undefined &&
      task.experiments?.find(e => e.id === input.id)?.criterionId === input.criterion_id) {
    const { criterion_id, ...conclusion } = input
    input = conclusion
  }
  const allowed: Record<ExperimentInput['action'], string[]> = {
    plan: ['action', 'id', 'criterion_id', 'hypothesis', 'method', 'success_criterion', 'parent_id'],
    start: ['action', 'id'],
    conclude: ['action', 'id', 'outcome', 'decision', 'conclusion', 'evidence'],
    abandon: ['action', 'id', 'conclusion'],
  }
  if (!allowed[input.action] || Object.keys(input).some(key => !allowed[input.action].includes(key))) throw new Error('Fields do not match experiment action. Allowed fields for ' + input.action + ': ' + (allowed[input.action] ?? ['action', 'id']).join(', '))
  const next = structuredClone(task), now = Date.now()
  next.experiments ??= []
  const previous = next.experiments.find(e => e.id === input.id)
  if (input.action === 'plan') {
    const report = task.reportTrial
    const parent = report?.budget && input.parent_id ? next.experiments.find(e => e.id === input.parent_id) : undefined
    const target = requiredText(input.success_criterion === undefined ? parent?.successCriterion : input.success_criterion, 'success_criterion', 400)
    if (previous) {
      if (previous.criterionId === input.criterion_id && previous.hypothesis === input.hypothesis?.trim() && previous.method === input.method?.trim()
        && previous.successCriterion === target && previous.parentId === input.parent_id) return next
      throw new Error('Experiment id already exists with status ' + previous.status + '; preserve its recorded plan. Continue the existing attempt; use a new id only for a different hypothesis after finishing or abandoning this one')
    }
    if (next.experiments.length >= 12) throw new Error('At most 12 experiments per task')
    if (!next.criteria.some(c => c.id === input.criterion_id)) throw new Error('Declare the target acceptance criterion with update_task first')
    if (input.parent_id && !next.experiments.some(e => e.id === input.parent_id && ['concluded', 'abandoned'].includes(e.status))) throw new Error('parent_id must reference a finished attempt in this task')
    if (report && (!report.readId || !report.digest)) throw new Error('First read the source report with read_file path='+report.path)
    if (report?.budget) {
      const phase=trialPhase(task)
      if (phase!=='initial' && phase!=='retry') throw new Error('Cannot plan another experiment: '+phase)
      const last=next.experiments.at(-1)
      if (!last) checkTrialTarget(target)
      if (last) {
        if (input.parent_id!==last.id || input.criterion_id!==last.criterionId)
          throw new Error('Continue with parent_id='+last.id+' and criterion_id='+last.criterionId)
        if (target!==last.successCriterion)
          throw new Error('Keep the original success_criterion exactly: '+last.successCriterion)
        const key=(value?:string)=>value?.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'')
        if (next.experiments.some(e=>key(e.method)===key(input.method) && key(e.hypothesis)===key(input.hypothesis)))
          throw new Error('Repeated experiment. Revise the hypothesis or method based on the previous observation.')
      }
    }
    next.experiments.push({ ...(report ? { report: { path:report.path, readId:report.readId!, digest:report.digest! } } : {}), id: input.id, criterionId: input.criterion_id!,
      hypothesis: requiredText(input.hypothesis, 'hypothesis', 400), method: requiredText(input.method, 'method', 1000),
      successCriterion: target, parentId: input.parent_id,
      status: 'planned', createdAt: now, evidence: [] })
  } else {
    if (!previous) throw new Error('Plan this experiment first')
    if (input.action === 'abandon') {
      if (!['planned', 'running'].includes(previous.status)) throw new Error('A finished attempt cannot be rewritten')
      Object.assign(previous, { status: 'abandoned', concludedAt: now, decision: 'discard', conclusion: requiredText(input.conclusion, 'conclusion', 1500) })
    } else if (input.action === 'start') {
      if (previous.status === 'running') return next // retry/recovery must not move the evidence boundary
      if (previous.status !== 'planned') throw new Error('Only a planned experiment can start; do not overwrite previous attempts')
      if (next.experiments.some(e => e.status === 'running')) throw new Error('Conclude the running experiment before starting another')
      previous.status = 'running'; previous.startedRevision = task.revision + 1; previous.startedAt = now
      next.phase = 'executing'
    } else {
      if (previous.status !== 'running') throw new Error('Only a running experiment can conclude')
      if (!['supported', 'refuted', 'inconclusive'].includes(input.outcome ?? '')) throw new Error('A valid outcome is required')
      if (!['implement', 'revise', 'discard', 'investigate'].includes(input.decision ?? '')) throw new Error('A valid decision is required')
      if (input.decision === 'implement' && input.outcome !== 'supported') throw new Error('Only a supported hypothesis can be selected for implementation')
      const conclusion = requiredText(input.conclusion, 'conclusion', 1500)
      if (!input.evidence?.length || input.evidence.length > 8) throw new Error('Provide 1–8 observed results, including failures for inconclusive attempts')
      const ids = new Set<string>()
      const evidence = input.evidence.map(item => {
        const quote = requiredText(item.quote, 'quote', 2000)
        const key = JSON.stringify([item.observation_id, quote])
        if (ids.has(key)) throw new Error('Duplicate observation_id and quote')
        ids.add(key)
        const observed = task.observations.find(o => o.id === item.observation_id)
        if (!observed || observed.revision <= previous.startedRevision!) throw new Error('Use an actual observation recorded after this experiment started')
        if (!observed.excerpt.includes(quote) && !observed.tail?.includes(quote)) throw new Error(`Evidence quote must match the observed output literally. ${item.observation_id} belongs to ${observed.tool}, not an assumed command result. Recent command observations: `
          + JSON.stringify(task.observations.filter(o => o.tool === 'execute_command' && o.revision > previous.startedRevision!).slice(-3).map(o => ({ observation_id: o.id, ok: o.ok, excerpt: (o.tail??o.excerpt).slice(-400) }))))
        const { excerpt: _excerpt, tail: _tail, ...snapshot } = observed
        return { observation: snapshot, quote }
      })
      if (previous.report && !evidence.some(e => ['execute_command','job_completed'].includes(e.observation.tool)
        && (e.observation.ok || input.outcome==='inconclusive'))) {
        throw new Error('Quote an actual execute_command or job_completed result after start. Failed runs can only be inconclusive.')
      }
      if (input.outcome === 'supported' && !evidence.some(e => e.observation.ok)) throw new Error('Failed tools alone cannot support a hypothesis')
      if (task.reportTrial?.budget) {
        const measurement = trialMeasurement(previous.successCriterion, input.outcome, evidence, task.observations)
        if (measurement) previous.measurement = measurement
      }
      Object.assign(previous, { status: 'concluded', concludedAt: now, outcome: input.outcome,
        decision: input.decision, conclusion, evidence })
    }
  }
  next.revision++; next.updatedAt = now; next.completion = undefined
  return next
}
