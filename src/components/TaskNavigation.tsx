import { useEffect, useState } from 'react'
import type { SessionInfo } from '../../electron/agent'
import type { AgentTask } from '../../electron/task-state'

type RunningTask = { workspace: string; sessionId: string; needsApproval?: boolean }
interface Props {
  workspace: string; sessions: SessionInfo[]; activeSessionId: string | null
  running: RunningTask[]; task: AgentTask | null; language: 'ru' | 'en'; busy: boolean
  onWorkspace: (path: string) => void; onSwitch: (id: string) => void; onNew: () => void
  onRunning: (task: RunningTask) => void; onResearch: () => void; onLibrary: () => void
  onFiles: () => void; onRules: () => void; onCollapse: () => void; onDelete: (id: string) => void
}
const name = (path: string) => path.split(/[/\\]/).filter(Boolean).pop() || path
export function TaskNavigation(p: Props) {
  const ru = p.language === 'ru'
  const [recents, setRecents] = useState<string[]>([]), [query, setQuery] = useState(''), [error, setError] = useState('')
  useEffect(() => {
    let stale = false
    setQuery(''); setError('')
    void window.api?.getRecentWorkspaces?.().then(paths => { if (!stale) setRecents(paths) }).catch(() => {})
    return () => { stale = true }
  }, [p.workspace])
  const pick = async () => {
    try { const folder = await window.api.pickDirectory(); if (folder?.trim()) p.onWorkspace(folder.trim()) }
    catch (e: any) { setError(e.message ?? String(e)) }
  }
  const sessions = [...p.sessions].filter(s => s.title.toLowerCase().includes(query.toLowerCase())).sort((a,b) => b.updatedAt-a.updatedAt)
  const otherRuns = p.running.filter(r => r.workspace !== p.workspace)
  const status = (s: SessionInfo) => {
    const running = p.running.find(r => r.workspace === p.workspace && r.sessionId === s.id)
    if (running?.needsApproval) return ru ? 'Нужно решение' : 'Needs input'
    if (running || (s.id === p.activeSessionId && p.busy)) return ru ? 'В работе' : 'Working'
    const savedStatus = s.id === p.activeSessionId && p.task ? p.task.status : s.taskStatus
    if (savedStatus === 'running') return ru ? 'Сохранённое состояние' : 'Saved state'
    if (savedStatus) return (ru ? {completed:'Ответ готов',blocked:'Есть препятствие',awaiting_input:'Нужно решение',canceled:'Остановлено',failed:'Ошибка',iteration_limit:'Лимит шагов'} : {completed:'Response ready',blocked:'Blocked',awaiting_input:'Needs input',canceled:'Stopped',failed:'Failed',iteration_limit:'Step limit'})[savedStatus]
    return s.messageCount ? (ru ? 'Сохранённая задача' : 'Saved task') : (ru ? 'Ждёт постановки' : 'Ready for a prompt')

  }
  return <aside aria-label={ru ? 'Проекты и задачи' : 'Projects and tasks'} className="flex h-full flex-col border-r border-zinc-800 bg-[#0c1016] text-zinc-300">
    <div className="shrink-0 border-b border-zinc-800 px-3 py-4">
      <div className="mb-3 flex items-center justify-between"><span className="text-[10px] font-medium uppercase tracking-[0.16em] text-zinc-500">{ru ? 'Рабочее пространство' : 'Workspace'}</span><button type="button" aria-label={ru ? 'Свернуть задачи' : 'Collapse tasks'} onClick={p.onCollapse} className="rounded px-2 text-zinc-500 hover:bg-zinc-800">‹</button></div>
      <select aria-label={ru ? 'Текущий проект' : 'Current project'} value={p.workspace} onChange={e => p.onWorkspace(e.target.value)} className="mb-2 w-full min-w-0 rounded-lg border border-zinc-800 bg-zinc-950 px-2 py-2 text-sm" title={p.workspace}>
        {!p.workspace && <option value="">{ru ? 'Выберите проект' : 'Choose a project'}</option>}
        {[...new Set([p.workspace,...recents])].filter(Boolean).map(path => <option key={path} value={path}>{name(path)}</option>)}
      </select>
      <button type="button" onClick={() => void pick()} className="mb-3 text-xs text-zinc-500 hover:text-zinc-200">{ru ? 'Открыть другую папку…' : 'Open another folder…'}</button>
      <button type="button" disabled={!p.workspace} onClick={p.onNew} className="w-full rounded-lg bg-blue-600 px-3 py-2 text-left text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-40">+ {ru ? 'Новая задача' : 'New task'}</button>
      {error && <p role="alert" className="mt-2 text-xs text-amber-300">{error}</p>}
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto p-3">
      <label className="mb-4 block"><span className="sr-only">{ru ? 'Найти задачу' : 'Find a task'}</span><input value={query} onChange={e => setQuery(e.target.value)} placeholder={ru ? 'Найти задачу…' : 'Find a task…'} className="w-full rounded-md border border-zinc-800 bg-transparent px-2 py-2 text-xs placeholder-zinc-600" /></label>
      <p className="mb-2 px-2 text-[10px] uppercase tracking-wider text-zinc-500">{ru ? 'Задачи проекта' : 'Project tasks'}</p>
      <div className="space-y-1">{sessions.map(s => {
        const running = (s.id === p.activeSessionId && p.busy) || p.running.some(r => r.workspace === p.workspace && r.sessionId === s.id)
        return <div key={s.id} className={`group flex items-center rounded-lg ${s.id === p.activeSessionId ? 'bg-zinc-800/80' : 'hover:bg-zinc-900'}`}>
          <button type="button" aria-current={s.id === p.activeSessionId ? 'page' : undefined} onClick={() => p.onSwitch(s.id)} className="min-w-0 flex-1 px-3 py-3 text-left" title={s.title}>
            <span className="block truncate text-[13px] text-zinc-200">{s.title || (ru ? 'Новая задача' : 'New task')}</span>
            <span className={`mt-1 flex items-center gap-1.5 text-[10px] ${running ? 'text-blue-300' : 'text-zinc-500'}`}><span aria-hidden className={`h-1 w-1 rounded-full ${running ? 'bg-blue-400' : 'bg-zinc-600'}`} />{status(s)}</span>
          </button>
          {!running && <button type="button" aria-label={(ru ? 'Удалить задачу: ' : 'Delete task: ') + s.title} onClick={() => { if (window.confirm(ru ? 'Удалить историю этой задачи?' : 'Delete this task history?')) p.onDelete(s.id) }} className="mr-1 rounded px-2 py-1 text-xs text-zinc-600 opacity-0 hover:text-red-300 group-hover:opacity-100 focus:opacity-100">×</button>}
        </div>
      })}</div>
      {!sessions.length && <p className="px-2 py-3 text-xs leading-relaxed text-zinc-500">{query ? (ru ? 'Задачи не найдены.' : 'No matching tasks.') : (ru ? 'Начните задачу — её диалог и результаты останутся здесь.' : 'Start a task. Its conversation and results will stay here.')}</p>}
      {otherRuns.length > 0 && <div className="mt-6 border-t border-zinc-800 pt-4"><p className="mb-2 text-[10px] uppercase tracking-wider text-zinc-500">{ru ? 'Другие проекты в работе' : 'Other running projects'}</p>{otherRuns.map(r => <button key={JSON.stringify([r.workspace,r.sessionId])} type="button" onClick={() => p.onRunning(r)} title={r.workspace} className="mb-1 w-full truncate rounded px-2 py-2 text-left text-xs text-blue-300 hover:bg-zinc-900">{name(r.workspace)} · {r.needsApproval ? (ru ? 'нужно решение' : 'needs input') : (ru ? 'в работе' : 'working')}</button>)}</div>}
    </div>
    <div className="shrink-0 space-y-1 border-t border-zinc-800 p-3 text-xs">
      <button type="button" disabled={!p.workspace} onClick={p.onFiles} className="w-full rounded px-2 py-2 text-left hover:bg-zinc-800 disabled:opacity-40">{ru ? 'Файлы проекта' : 'Project files'} <span className="float-right text-zinc-600">↗</span></button>
      <button type="button" disabled={!p.workspace} onClick={p.onRules} className="w-full rounded px-2 py-2 text-left hover:bg-zinc-800 disabled:opacity-40">{ru ? 'Правила проекта' : 'Project rules'}</button>
      <div className="flex gap-2 pt-2"><button type="button" disabled={!p.workspace || p.busy} onClick={p.onResearch} className="flex-1 rounded border border-zinc-800 px-2 py-2 disabled:opacity-40 hover:bg-zinc-800">{ru ? 'Исследование…' : 'Research…'}</button><button type="button" disabled={!p.workspace} onClick={p.onLibrary} className="flex-1 rounded border border-zinc-800 px-2 py-2 disabled:opacity-40 hover:bg-zinc-800">{ru ? 'Библиотека' : 'Library'}</button></div>
    </div>
  </aside>
}
