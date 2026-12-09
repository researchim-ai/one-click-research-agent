import type { AgentTask } from './task-state'

export const SMALL_MODEL_WORKFLOW = '\n\n## Execution discipline\nFor work that changes files or runs commands: first use update_task to declare a short plan and criteria covering ALL requested deliverables. Work on one failing requirement at a time. Verify with observed results using verify_task. Check your tests against the user contract before changing working code to satisfy a contradictory test. A final answer must describe finished work, not promise the remaining tests or documentation. Simple questions need no plan.\n'

/** Conservative software-task detection; research and ambiguous requests keep
 * their existing sampling. Never switches the user's thinking mode. */
export function isPreciseCodingTask(task: AgentTask | undefined): boolean {
  return task?.protocol === 'general' && /(?:\b(?:implement|debug|refactor|write|fix|create|build)\b|исправ|реализ|напиш|отлад|рефактор|созда)[\s\S]{0,160}(?:\b(?:code|script|function|cli|utility|app|tests?)\b|код|скрипт|функци|утилит|приложени|тест|\.(?:py|tsx?|jsx?|rs|go)\b)/i.test(task.objective)
}

/** Fail closed only for action-taking tasks; conversation stays lightweight. */
export function smallModelCompletionGaps(task: AgentTask, language: 'ru' | 'en' = 'en'): string[] {
  if (task.protocol !== 'general') return []
  const acted = task.observations.some(o => o.ok && ['write_file', 'edit_file', 'append_file', 'delete_file', 'apply_patch', 'execute_command', 'start_job'].includes(o.tool))
  return acted && !task.criteria.length
    ? [language === 'ru'
      ? 'Для выполненных действий не заданы критерии приёмки. Нужно объявить все запрошенные результаты через update_task и проверить их через verify_task по реальным наблюдениям или файлам. Незавершённую работу нельзя считать готовой.'
      : 'Action-taking work has no acceptance criteria. Use update_task to cover every requested deliverable, then verify_task with actual observations or artifacts. Do not mark unfinished work complete.'] : []
}

/** Intervening reads/writes must not hide an unchanged failed command. A
 * successful rerun of that command resets its failures; other commands do not. */
export function repeatedCommandFailure(task: AgentTask, threshold = 4): boolean {
  const failures = new Map<string, Map<string, number>>()
  for (const observation of task.observations) {
    if (observation.tool !== 'execute_command') continue
    // Descriptions are UI labels, not command identity. Keep numeric assertion
    // values; ignore only Python traceback line numbers and test-run timing.
    const key = observation.command ? JSON.stringify([observation.command.command, observation.command.cwd]) : observation.inputDigest
    const output = observation.tail ? observation.digest : observation.excerpt
      .replace(/(File "[^"\n]+", line )\d+/g, '$1<line>')
      .replace(/(Ran \d+ tests? in )[\d.]+s/g, '$1<time>s')
    if (observation.ok) { failures.delete(key); continue }
    const outputs = failures.get(key) ?? new Map<string, number>()
    outputs.set(output, (outputs.get(output) ?? 0) + 1)
    failures.set(key, outputs)
  }
  return [...failures.values()].some(outputs => [...outputs.values()].some(count => count >= threshold))
}
