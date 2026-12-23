import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import type { FileTreeEntry } from '../../electron/types'
import type { ChatDraft } from '../hooks/useChatDraft'

type FileRef = ChatDraft['files'][number]
interface Props {
  textareaRef: RefObject<HTMLTextAreaElement | null>
  workspace: string
  loading: boolean
  busy: boolean
  preparing: boolean
  ru: boolean
  input: string
  hasAttachments: boolean
  onInput: (text: string) => void
  onImport: (files: File[]) => void
  onAttach: (file: FileRef) => boolean
  onSend: (mode: 'steer' | 'followup') => void
}

function matchingFiles(tree: FileTreeEntry[], query: string) {
  // Breadth first so generated research folders don't crowd out root files.
  const matches: FileRef[] = []
  const paths: FileRef[] = []
  const needle = query.trim().toLowerCase()
  const queue = [{entries: tree, prefix: ''}]
  for (const {entries,prefix} of queue) {
    for (const entry of entries) {
      const name = prefix + entry.name
      if (entry.isDir) {
        if (entry.children) queue.push({entries: entry.children, prefix: name + '/'})
      } else if (entry.name.toLowerCase().includes(needle)) {
        matches.push({path: entry.path, name})
        if (matches.length === 12) return matches
      } else if (paths.length < 12 && name.toLowerCase().includes(needle)) {
        paths.push({path: entry.path, name})
      }
    }
  }
  return matches.concat(paths).slice(0,12)
}

export function ChatComposer({ textareaRef, workspace, loading, busy, preparing, ru, input,
  hasAttachments, onInput, onAttach, onImport, onSend }: Props) {
  const id = useId()
  const fileInput = useRef<HTMLInputElement>(null)
  const shell = useRef<HTMLDivElement>(null)
  const [picker, setPicker] = useState<'plus'|'mention'|null>(null)
  const [query, setQuery] = useState('')
  const [tree, setTree] = useState<FileTreeEntry[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [index, setIndex] = useState(0)
  const files = useMemo(() => matchingFiles(tree ?? [], query), [tree, query])
  const disabled = !workspace || loading || preparing
  const canSend = !disabled && (!!input.trim() || hasAttachments)
  const [options, setOptions] = useState(false)
  const queueLabel = ru ? 'Выполнить после текущей задачи' : 'Run after the current task'
  const optionsLabel = ru ? 'Варианты отправки' : 'Send options'
  useEffect(() => {
    if (!options) return
    if (!busy || !canSend || picker) { setOptions(false); return }
    function dismiss(event: Event) {
      if (!(event.target as Element).closest?.('[data-send-options]')) setOptions(false)
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [options, busy, canSend, picker])
  const attachLabel = ru ? 'Добавить файлы' : 'Add files'
  const sendLabel = preparing ? (ru ? 'Проверяю материалы' : 'Checking materials')
    : busy ? (ru ? 'Отправить агенту' : 'Send to agent')
    : (ru ? 'Отправить задание' : 'Send task')

  useEffect(() => {
    if (!picker || disabled) { setPicker(null); return }
    let active = true
    setTree(null)
    setFailed(false)
    window.api.listFiles(workspace).then(data => {
      if (active) setTree(data)
    }).catch(() => { if (active) setFailed(true) })
    function dismiss(event: Event) {
      if (!shell.current?.contains(event.target as Node)) setPicker(null)
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      active = false
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [workspace, picker, disabled])

  useEffect(() => {
    if (picker) document.getElementById(id + '-' + index)?.scrollIntoView({block:'nearest'})
  }, [index, picker, files, id])

  function close() {
    setOptions(false)
    setPicker(null)
    textareaRef.current?.focus()
  }
  function choose(file: FileRef) {
    if (onAttach(file) && picker === 'mention') {
      const cursor = textareaRef.current?.selectionStart ?? input.length
      const head = input.slice(0,cursor).replace(/@[^\s@]*$/, '')
      onInput(head + input.slice(cursor))
      requestAnimationFrame(() => textareaRef.current?.setSelectionRange(head.length,head.length))
    }
    close()
  }
  function keyDown(e: KeyboardEvent) {
    if (disabled || e.nativeEvent.isComposing) return
    if (picker) {
      if (e.key === 'Escape') { e.preventDefault(); close(); return }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        if (files.length) setIndex(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + files.length) % files.length)
        return
      }
      if (e.key === 'Enter' || (e.key === 'Tab' && picker === 'mention' && files.length)) {
        e.preventDefault()
        if (files[index]) choose(files[index])
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (canSend && !e.repeat) onSend(busy && (e.ctrlKey || e.metaKey) ? 'followup' : 'steer') }
  }

  return <div className="px-3 py-3">
    <div ref={shell} onKeyDown={e => {
      if ((picker || options) && e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); close() }
    }} className="relative mx-auto max-w-4xl rounded-none border border-[#393f4a] bg-[#1c2028] shadow-sm transition-colors hover:border-zinc-500 focus-within:border-blue-400/80 focus-within:ring-2 focus-within:ring-blue-400/10"
      onClick={e => {
        if (!(e.target as Element).closest('input, textarea, button, [data-picker]')) close()
      }}>
      <input ref={fileInput} hidden type="file" multiple disabled={disabled}
        onChange={event=>{
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          if (files.length) onImport(files)
        }}/>
      {picker && <div data-picker className="absolute bottom-full left-0 z-50 mb-2 flex max-h-[min(40vh,320px)] w-full max-w-md flex-col overflow-hidden rounded-xl border border-zinc-700 bg-[#1c2028] p-1.5 shadow-2xl">
        {picker === 'plus' && <button type="button" className="flex shrink-0 cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
          onClick={()=>{ close(); fileInput.current?.click() }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>
          </svg>
          <span>{ru?'С компьютера…':'From computer…'}
            <span className="block text-[11px] text-zinc-400">{ru?'Копировать в attachments/':'Copy to attachments/'}</span>
          </span>
        </button>}
        {picker === 'plus' ? <input autoFocus type="text" aria-label={ru?'Поиск файлов проекта':'Search project files'}
          placeholder={ru?'Найти файл проекта…':'Find a project file…'} value={query} onKeyDown={keyDown}
          onChange={e=>{setQuery(e.target.value); setIndex(0)}}
          className="mb-1 shrink-0 border-b border-zinc-700 bg-transparent px-3 py-2 text-sm text-zinc-100 outline-none placeholder:text-zinc-400"/>
          : <p className="px-3 py-2 text-xs text-zinc-400">{ru?'Файлы проекта':'Project files'}</p>}
        <div id={id} className="overflow-y-auto overscroll-contain">
          {!files.length && <p role="status" className="px-3 py-2 text-xs text-zinc-400">
            {failed ? (ru?'Не удалось открыть список файлов':'Could not load files')
              : !tree ? (ru?'Загружаю файлы…':'Loading files…') : (ru?'Файлы не найдены':'No files found')}
          </p>}
          {files.map((file,i)=><button type="button" key={file.path} id={id+'-'+i} title={file.name}
            onMouseDown={e=>e.preventDefault()} onClick={()=>choose(file)}
            className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs hover:bg-zinc-700 ${index===i?'bg-blue-500/15 text-blue-200':'text-zinc-300'}`}>
            <span aria-hidden="true" className="text-zinc-500">@</span><span className="truncate">{file.name}</span>
          </button>)}
        </div>
      </div>}
      <textarea ref={textareaRef} value={input} rows={2} disabled={!workspace || loading} readOnly={preparing}
        onFocus={()=>{if(picker==='plus')setPicker(null)}}
        onChange={e=>{
          const {value,selectionStart}=e.target
          onInput(value)
          const match=value.slice(0,selectionStart).match(/(?:^|\s)@([^\s@]*)$/)
          setPicker(match?'mention':null)
          setQuery(match?.[1]??'')
          setIndex(0)
        }}
        onKeyDown={keyDown}
        aria-label={ru?'Задание или уточнение агенту':'Task or clarification for the agent'}
        placeholder={!workspace ? (ru?'Сначала выберите проект':'Select a project first')
          : loading ? (ru?'Открываю историю задачи…':'Opening task history…')
          : busy ? (ru?'Напишите агенту…':'Message the agent…')
          : hasAttachments ? (ru?'Что сделать с материалами?':'What should I do with these files?')
          : (ru?'Опишите задачу или задайте вопрос…':'Describe a task or ask a question…')}
        className="block min-h-[68px] max-h-[min(32vh,220px)] w-full resize-none rounded-none bg-transparent px-4 pt-3.5 pb-2 text-[14px] leading-[22px] text-zinc-100 caret-blue-300 outline-none placeholder:text-zinc-400 disabled:opacity-60 [field-sizing:content]" />
      <div className="flex cursor-text items-center gap-2 px-2.5 pb-2.5">
        <button type="button" disabled={disabled} title={ru?'Добавить файл с компьютера или из проекта (@)':'Add files from your computer or project (@)'} aria-label={attachLabel}
          aria-expanded={!!picker} aria-controls={picker?id:undefined}
          onClick={()=>{ if(picker) close(); else {setQuery(''); setIndex(0); setPicker('plus')} }}
          className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-zinc-600/80 text-zinc-300 hover:bg-zinc-700 hover:text-white aria-expanded:bg-zinc-700 disabled:opacity-40">
          <svg aria-hidden="true" width="19" height="19" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"><path d="M4 10h12M10 4v12"/></svg>
        </button>
        <div className="ml-auto flex items-center gap-1">
          {busy && canSend && <div data-send-options className="relative">
            <button type="button" aria-label={optionsLabel} title={optionsLabel} aria-expanded={options}
              onClick={()=>{setPicker(null);setOptions(open=>!open)}}
              className="flex size-8 cursor-pointer items-center justify-center rounded-full text-zinc-400 hover:bg-zinc-700 hover:text-white aria-expanded:bg-zinc-700">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="m4 10 4-4 4 4"/></svg>
            </button>
            {options && <button type="button" onClick={()=>{close();onSend('followup')}}
              className="absolute bottom-full -right-10 z-50 mb-2 flex w-max max-w-[min(80vw,17rem)] cursor-pointer flex-col rounded-lg border border-zinc-700 bg-[#242933] px-3 py-2 text-left text-sm text-zinc-100 shadow-xl hover:bg-zinc-700">
              {queueLabel}<kbd className="text-xs text-zinc-400">Ctrl + Enter</kbd>
            </button>}
          </div>}
        <button type="button" onClick={()=>{close();onSend('steer')}} disabled={!canSend}
          aria-label={sendLabel} title={sendLabel+' (Enter)'}
          className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-blue-500 text-white hover:bg-blue-400 disabled:cursor-default disabled:bg-zinc-700 disabled:text-zinc-400">
          {preparing?'…':<svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M10 16V4m-5 5 5-5 5 5"/></svg>}
        </button>
        </div>
      </div>
    </div>
  </div>
}
