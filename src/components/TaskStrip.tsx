import { ActivityButton } from './ToolActivity'
import type { CallCounts } from '../utils/tool-activity'
import type { AgentTask } from '../../electron/task-state'
import { taskReasonLabel } from '../utils/task-presentation'

export function TaskStrip({ task, error, busy, language, awaitingApproval, onDetails, onChat, onCancel, onResult, onActivity, counts, onFiles }: {
  task: AgentTask | null; error: string; busy: boolean; language: 'ru' | 'en'; awaitingApproval: boolean
  onResult?: () => void; onActivity?: () => void; counts?: CallCounts; onFiles?: () => void
  onDetails: () => void; onChat: () => void; onCancel: () => void
}) {
  const ru = language === 'ru'
  const statuses = ru
    ? { running: 'В работе', awaiting_input: 'Нужно ваше решение', blocked: 'Есть препятствие', completed: 'Ответ готов', canceled: 'Остановлено', failed: 'Ошибка выполнения', iteration_limit: 'Достигнут лимит шагов' }
    : { running: 'Working', awaiting_input: 'Needs your input', blocked: 'Blocked', completed: 'Response ready', canceled: 'Stopped', failed: 'Execution failed', iteration_limit: 'Step limit reached' }
  const phases = ru ? { understanding: 'Разбираюсь в задаче', gathering: 'Собираю данные', executing: 'Выполняю действия', verifying: 'Проверяю результат' }
    : { understanding: 'Understanding the task', gathering: 'Gathering information', executing: 'Taking actions', verifying: 'Checking the result' }
  const candidate = task?.title || task?.objective.split('\n')[0] || (ru ? 'Новая задача' : 'New task')
  const title = ru && /[a-z]/i.test(candidate) && !/[\u0400-\u04ff]/u.test(candidate) ? 'Текущая задача' : candidate
  const experiment = task?.experiments?.find(e => e.status === 'running')
  const label = awaitingApproval ? (ru ? 'Ожидает одобрения' : 'Awaiting approval') : busy ? (task?.status === 'awaiting_input' ? statuses.awaiting_input : task?.status === 'running' ? phases[task.phase] : statuses.running)
    : task ? (task.status === 'running' ? (ru ? 'Выполнение не активно' : 'Execution is inactive') : statuses[task.status]) : (ru ? 'Опишите задачу в диалоге' : 'Describe a task in the conversation')
  return <section aria-label={ru ? 'Текущая задача' : 'Current task'} className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-zinc-800 bg-zinc-900/70 px-4 py-3 text-sm text-zinc-200">
    <div className="min-w-0 flex-1 basis-52"><p className="truncate font-medium" title={title}>{title}</p><p role="status" className={awaitingApproval || error ? 'text-amber-200' : 'text-zinc-400'}>{error ? (ru ? 'Не удалось обновить состояние — показаны последние данные' : 'Could not refresh state — showing the last snapshot') : label}</p></div>
    {onResult && <button type="button" className="rounded border border-zinc-700 px-3 py-1.5 hover:bg-zinc-800" onClick={onResult}>{ru ? 'Результат' : 'Result'}</button>}
    {onActivity && <ActivityButton ru={ru} counts={counts} onClick={onActivity} />}
    {onFiles && <button type="button" className="rounded px-2 py-1.5 text-zinc-400 hover:bg-zinc-800" onClick={onFiles}>{ru ? 'Файлы' : 'Files'}</button>}
    {task && !onResult && <button type="button" className="rounded border border-zinc-700 px-3 py-1.5 hover:bg-zinc-800" onClick={onDetails}>{ru ? 'План и проверки' : 'Plan and checks'}</button>}
    {awaitingApproval && <button type="button" className="rounded border border-amber-700 px-3 py-1.5 text-amber-200 hover:bg-zinc-800" onClick={onChat}>{awaitingApproval ? (ru ? 'К одобрению' : 'Review approval') : (ru ? 'К диалогу' : 'Conversation')}</button>}
    {busy && <button type="button" className="rounded border border-zinc-700 px-3 py-1.5 text-red-300 hover:bg-zinc-800" onClick={onCancel}>{ru ? 'Остановить' : 'Stop'}</button>}
    {task && !busy && task.status !== 'completed' && taskReasonLabel(task, language) && <p className="w-full text-xs text-zinc-400">{taskReasonLabel(task, language)}</p>}
    {experiment && <p className="w-full truncate text-xs text-blue-300" title={experiment.hypothesis}>{busy ? (ru ? 'Проверяет гипотезу: ' : 'Testing: ') : (ru ? 'Незавершённый эксперимент: ' : 'Unfinished experiment: ')}{experiment.hypothesis}</p>}
  </section>
}
