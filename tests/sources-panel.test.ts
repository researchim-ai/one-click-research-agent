// @vitest-environment jsdom
import { it, expect, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { SourcesPanel } from '../src/components/SourcesPanel'
it('shows canonical source IDs and authors, and ignores a late reply from another project', async () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  let resolveA!: (sources: any[]) => void
  const delayed = new Promise<any[]>(r => { resolveA = r })
  const api = { getSessionSources: vi.fn(async (workspace: string) => workspace === 'A' ? delayed : [{ idx: 7, title: 'BRAVO_SOURCE', url: 'https://example.invalid/b', authors: 'Observed Author', sourceTool: 'search_arxiv', health: { status: 'live', checkedAt: 1 } }]) }
  ;(window as any).api = api
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container)
  const render = async (workspace: string) => { await act(async () => { root.render(createElement(SourcesPanel, { workspace, sessionId: 'copied', appLanguage: 'ru' })); await new Promise(r => setTimeout(r, 5)) }) }
  try {
    await render('A'); await render('B')
    expect(api.getSessionSources).toHaveBeenCalledWith('B','copied')
    await act(async () => { container.querySelector('button')!.click() })
    expect(container.querySelector('#source-row-7')?.textContent).toContain('[7]')
    expect(container.textContent).toContain('Observed Author'); expect(container.textContent).toContain('search_arxiv'); expect(container.textContent).toContain('доступен')
    await act(async () => { resolveA([{ idx: 1, title: 'ALPHA_STALE', url: 'https://example.invalid/a', sourceTool: 'fixture' }]); await new Promise(r => setTimeout(r, 5)) })
    expect(container.textContent).toContain('BRAVO_SOURCE'); expect(container.textContent).not.toContain('ALPHA_STALE')
  } finally { await act(async () => root.unmount()); container.remove(); delete (window as any).api }
})
