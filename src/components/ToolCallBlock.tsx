import { useId, useState, memo } from 'react'
import { ExternalLinkText } from './ExternalLinkText'
import { toolFailed, toolTitle, toolSubject } from '../utils/tool-presentation'
import type { CommandProgress } from '../../electron/command-runner'

interface Props {
  searchDisposition?: 'skipped' | 'recovered'; name: string; args: Record<string, unknown>; result?: string; failed?: boolean; interrupted?: boolean
  progress?: CommandProgress; durationMs?: number
  approvalId?: string; approvalStatus?: 'pending' | 'approved' | 'denied'
  onApprove?: (id: string) => void; onDeny?: (id: string) => void
  externalLinksEnabled?: boolean; onOpenLink?: (url: string) => void; appLanguage?: 'ru' | 'en'
}
export const ToolCallBlock = memo(function ToolCallBlock({ name, args, result, failed, interrupted, progress, durationMs, searchDisposition,
  approvalId, approvalStatus, onApprove, onDeny, externalLinksEnabled = true, onOpenLink, appLanguage = 'ru' }: Props) {
  const [expanded, setExpanded] = useState(false), id = useId(), ru = appLanguage === 'ru'
  const error = !searchDisposition && toolFailed(result, failed), complete = result !== undefined || error, pending = approvalStatus === 'pending', denied = approvalStatus === 'denied'
  const status = searchDisposition === 'recovered' ? (ru ? 'Восстановлено · OpenAlex' : 'Recovered · OpenAlex')
    : searchDisposition === 'skipped' ? (ru ? 'Пропущено' : 'Skipped')
    : denied ? (ru ? 'Отказано' : 'Denied') : interrupted ? (ru ? 'Не завершено' : 'Incomplete')
    : pending ? (ru ? 'Нужно разрешение' : 'Approval needed') : complete ? (error ? (ru ? 'Ошибка' : 'Failed') : (ru ? 'Готово' : 'Done')) : (ru ? 'В работе' : 'Running')
  const elapsed = progress?.elapsedMs ?? durationMs
  const time = elapsed === undefined ? '' : elapsed < 1000 ? (ru ? '<1 с' : '<1 s') : elapsed < 60000 ? `${Math.floor(elapsed / 1000)} ${ru ? 'с' : 's'}` : `${Math.floor(elapsed / 60000)} ${ru ? 'мин' : 'min'}`
  const subject = toolSubject(name, args), fullArgs = JSON.stringify(args, null, 2)
  return <div className={`rounded-lg text-xs overflow-hidden ${pending ? 'ring-1 ring-amber-500/30 bg-amber-500/5' : ''}`}>
    <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(v => !v)}
      className="w-full flex items-center gap-2 px-2 py-1.5 text-left text-zinc-500 hover:bg-zinc-800/40 hover:text-zinc-300 rounded-lg cursor-pointer transition-colors">
      <span aria-hidden="true" className="text-[10px] text-zinc-600">{expanded ? '⌄' : '›'}</span>
      <span className="truncate min-w-0">{toolTitle(name, args, appLanguage)}{subject && <span className="ml-1.5 text-zinc-600">· {subject}</span>}</span>
      <span className="flex-1" />
      {time && <span className="text-[10px] tabular-nums shrink-0 text-zinc-600">{time}</span>}
      <span className={`text-[10px] shrink-0 ${error || denied ? 'text-red-400/80' : pending ? 'text-amber-300/80' : 'text-zinc-500'}`}>
        <span aria-hidden="true">{searchDisposition === 'skipped' ? '↷ ' : error || denied ? '× ' : complete && !interrupted ? '✓ ' : ''}</span>{status}
      </span>
    </button>
    {pending && approvalId && <div data-pending-approval="true" className="px-3 py-2 border-t border-amber-500/15">
      <p className="text-amber-300/80 mb-2">{ru ? 'Разрешить это действие?' : 'Allow this action?'}</p>
      {args.hostExecution === true && <p className="text-amber-200 mb-2">{ru
        ? 'Команда запустится без изоляции с правами вашего пользователя. Она может обращаться к сети и файлам за пределами проекта. Разрешение действует один раз.'
        : 'This command runs outside isolation with your user permissions. It can access the network and files outside the project. Approval applies once.'}</p>}
      <pre className="text-[11px] font-mono whitespace-pre-wrap break-all max-h-60 overflow-auto text-zinc-300 mb-2">{fullArgs}</pre>
      <div className="flex gap-2">
        <button type="button" onClick={() => onApprove?.(approvalId)} className="px-3 py-1 rounded bg-emerald-700 text-white cursor-pointer">{ru ? 'Разрешить' : 'Allow'}</button>
        <button type="button" onClick={() => onDeny?.(approvalId)} className="px-3 py-1 rounded bg-zinc-700 text-zinc-200 cursor-pointer">{ru ? 'Отклонить' : 'Deny'}</button>
      </div>
    </div>}
    {expanded && <div id={id} className="ml-3 border-l border-zinc-800 pl-3 py-2 space-y-2">
      <div className="text-[10px] text-zinc-500 font-mono">{name}</div>
      {!pending && <pre className="text-[11px] text-zinc-500 font-mono whitespace-pre-wrap break-all max-h-60 overflow-auto">{fullArgs}</pre>}
      {result !== undefined ? <div className={`text-[11px] font-mono whitespace-pre-wrap break-all max-h-80 overflow-auto ${error ? 'text-red-300/80' : 'text-zinc-400'}`}>
        <ExternalLinkText text={result} externalLinksEnabled={externalLinksEnabled} onOpenLink={onOpenLink} />
      </div> : progress && (progress.stdout || progress.stderr) ? <pre aria-label={ru ? 'Текущий вывод команды' : 'Live command output'} className="text-[11px] text-zinc-400 font-mono whitespace-pre-wrap break-all max-h-60 overflow-auto">{progress.stdout}{progress.stderr && `\n${progress.stderr}`}</pre>
        : <p className="text-zinc-600 text-[11px]">{interrupted ? (ru ? 'Результат не получен.' : 'No result received.') : (ru ? 'Ожидание результата…' : 'Waiting for result…')}</p>}
    </div>}
  </div>
})
