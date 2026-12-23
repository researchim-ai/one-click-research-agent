import type { PlanCheckpoint } from '../../electron/types'

interface Props {
  items: PlanCheckpoint['items']
  ru: boolean
  onApprove?: () => void
  onEdit: () => void
  disabled: boolean
}

export function ResearchPlanCard({ items, ru, onApprove, onEdit, disabled }: Props) {
  const count = items.length
  const plural = new Intl.PluralRules(ru ? 'ru' : 'en').select(count)
  const noun = ru ? (plural === 'one' ? 'вопрос' : plural === 'few' ? 'вопроса' : 'вопросов') : count === 1 ? 'question' : 'questions'
  const title = ru ? 'План исследования' : 'Research plan'
  return (
    <section aria-label={title} className="mt-3 overflow-hidden rounded-xl border border-zinc-700/70 bg-zinc-900/50">
      <header className="flex flex-wrap items-center justify-between gap-2 bg-blue-400/5 px-4 py-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <svg aria-hidden="true" className="text-blue-400" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="m3 6 2 2 4-5M12 6h9M3 13l2 2 4-5m3 3h9M4 20h3m5 0h9"/>
          </svg>
          {title}
        </h3>
        <span className="text-xs text-zinc-400">{count} {noun}</span>
      </header>
      <ol className="divide-y divide-zinc-800 border-t border-zinc-800 px-4">
        {items.map((item, index) => (
          <li key={index} style={{ paddingLeft: Math.min(item.level, 3) * 12 }} className="flex items-start gap-3 py-3 text-sm leading-relaxed text-zinc-200">
            <span className={`min-w-8 max-w-20 shrink-0 rounded-md px-1.5 text-center font-mono text-xs font-medium leading-6 [overflow-wrap:anywhere] ${item.done ? 'bg-emerald-400/10 text-emerald-300' : 'bg-blue-400/10 text-blue-300'}`}>
              {item.id.startsWith('item-') ? index + 1 : item.id}
            </span>
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.text}</span>
            {item.done && <span role="img" aria-label={ru ? 'Выполнено' : 'Completed'} className="text-emerald-400">✓</span>}
          </li>
        ))}
      </ol>
      {onApprove && (
        <footer className="flex flex-wrap items-center gap-2 border-t border-zinc-800 px-4 py-3 text-[13px] font-medium">
          <button type="button" disabled={disabled} onClick={onApprove} className="grow cursor-pointer rounded-lg bg-blue-600 px-3 py-2 text-white hover:bg-blue-500 disabled:opacity-50 sm:grow-0">
            {ru ? 'Утвердить план' : 'Approve plan'}
          </button>
          <button type="button" disabled={disabled} onClick={onEdit} className="grow cursor-pointer rounded-lg border border-zinc-700 px-3 py-2 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 sm:grow-0">
            {ru ? 'Внести правки' : 'Suggest changes'}
          </button>
        </footer>
      )}
    </section>
  )
}
