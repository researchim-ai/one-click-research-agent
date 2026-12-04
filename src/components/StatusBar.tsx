import { useState, useEffect } from 'react'
import { version } from '../../package.json'
import type { AppStatus, SystemResources } from '../../electron/types'

interface Props {
  status: AppStatus | null
  appLanguage?: 'ru' | 'en'
  /** Last measured tokens per second from LLM stream (shown in status bar). */
  tokensPerSecond?: number | null
}

export function StatusBar({ status, tokensPerSecond, appLanguage = 'ru' }: Props) {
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
          {status.modelPath.split('/').pop()?.replace('.gguf', '')}
        </span>
      )}
      {tokensPerSecond != null && (
        <span className="text-emerald-400" title={ru ? 'Токенов в секунду (последний ответ)' : 'Tokens per second (last response)'}>
          {tokensPerSecond} {ru ? 'ток/с' : 'tok/s'}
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
