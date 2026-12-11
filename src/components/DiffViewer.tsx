import '../utils/local-monaco'
import { useMemo } from 'react'
import { DiffEditor } from '@monaco-editor/react'

import { detectLanguage } from '../hooks/useEditor'

interface Props {
  filePath: string
  original: string
  modified: string
  onClose: () => void
  appLanguage?: 'ru' | 'en'
}

export function DiffViewer({ filePath, original, modified, onClose, appLanguage = 'ru' }: Props) {
  const language = useMemo(() => detectLanguage(filePath.split(/[/\\]/).pop() ?? filePath), [filePath])

  const fileName = filePath.replace(/^.*[/\\]/, '')

  return (
    <div className="flex flex-col h-full bg-[#0d1117]">
      <div className="flex items-center justify-between gap-2 px-4 py-1.5 bg-[#0d1117] border-b border-zinc-800/60 text-[11px] text-zinc-500 font-mono shrink-0">
        <span className="truncate text-zinc-400" title={filePath}>
          {appLanguage === 'ru' ? 'Изменения' : 'Changes'}: {fileName}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 px-2 py-0.5 rounded hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200"
        >
          {appLanguage === 'ru' ? 'Закрыть' : 'Close'}
        </button>
      </div>
      <div className="flex justify-between gap-4 border-b border-zinc-800 px-4 py-2 text-xs text-zinc-500"><span>{appLanguage === 'ru' ? 'Последний коммит' : 'Latest commit'}</span><span>{appLanguage === 'ru' ? 'Файл на диске' : 'File on disk'}</span></div>
      <div className="flex-1 min-h-0">
        <DiffEditor
          original={original}
          modified={modified}
          language={language}
          theme="vs-dark"
          options={{
            readOnly: true,
            renderSideBySide: true,
            enableSplitViewResizing: true,
            fontSize: 13,
            minimap: { enabled: true },
          }}
          height="100%"
        />
      </div>
    </div>
  )
}
