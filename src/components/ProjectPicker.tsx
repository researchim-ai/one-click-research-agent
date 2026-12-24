import { useEffect, useRef, useState } from 'react'

type Props = { ru: boolean; onWorkspace: (path: string) => void }

export function OpenProjectButton({ ru, onWorkspace, primary = false }: Props & { primary?: boolean }) {
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState('')
  const label = ru ? 'Открыть проект' : 'Open project'
  async function pick() {
    setError('')
    setPicking(true)
    try {
      const dir = await window.api.pickDirectory()
      if (dir?.trim()) onWorkspace(dir)
    } catch (e) {
      setError((ru ? 'Не удалось выбрать папку. ' : 'Could not select folder. ') + (e instanceof Error ? e.message : String(e)))
    } finally {
      setPicking(false)
    }
  }
  return <>
    <button type="button" disabled={picking} onClick={pick}
      title={ru ? 'Выбрать папку проекта' : 'Choose a project folder'}
      className={`inline-flex items-center gap-2 whitespace-nowrap cursor-pointer disabled:opacity-60 ${primary
        ? 'rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-500'
        : 'rounded-l-md px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700'}`}>
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
        <path d="M3 19V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v2M3 19l3-8h17l-3 8a2 2 0 0 1-2 1H5a2 2 0 0 1-2-1Z" />
      </svg>
      {label}
    </button>
    {error && <div role="alert" className={`rounded-md bg-zinc-900 p-3 text-xs text-amber-300 ${primary ? 'mt-2' : 'absolute left-0 top-full z-50 mt-1 w-72 shadow-lg'}`}>
      <button type="button" className="float-right px-2" aria-label={ru ? 'Закрыть' : 'Close'} onClick={() => setError('')}>×</button>{error}
    </div>}
  </>
}

export function ProjectPicker({ ru, workspace, onWorkspace }: Props & { workspace: string }) {
  const [open, setOpen] = useState(false)
  const [recent, setRecent] = useState<string[] | null>(null)
  const container = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const label = ru ? 'Недавние проекты' : 'Recent projects'
  useEffect(() => {
    if (!open) return
    let stale = false
    setRecent(null)
    window.api.getRecentWorkspaces().then(paths => {
      if (!stale) setRecent([...new Set(paths)])
    }).catch(() => { if (!stale) setRecent([]) })
    function outside(e: Event) {
      if (!container.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      stale = true
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [open, workspace])

  return <div ref={container} style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    className="relative flex shrink-0 rounded-md border border-zinc-700 bg-zinc-800/70"
    onKeyDown={e => {
      if (open && e.key === 'Escape') { setOpen(false); toggle.current?.focus() }
    }}>
    <OpenProjectButton ru={ru} onWorkspace={onWorkspace} />
    <button ref={toggle} type="button" title={label} aria-label={label} aria-expanded={open}
      onClick={() => setOpen(v => !v)} className="cursor-pointer rounded-r-md border-l border-zinc-700 px-2 text-zinc-300 hover:bg-zinc-700">
      <svg aria-hidden="true" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m2 4 4 4 4-4" /></svg>
    </button>
    {open && <div className="absolute left-0 top-full z-50 mt-1 max-h-80 w-80 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 p-1 shadow-xl">
      <div className="px-3 py-2 text-[11px] text-zinc-400">{label}</div>
      {!recent?.length && <p className="px-3 pb-2 text-xs text-zinc-500">{recent === null ? '…' : ru ? 'Пока нет проектов' : 'No recent projects'}</p>}
      {recent?.map(dir => <button key={dir} type="button" title={dir} aria-current={dir === workspace}
        className="block w-full cursor-pointer rounded px-3 py-2 text-left text-xs text-zinc-200 hover:bg-zinc-800 aria-current:text-blue-300"
        onClick={() => { setOpen(false); toggle.current?.focus(); onWorkspace(dir) }}>
        <span className="block truncate">{dir.split(/[/\\]/).filter(Boolean).pop() || dir}</span>
        <span dir="ltr" className="block truncate pt-0.5 text-[11px] text-zinc-400">{dir}</span>
      </button>)}
    </div>}
  </div>
}
