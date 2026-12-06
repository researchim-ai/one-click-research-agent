import { useState } from 'react'
export type WorkspaceLayout = 'agent' | 'editor'
export const WORKSPACE_LAYOUT_KEY = 'oca.workspace-layout'

/** A display preference only: switching layout never touches the model or run. */
export function useWorkspaceLayout() {
  const [layout, setLayout] = useState<WorkspaceLayout>(() => {
    try { return localStorage.getItem(WORKSPACE_LAYOUT_KEY) === 'editor' ? 'editor' : 'agent' }
    catch { return 'agent' }
  })
  const chooseLayout = (next: WorkspaceLayout) => {
    setLayout(next)
    try { localStorage.setItem(WORKSPACE_LAYOUT_KEY, next) } catch { /* View still switches when browser storage is unavailable. */ }
  }
  return [layout, chooseLayout] as const
}
