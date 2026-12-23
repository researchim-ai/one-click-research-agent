import { useState, useEffect } from 'react'
import { version } from '../../package.json'
import type { AgentEvent, AppStatus, SystemResources } from '../../electron/types'

interface Props {
  status: AppStatus | null
  appLanguage?: 'ru' | 'en'
  /** Last measured tokens per second from LLM stream (shown in status bar). */
  prefill?: AgentEvent['prefill']
  tokensPerSecond?: number | null
}

export function StatusBar({ status, tokensPerSecond, prefill, appLanguage = 'ru' }: Props) {
  const ru = appLanguage === 'ru'
  const [resources, setResources] = useState<SystemResources | null>(null)
  const online = status?.serverRunning && status?.serverHealth?.status === 'ok'

  useEffect(() => {
    window.api?.detectResources().then(setResources).catch(() => {})
  }, [])

  const gpuSummary = resources?.gpus.length
    ? resources.gpus.map((g) => `${g.name} ${(g.vramTotalMb / 1024).toFixed(0)}GB`).join(' + ')
    : null

  return (
    <div className="h-7 bg-zinc-900 border-t border-zinc-800 flex items-center px-4 text-[11px] text-zinc-500 gap-4 shrink-0">
      <div className="flex items-center gap-1.5">
        <span className={`w-1.5 h-1.5 rounded-full ${online ? 'bg-emerald-500' : 'bg-red-500'}`} />
        {online ? 'llama.cpp' : ru ? 'Нет соединения' : 'Offline'}
      </div>
      {status?.modelPath && (
        <span className="truncate text-zinc-600">
          {status.modelPath.split(/[\\/]/).pop()?.replace('.gguf', '')}
        </span>
      )}
      {prefill && (
        <span className="shrink-0 text-sky-300" title={(ru
          ? `Обработано ${prefill.tokens} токенов за ${(prefill.ms/1000).toFixed(2)} с без учёта кэша`
          : `Processed ${prefill.tokens} uncached tokens in ${(prefill.ms/1000).toFixed(2)} s`) +
          (prefill.cached === undefined ? '' : ru
            ? ` · Из кэша ${prefill.cached} токенов`
            : ` · ${prefill.cached} cached tokens`)}>
          {ru ? 'Ввод' : 'Input'} {Math.round(prefill.tokens*1000/prefill.ms)} {ru ? 'ток/с' : 'tok/s'}
        </span>
      )}
      {tokensPerSecond != null && tokensPerSecond > 0 && (
        <span className="text-emerald-400" title={ru ? 'Токенов в секунду (последний ответ)' : 'Tokens per second (last response)'}>
          {ru ? 'Ответ' : 'Output'} {tokensPerSecond} {ru ? 'ток/с' : 'tok/s'}
        </span>
      )}
      <div className="ml-auto flex items-center gap-3">
        {gpuSummary && <span className="text-zinc-600">{gpuSummary}</span>}
        {resources && <span className="text-zinc-600">{(resources.ramTotalMb / 1024).toFixed(0)}{ru ? ' ГБ ОЗУ' : ' GB RAM'}</span>}
        <span className="text-zinc-700">v{version}</span>
      </div>
    </div>
  )
}
