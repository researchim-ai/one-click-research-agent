import { useState } from 'react'
import { experimentRequest, defaultTrialLimits, maxTrialLimits, validLimits, type TrialLimits } from '../../report-experiment'

interface Props {
  path: string
  ru: boolean
  unsaved: boolean
  start: (message:string, title:string) => Promise<boolean>
}

export function ReportExperiment({path, ru, unsaved, start}: Props) {
  const [limits,setLimits] = useState(defaultTrialLimits)
  const [focus,setFocus] = useState('')
  const [pending,setPending] = useState(false)
  const [failed,setFailed] = useState(false)
  const launch = async () => {
    if (pending || unsaved || !validLimits(limits)) return
    setPending(true)
    setFailed(false)
    try {
      const title = (ru ? 'Эксперимент · ' : 'Experiment · ') + (focus.trim() || path.replace(/\\/g,'/').split('/').at(-2))
      setFailed(!await start(experimentRequest(path,focus,ru,limits), title))
    } catch { setFailed(true) }
    finally { setPending(false) }
  }
  return <details className="mx-auto mb-4 max-w-[920px] rounded-xl border border-zinc-800 bg-zinc-900/60 text-sm">
    <summary className="cursor-pointer px-4 py-3 font-medium text-blue-300">{ru ? 'Проверить гипотезу по отчёту' : 'Test a hypothesis from this report'}</summary>
    <div className="space-y-3 px-4 pb-4">
      <p className="text-xs leading-relaxed text-zinc-400">{ru
        ? 'В отдельном чате агент найдёт пробел в исследовании, предложит критерий успеха и запустит сравнение кодом по правилам проекта. Можно оставить поле пустым.'
        : 'In a new chat the agent will identify a gap, define success and run a comparison in code under project permissions. The focus is optional.'}</p>
      <textarea className="block w-full resize-y rounded-lg border border-zinc-700 bg-zinc-950 p-3 text-zinc-200 focus:border-blue-400" rows={2} maxLength={1500}
        aria-label={ru ? 'Что проверить' : 'What to test'} value={focus} disabled={pending} onChange={e=>setFocus(e.target.value)}
        placeholder={ru ? 'Например, сравни два метода на наших данных при одинаковом лимите памяти' : 'Compare two methods on our data with the same memory budget'}/>
      <fieldset disabled={pending} className="space-y-2">
        <legend className="font-medium text-zinc-200">{ru ? 'Лимиты эксперимента' : 'Experiment limits'}</legend>
        <div className="grid grid-cols-3 gap-3">
          {(['attempts','minutes','launches'] as (keyof TrialLimits)[]).map(key=>
            <label key={key} className="min-w-0 text-xs text-zinc-400">
              {ru ? {attempts:'Попытки',minutes:'Минуты',launches:'Запуски команд'}[key] : {attempts:'Attempts',minutes:'Minutes',launches:'Command runs'}[key]}
              <input type="number" min={1} max={maxTrialLimits[key]} value={Number.isNaN(limits[key]) ? '' : limits[key]}
                onChange={e=>setLimits({...limits,[key]:e.target.valueAsNumber})}
                className="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-2 text-sm text-zinc-100 invalid:border-amber-500"/>
            </label>)}
        </div>
        <p className="text-xs leading-relaxed text-zinc-400">{ru
          ? 'После неудачи агент изменит подход и повторит проверку. Лимиты общие для всех попыток. Время включает ожидание разрешений.'
          : 'After a failed trial the agent revises its approach. Limits cover all attempts, including time waiting for approvals.'}</p>
      </fieldset>
      {unsaved && <p className="text-amber-300">{ru ? 'Сначала сохраните отчёт.' : 'Save the report first.'}</p>}
      {failed && <p role="alert" className="text-amber-300">{ru ? 'Не удалось выполнить задачу. Проверьте чат.' : 'Task failed. Check the chat.'}</p>}
      <button type="button" disabled={pending || unsaved || !validLimits(limits)} onClick={launch} className="rounded-lg bg-blue-600 px-3 py-2 text-white hover:bg-blue-500 disabled:opacity-50">
        {pending ? (ru ? 'Выполняется…' : 'Running…') : (ru ? 'Начать эксперимент' : 'Start experiment')}
      </button>
    </div>
  </details>
}
