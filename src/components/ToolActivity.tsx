import { useId, useState } from 'react'
import { callState, countCalls, type ActivityBatch, type CallCounts } from '../utils/tool-activity'
import { toolTitle } from '../utils/tool-presentation'
import { ToolCallBlock } from './ToolCallBlock'

function description(c: CallCounts, ru: boolean) {
  return ru
    ? `Вызовов — ${c.total}, успешно — ${c.ok}, в работе — ${c.running}, ошибок — ${c.failed}, прервано — ${c.interrupted}, восстановлено — ${c.recovered}, пропущено — ${c.skipped}`
    : `Calls ${c.total}, succeeded ${c.ok}, running ${c.running}, failed ${c.failed}, interrupted ${c.interrupted}, recovered ${c.recovered}, skipped ${c.skipped}`
}

export function ActivityButton({ counts, ru, onClick, editor }: {
  counts?: CallCounts; ru: boolean; onClick: () => void; editor?: boolean
}) {
  const label = ru ? 'Ход работы' : 'Activity'
  const title = counts?.total ? label + ' · ' + description(counts, ru) : label
  return <button type="button" aria-label={title} title={title} onClick={onClick}
    style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    className={`inline-flex shrink-0 items-center gap-2 rounded text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 ${editor ? 'px-3 py-1 text-[11px]' : 'px-2 py-1.5'}`}>
    {label}
    {!!counts?.total && <span aria-hidden="true" className="inline-flex items-center gap-1.5 rounded-md bg-zinc-800 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-zinc-200">
      {counts.total}
      {!!counts.running && <span className="text-sky-300">● {counts.running}</span>}
      {!!counts.failed && <span className="border-l border-zinc-600 pl-1.5 text-rose-300">{ru ? 'Ошибок' : 'Failed'} {counts.failed}</span>}
      {!!counts.recovered && <span className="text-cyan-300">↻ {counts.recovered}</span>}
      {!!counts.skipped && <span className="text-zinc-400">↷ {counts.skipped}</span>}
      {!!counts.interrupted && <span className="text-amber-300">Ⅱ {counts.interrupted}</span>}
    </span>}
  </button>
}

export function ToolActivity({ batch, busy, language, externalLinksEnabled, onOpenLink }: {
  batch: ActivityBatch; busy: boolean; language: 'ru'|'en'; externalLinksEnabled?: boolean; onOpenLink?: (url:string)=>void
}) {
  const [open, setOpen] = useState(false)
  const [errorsOnly, setErrorsOnly] = useState(false)
  const id = useId(), ru = language === 'ru'
  const c = countCalls(batch.calls,busy)
  const active = batch.calls.find(t=>callState(t,busy)==='running')
  const filtered = errorsOnly && !!c.failed
  const label = active ? toolTitle(active.name,active.args,language) : ru ? 'Вызовы инструментов' : 'Tool calls'
  return <div className="min-w-0 text-xs">
    <button type="button" aria-expanded={open} aria-controls={id} aria-label={label + ' · ' + description(c,ru)}
      onClick={()=>setOpen(!open)}
      className="flex max-w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-left text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 focus-visible:outline-sky-500">
      <svg aria-hidden="true" viewBox="0 0 16 16" className={`h-3 w-3 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" strokeWidth="1.7"><path d="m6 3 5 5-5 5"/></svg>
      <span className="max-w-64 truncate font-medium text-zinc-300">{label}</span>
      <span className="inline-flex flex-wrap items-center gap-2.5 tabular-nums" aria-hidden="true" title={description(c,ru)}>
        <span className="border-l border-zinc-700 pl-3">{ru?'Всего':'Total'} {c.total}</span>
        {!!c.running && <span className="text-sky-300">● {c.running}</span>}
        <span className="text-emerald-400">✓ {c.ok}</span>
        <span className={c.failed?'text-rose-300':'text-zinc-500'}>× {c.failed}</span>
        {!!c.recovered && <span className="text-cyan-300">↻ {c.recovered}</span>}
        {!!c.skipped && <span>↷ {c.skipped}</span>}
        {!!c.interrupted && <span className="text-amber-300">Ⅱ {c.interrupted}</span>}
      </span>
    </button>
    {open && <div id={id} className="mt-2 rounded-lg border border-zinc-800 bg-zinc-900/30 p-2">
      {!!c.failed && <button type="button" aria-pressed={filtered} onClick={()=>setErrorsOnly(!filtered)}
        className="mb-1 rounded px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/10 aria-pressed:bg-rose-500/15">
        {filtered ? (ru?'Показать все':'Show all') : (ru?'Только ошибки':'Errors only') + ' · ' + c.failed}
      </button>}
      <div style={{ maxHeight: 'clamp(5rem, calc(100cqh - 10rem), 20rem)' }} className="space-y-1 overflow-y-auto overscroll-contain">
        {batch.entries.map(entry=>{
          if ('note' in entry) return filtered ? null : <p key={entry.id} className="px-3 py-1 text-[11px] text-zinc-500">{entry.note}</p>
          const state = callState(entry.tool,busy)
          if (filtered && state !== 'failed') return null
          return <ToolCallBlock key={entry.id} {...entry.tool} interrupted={state==='interrupted'} appLanguage={language}
            externalLinksEnabled={externalLinksEnabled} onOpenLink={onOpenLink}/>
        })}
      </div>
    </div>}
  </div>
}
