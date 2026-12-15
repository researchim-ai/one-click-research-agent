import type { AgentTask } from './task-state'
import type { TrialLimits } from '../report-experiment'

export interface TrialBudget extends TrialLimits {
  deadline: number
  used: number
}

export function trialPhase(task:AgentTask, now=Date.now()) {
  const b=task.reportTrial?.budget
  if (!b) return
  const trials=task.experiments ?? []
  const last=trials.at(-1)
  if (now>=b.deadline) return 'timeout'
  if (last?.status==='running') return 'running'
  if (last?.status==='planned') return 'planned'
  if (last?.outcome==='supported') return 'success'
  if (last?.decision==='discard') return 'discard'
  if (b.used>=b.launches) return 'launch_limit'
  if (trials.length>=b.attempts) return 'attempt_limit'
  return last ? 'retry' : 'initial'
}

export function trialInstruction(task:AgentTask) {
  const phase=trialPhase(task)
  if (!phase) return
  const last=task.experiments?.at(-1)
  if (phase==='retry' && last) return 'Revise after '+last.id+' ('+last.outcome+'). Use record_experiment plan with new id, parent_id='+last.id+', criterion_id='+last.criterionId+'. Change hypothesis or method based on observations. Omit success_criterion to inherit the original target. Put new output paths in method. If infeasible, report a blocker.'
  if (phase==='initial') return 'Read the report and sources first. Once inputs are known, batch update_task (one criterion for the measured experiment, separate criteria for independent deliverables only) then record_experiment plan (same criterion_id) in one response before running code. For JSON metrics use only the fixed comparison in success_criterion, e.g. "candidate > baseline". Put paths in method only.'
  if (phase==='planned') return 'Use execute_command on matched inputs. The shell already starts in the project root. Do not prepend cd or reconstruct absolute paths.'
  if (phase==='running') return 'Conclude with observation_id and exact output from this trial only. For a simple numeric comparison quote one full JSON result line with both metrics. Explain failures. Use revise to test a different approach, discard only if no justified next step. Failed commands alone are inconclusive.'
  return 'No more trials. Mark completed steps done via update_task if needed, then '+trialVerificationInstruction(task)+' Report measurements, limitations and why you stopped. A negative finding is a valid result.'
}

export function trialVerificationInstruction(task: AgentTask) {
  const e = [...(task.experiments ?? [])].reverse().find(e=>e.status==='concluded')
  if (!e) return 'Conclude the experiment from observed measurements first.'
  return 'Use verify_task with this exact check '+JSON.stringify({criterion_id:e.criterionId,kind:'experiment_concluded',target:e.id,expected:''})+'. Preserve other checks.'
}

export function trialLaunchError(task:AgentTask) {
  const budget=task.reportTrial?.budget
  if (!budget) return
  if (budget.used>=budget.launches) return 'Command budget exhausted. Conclude from existing observations.'
  if (!['running','planned'].includes(trialPhase(task)!)) return 'No active plan. '+trialInstruction(task)
}
