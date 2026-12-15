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
  if (phase==='retry' && last) return 'Revise after '+last.id+' ('+last.outcome+'). Use record_experiment plan with new id, parent_id='+last.id+', criterion_id='+last.criterionId+'. Change hypothesis or method based on observations. Keep the original success criterion. If infeasible, report a blocker.'
  if (phase==='initial') return 'Read the report and sources, declare criteria via update_task, then record_experiment plan before running code.'
  if (phase==='planned') return 'Use execute_command on matched inputs. The shell already starts in the project root. Do not prepend cd or reconstruct absolute paths.'
  if (phase==='running') return 'Conclude this trial using actual command output. Explain failures. Use revise to test a different approach, discard only if no justified next step. Failed commands alone are inconclusive.'
  return 'No more trials. Check the last concluded experiment via verify_task kind experiment_concluded, matching criterion_id, target experiment id and expected empty string. Compare observed results and explain why you stopped.'
}

export function trialLaunchError(task:AgentTask) {
  const budget=task.reportTrial?.budget
  if (!budget) return
  if (budget.used>=budget.launches) return 'Command budget exhausted. Conclude from existing observations.'
  if (!['running','planned'].includes(trialPhase(task)!)) return 'No active plan. '+trialInstruction(task)
}
