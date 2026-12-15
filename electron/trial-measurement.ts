import type { TaskObservation } from './task-state'
import type { ExperimentEvidence, TaskExperiment } from './task-experiments'

// Only a complete, simple expression over numeric JSON fields is machine-checkable.
// Prose, units and compound hypotheses remain qualitative.
const formula = /^([a-z_]\w*)\s*(>=|<=|==|>|<|≥|≤)\s*([a-z_]\w*|-?\d+(?:[.,]\d+)?)$/i

export function checkTrialTarget(target: string) {
  if (/(?:[<>≥≤]|==)/.test(target) && /\.(?:jsonl?|csv|tsv)\b/i.test(target))
    throw new Error('Keep the comparison in success_criterion (e.g. candidate > baseline). Put per-attempt filenames in method. Preserve required file checks as separate update_task criteria and verify them with verify_task.')
}

export function trialMeasurement(target: string, outcome: TaskExperiment['outcome'], evidence: ExperimentEvidence[], observations: TaskObservation[]) {
  const match = formula.exec(target)
  if (!match || outcome === 'inconclusive') return
  const [, left, operator, right] = match
  const constant = Number(right.replace(',', '.'))
  const measurements = []
  for (const observed of observations) {
    if (!observed.ok || !['execute_command','job_completed'].includes(observed.tool)) continue
    const quotes = evidence.filter(e => e.observation.id === observed.id)
    if (!quotes.length) continue
    // Do not parse a partial line at either edge of a truncated observation.
    const lines = observed.tail === undefined ? observed.excerpt.split('\n') :
      [...observed.excerpt.split('\n').slice(0,-1), ...observed.tail.split('\n').slice(1)]
    for (const raw of lines) {
      const line = raw.trim()
      if (!line.startsWith('{')) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      const a = row[left], b = Number.isFinite(constant) ? constant : row[right]
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue
      const passed = operator === '>' ? a > b : operator === '<' ? a < b :
        operator === '>=' || operator === '≥' ? a >= b : operator === '<=' || operator === '≤' ? a <= b : a === b
      measurements.push({ observationId: observed.id, leftValue: Number(a), operator, rightValue: Number(b), passed,
        quoted: quotes.some(e => e.quote.includes(line)) })
    }
  }
  if (measurements.length !== 1 || !measurements[0].quoted)
    throw new Error('Quote one complete JSON result line from a successful command with numeric fields for '+target+'. Use inconclusive if missing or ambiguous.')
  const { quoted, ...measurement } = measurements[0]
  if (measurement.passed !== (outcome === 'supported'))
    throw new Error('Measured '+measurement.leftValue+' '+operator+' '+measurement.rightValue+' is '+measurement.passed+'. Use '+(measurement.passed?'supported':'refuted')+' or explain why inconclusive.')
  return measurement
}
