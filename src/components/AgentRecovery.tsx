import { useEffect, useState } from 'react'
import type { JournalAction } from '../../electron/durable-run'

export function AgentRecovery({ workspace, sessionId, busy, language }: {
  workspace: string; sessionId?: string | null; busy: boolean; language: 'ru' | 'en'
}) {
  const [actions, setActions] = useState<JournalAction[]>([])
  const [explanation, setExplanation] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const ru = language === 'ru'
  useEffect(() => {
    let stale = false
    setActions([]); setError('')
    if (!busy && workspace && sessionId) window.api.getAgentRecovery(workspace, sessionId).then(state => {
      if (!stale) setActions(state.canReview === false ? [] : state.active?.actions.filter(a => a.status === 'running' && !a.retrySafe) ?? [])
    }).catch(e => { if (!stale) setError(e.message) })
    return () => { stale = true }
  }, [workspace, sessionId, busy])
  const resolve = async (action: JournalAction, status: 'completed' | 'not_executed') => {
    if (!sessionId) return
    setSaving(true); setError('')
    try {
      await window.api.resolveAgentAction(workspace, sessionId, action.id, status,
        explanation.trim() || (status === 'completed'
          ? 'User checked and confirmed completion; original tool output is unavailable.'
          : 'User checked and confirmed that the action did not execute; retry is permitted.'))
      setActions(current => current.filter(a => a.id !== action.id)); setExplanation('')
    } catch (e: any) { setError(e.message) }
    finally { setSaving(false) }
  }
  if (!actions.length && !error) return null
  return <div className="mx-3 my-2 rounded border border-amber-700/50 p-3 text-xs text-zinc-300">
    {actions.length > 0 && <>
      <p className="mb-2 font-medium">{ru ? 'Проверьте прерванные действия' : 'Review interrupted actions'}</p>
      <p className="mb-2 text-zinc-400">{ru
        ? 'Исход неизвестен. Проверьте файл или результат команды перед продолжением: повтор может создать дубликат.'
        : 'The outcome is unknown. Check the file or command result before continuing; a retry may duplicate its effects.'}</p>
      <textarea className="mb-2 w-full rounded border border-zinc-700 bg-zinc-900 p-2" value={explanation}
        onChange={e => setExplanation(e.target.value)} aria-label={ru ? 'Результат проверки' : 'Review outcome'}
        placeholder={ru ? 'Что удалось проверить (необязательно)' : 'What you verified (optional)'} />
      {actions.map(action => <div key={action.id} className="mb-2">
        <p className="font-mono">{action.name}</p>
        <pre className="my-1 max-h-24 overflow-auto whitespace-pre-wrap text-[10px]">{JSON.stringify(action.args, null, 2)}</pre>
        <div className="flex flex-wrap gap-2">
          <button disabled={saving} className="rounded border border-zinc-600 px-2 py-1" onClick={() => resolve(action, 'completed')}>
            {ru ? 'Выполнено — не повторять' : 'Completed — do not repeat'}</button>
          <button disabled={saving} className="rounded border border-zinc-600 px-2 py-1" onClick={() => resolve(action, 'not_executed')}>
            {ru ? 'Не выполнялось — разрешить повтор' : 'Not executed — allow retry'}</button>
        </div>
      </div>)}
      <p className="text-zinc-400">{ru ? 'После проверки отправьте «Продолжи».' : 'After review, send “Continue”.'}</p>
    </>}
    {error && <p role="alert" className="text-red-400">{error}</p>}
  </div>
}
