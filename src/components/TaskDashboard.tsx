import { taskCheckLabel, taskReasonLabel } from '../utils/task-presentation'
import { useState } from 'react'
import type { AgentTask } from '../../electron/task-state'
import { TaskExperiments } from './TaskExperiments'

export function TaskDashboard({ task, error, busy, language, onSend, onResearch, workspace, onOpenFile, onCompose }: {
  task: AgentTask | null; error: string; busy: boolean; language: 'ru' | 'en'; workspace: string; onOpenFile: (path: string) => void
  onSend: (text: string) => void | boolean | Promise<void | boolean>; onResearch: () => void
  onCompose: (text?: string) => void
}) {
  const artifactPaths = [...new Set(task?.checks.filter(c => c.passed && c.check.path).map(c => c.check.path!) ?? [])]
  const originalTitle = task?.objective.split('\n')[0] ?? ''
  const candidateTitle = task?.title || originalTitle
  const title = language === 'ru' && /[a-zA-Z]/.test(candidateTitle) && !/[\u0400-\u04ff]/u.test(candidateTitle) ? 'Текущая задача' : candidateTitle
  const reason = task ? taskReasonLabel(task, language) : ''
  const shortTitle = title.length > 160 ? title.slice(0, 157) + '…' : title
  const ru = language === 'ru'
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const submit = async (text: string) => {
    if (!text.trim() || busy || sending) return
    setSending(true); setSendError('')
    try { await onSend(text.trim()) }
    catch (e: any) { setSendError(e.message ?? String(e)) }
    finally { setSending(false) }
  }
  const statusLabels = ru ? { running: 'В работе', awaiting_input: 'Нужно уточнение или одобрение', blocked: 'Есть препятствие', completed: 'Ответ готов', canceled: 'Остановлено', failed: 'Ошибка', iteration_limit: 'Достигнут лимит шагов' }
    : { running: 'Working', awaiting_input: 'Needs your input', blocked: 'Blocked', completed: 'Response ready', canceled: 'Stopped', failed: 'Failed', iteration_limit: 'Step limit reached' }
  const phaseLabels = ru ? { understanding: 'Разбираюсь в задаче', gathering: 'Собираю данные', executing: 'Выполняю', verifying: 'Проверяю' }
    : { understanding: 'Understanding', gathering: 'Gathering data', executing: 'Executing', verifying: 'Verifying' }
  return <main className="flex-1 overflow-y-auto p-6 text-zinc-200">
    <div className="mx-auto max-w-3xl space-y-6">
      <header className="space-y-2">
        <p className="text-xs text-zinc-400">{ru ? 'Локальный агент · задачи, данные, исследования' : 'Local agent · tasks, data, research'}</p>
        <h1 className="text-2xl font-semibold">{task ? shortTitle : ru ? 'Какую задачу нужно решить?' : 'What would you like to accomplish?'}</h1>
        {task && (task.objective !== shortTitle) && <details className="text-sm text-zinc-400"><summary className="cursor-pointer">{ru ? 'Полная постановка задачи' : 'Full task request'}</summary><p className="mt-2 whitespace-pre-wrap break-words">{task.objective}</p></details>}
        {!task && <p className="text-sm text-zinc-400">{ru ? 'Проанализировать документы, разобраться в проекте, собрать данные, исправить проблему или подготовить результат.' : 'Analyze documents, explore a project, gather data, fix a problem, or prepare a deliverable.'}</p>}
      </header>
      {error && <p role="alert" className="rounded border border-amber-700 p-3 text-sm text-amber-200">{ru ? 'Не удалось обновить состояние. Показаны последние доступные данные: ' : 'Could not refresh state. Showing the last available snapshot: '}{error}</p>}
      {task && <section aria-label={ru ? 'Состояние задачи' : 'Task state'} className="space-y-4 rounded-lg border border-zinc-700 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm"><strong>{statusLabels[task.status]}</strong><span className="text-zinc-400">{task.status === 'running' ? phaseLabels[task.phase] : new Date(task.updatedAt).toLocaleString(ru ? 'ru-RU' : 'en-US')}</span></div>
        {reason && <p className={`whitespace-pre-wrap text-sm ${task.status === 'blocked' || task.status === 'awaiting_input' ? 'text-amber-200' : 'text-zinc-400'}`}>{reason}</p>}
        {task.reportTrial?.budget && <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-400">
          <span>{ru ? 'Попытки' : 'Attempts'} {task.experiments?.length ?? 0}/{task.reportTrial.budget.attempts}</span>
          <span>{ru ? 'Запуски команд' : 'Command runs'} {task.reportTrial.budget.used}/{task.reportTrial.budget.launches}</span>
          <span>{ru ? 'Лимит времени' : 'Time limit'} {task.reportTrial.budget.minutes} {ru ? 'мин' : 'min'}</span>
        </div>}
        <TaskExperiments experiments={task.experiments ?? []} language={language} />
        {!!task.steps.length && <div><h2 className="mb-2 text-sm font-medium">{ru ? 'План работы' : 'Work plan'}</h2><ol className="space-y-2 text-sm">{task.steps.map(step => <li key={step.id} className="flex gap-2"><span aria-hidden>{step.status === 'done' ? '✓' : step.status === 'doing' ? '→' : '○'}</span><span>{step.title}<span className="ml-2 text-xs text-zinc-500">{step.status === 'done' ? (ru ? 'выполнено по плану' : 'reported done') : ''}</span></span></li>)}</ol></div>}
        {!!task.criteria.length && <div><h2 className="mb-2 text-sm font-medium">{ru ? 'Критерии результата' : 'Acceptance criteria'}</h2><ul className="space-y-2 text-sm">{task.criteria.map(criterion => {
          const checks = task.checks.filter(c => c.check.criterion_id === criterion.id)
          const passed = checks.length > 0 && checks.every(c => c.passed)
          return <li key={criterion.id}><div>{criterion.title} <span className={passed ? 'text-emerald-400' : 'text-amber-300'}>{passed ? (ru ? '· проверено' : '· checked') : (ru ? '· требует проверки' : '· needs checking')}</span></div>{checks.map((check,i) => <p key={i} className="mt-1 break-words text-xs text-zinc-400">{taskCheckLabel(check, language)}</p>)}</li>
        })}</ul><p className="mt-3 text-xs text-zinc-400">{ru ? 'Это проверки файлов и наблюдаемых результатов инструментов. Они не гарантируют истинность всех выводов.' : 'These check files and observed tool results, not the truth of every conclusion.'}</p></div>}
        {!!task.projectGates?.length && <div><h2 className="mb-2 text-sm font-medium">{ru ? 'Обязательные проверки проекта' : 'Mandatory project gates'}</h2><ul className="space-y-2 text-sm">{task.projectGates.map(g => <li key={g.id}><span className={g.result.passed ? 'text-emerald-400' : 'text-amber-300'}>{g.result.passed ? '✓ ' : '○ '}</span>{g.title}<p className="text-xs text-zinc-400">{taskCheckLabel(g.result, language)}</p></li>)}</ul></div>}
        {!!task.checkHistory?.length && <details className="text-xs text-zinc-400"><summary className="cursor-pointer">{ru ? 'Заменённые способы проверки' : 'Replaced verification methods'} · {task.checkHistory.length}</summary><ul className="mt-2 space-y-3">{task.checkHistory.map((entry,i)=><li key={i}><p>{taskCheckLabel(entry.result,language)}</p><p className="mt-1 whitespace-pre-wrap break-words">{entry.reason}</p></li>)}</ul></details>}
        {artifactPaths.length > 0 && <div className="space-y-2"><h2 className="text-sm font-medium">{ru ? 'Проверенные файлы' : 'Checked files'}</h2><div className="flex flex-wrap gap-2">{artifactPaths.map(file => <button key={file} type="button" className="rounded border border-zinc-700 px-3 py-1 text-sm text-blue-300" onClick={() => onOpenFile(workspace.replace(/[/\\]+$/, '') + (workspace.includes('\\') ? '\\' : '/') + file)}>{file}</button>)}</div></div>}
        {task.completion === 'unverified' && <p className="text-sm text-amber-200">{ru ? 'Действия выполнены без объявленных проверок результата.' : 'Actions were performed without declared acceptance checks.'}</p>}
        {task.status !== 'running' && task.status !== 'completed' && <button type="button" disabled={busy || sending} onClick={() => void submit(ru ? 'Продолжи текущую задачу. Проверь сохранённое состояние и устрани оставшиеся препятствия, если это возможно.' : 'Continue the current task. Inspect saved state and address the remaining blockers where possible.')} className="rounded bg-blue-600 px-4 py-2 text-sm disabled:opacity-40">{ru ? 'Продолжить задачу' : 'Continue task'}</button>}
      </section>}
      <div className="space-y-3">
        <div className="flex flex-wrap gap-3"><button type="button" onClick={() => onCompose()} className="rounded bg-blue-600 px-4 py-2 text-sm">{ru ? 'Обсудить задачу в диалоге' : 'Discuss the task'}</button><button type="button" disabled={busy || sending} onClick={onResearch} className="rounded border border-zinc-700 px-4 py-2 text-sm disabled:opacity-40">{ru ? 'Исследование с протоколом…' : 'Research with protocol…'}</button></div>
        {sendError && <p role="alert" className="text-sm text-red-300">{sendError}</p>}
      </div>
      {!task && <div className="flex flex-wrap gap-2">{(ru ? ['Изучи проблему, проверь варианты решения и реализуй лучший по результатам экспериментов','Разберись в структуре проекта и найди проблемы','Сравни документы и выдели противоречия'] : ['Investigate the problem, test possible solutions and implement the best supported option','Explore the project and identify problems','Compare documents and identify contradictions']).map(text => <button key={text} onClick={() => onCompose(text)} className="rounded border border-zinc-800 px-3 py-2 text-left text-sm text-zinc-400 hover:text-zinc-200">{text}</button>)}</div>}
    </div>
  </main>
}
