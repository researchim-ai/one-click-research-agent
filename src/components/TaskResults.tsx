import { useEffect, useState } from 'react'
import type { AgentTask } from '../../electron/task-state'
interface Props {
  workspace: string; sessionId: string | null; outputDir: string | null; task: AgentTask | null; busy: boolean; language: 'ru' | 'en'
  onOpenFile: (path: string) => void; onOverview: () => void; onChecks: () => void; onChanges: () => void
}
interface Snapshot { partialReport?: boolean; report?: string; selected: number; read: number; limited: boolean; changes: number; gitKnown: boolean }
const empty: Snapshot = {selected:0,read:0,limited:false,changes:0,gitKnown:false}
export function TaskResults(p: Props) {
  const ru = p.language === 'ru'
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  useEffect(() => {
    let stale = false, pending = false
    setSnapshot(null)
    if (!p.workspace || !p.sessionId) return
    const refresh = async () => {
      if (pending) return
      pending = true
      try {
        if (p.outputDir && window.api?.getResearchDashboard) {
          const data = await window.api.getResearchDashboard(p.workspace, p.outputDir)
          if (!stale) setSnapshot({...empty, partialReport:data?.run?.partialReport, report:data?.run?.reportReady || data?.run?.partialReport ? data.run.reportPath : undefined,
            selected:data?.corpus?.selected ?? 0,read:data?.corpus?.selectedRead ?? 0,
            limited:Boolean(data?.quality?.blockers?.length || data?.run?.gates?.some((g: any) => g.failing || g.downgraded))})
        } else if (window.api?.getGitStatus) {
          const git = await window.api.getGitStatus(p.workspace)
          if (!stale) setSnapshot({...empty,changes:git.files.length,gitKnown:git.isRepo})
        }
      } catch { if (!stale) setSnapshot(null) }
      finally { pending = false }
    }
    void refresh(); const timer = window.setInterval(refresh,5000)
    return () => { stale = true; window.clearInterval(timer) }
  }, [p.workspace,p.sessionId,p.outputDir,p.busy])
  const files = [...new Set(p.task?.checks.filter(c => c.passed && c.check.path).map(c => c.check.path!) ?? [])]
  if (!p.outputDir && !p.task && !snapshot?.changes) return null
  const checks = p.task?.checks ?? []
  const open = (path: string) => p.onOpenFile(/^(?:[a-z]:[/\\]|[/\\])/i.test(path) ? path : p.workspace.replace(/[/\\]+$/, '') + (p.workspace.includes('\\') ? '\\' : '/') + path.replace(/[/\\]/g,p.workspace.includes('\\') ? '\\' : '/'))
  return <section aria-label={ru ? 'Результаты задачи' : 'Task results'} className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4 text-sm">
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium text-zinc-200">{p.outputDir ? (snapshot?.report ? (ru ? 'Отчёт и материалы' : 'Report and materials') : (ru ? 'Материалы исследования' : 'Research materials')) : (ru ? 'Результаты и проверка' : 'Results and verification')}</h3>{p.busy && <span className="text-xs text-zinc-500">{ru ? 'Работа продолжается' : 'Work in progress'}</span>}</div>
    {p.outputDir && snapshot && <p className="mb-3 text-xs text-zinc-400">{ru ? `Источников отобрано: ${snapshot.selected} · Прочитано: ${snapshot.read}` : `Selected sources: ${snapshot.selected} · Read: ${snapshot.read}`}{snapshot.limited ? (ru ? ' · Есть ограничения' : ' · Has limitations') : ''}</p>}
    {!p.outputDir && checks.length > 0 && <p className="mb-3 text-xs text-zinc-400">{ru ? 'Пройдено автоматических проверок: ' : 'Automated checks passed: '}{checks.filter(c => c.passed).length}/{checks.length}</p>}
    {p.task?.completion === 'unverified' && <p className="mb-3 text-xs text-amber-200">{ru ? 'Результат не подтверждён объявленными проверками.' : 'The result has no declared acceptance verification.'}</p>}
    <div className="flex flex-wrap gap-2 text-xs">
      {snapshot?.report && <button type="button" className="rounded-md bg-blue-600 px-3 py-2 text-white hover:bg-blue-500" onClick={() => open(snapshot?.report!)}>{snapshot.partialReport ? (ru ? 'Предварительный отчёт' : 'Preliminary report') : (ru ? 'Открыть отчёт' : 'Open report')}</button>}
      {p.outputDir && <button type="button" className="rounded-md border border-zinc-700 px-3 py-2 text-zinc-300 hover:bg-zinc-800" onClick={p.onOverview}>{ru ? 'Источники и ограничения' : 'Sources and limitations'}</button>}
      {!p.outputDir && snapshot?.gitKnown && (snapshot?.changes ?? 0) > 0 && <button type="button" className="rounded-md border border-zinc-700 px-3 py-2 text-zinc-300 hover:bg-zinc-800" onClick={p.onChanges}>{ru ? `Изменения проекта · ${snapshot?.changes}` : `Project changes · ${snapshot?.changes}`}</button>}
      {p.task && <button type="button" className="rounded-md border border-zinc-700 px-3 py-2 text-zinc-300 hover:bg-zinc-800" onClick={p.onChecks}>{ru ? 'Посмотреть проверки' : 'Inspect checks'}</button>}
      {!!p.task?.experiments?.length && <button type="button" className="rounded-md border border-zinc-700 px-3 py-2 text-zinc-300 hover:bg-zinc-800" onClick={p.onChecks}>{ru ? 'Гипотезы и эксперименты' : 'Hypotheses and experiments'} · {p.task.experiments.length}</button>}
      {files.map(file => <button key={file} type="button" className="max-w-full truncate rounded-md border border-zinc-800 px-3 py-2 text-blue-300 hover:bg-zinc-800" onClick={() => open(file)} title={file}>{file}</button>)}
    </div>
    {!p.outputDir && (snapshot?.changes ?? 0) > 0 && <p className="mt-3 text-[11px] text-zinc-500">{ru ? 'Список включает все изменения проекта относительно Git, в том числе сделанные ранее.' : 'Includes all project changes against Git, including earlier edits.'}</p>}
  </section>
}
