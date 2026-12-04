import { useEffect, useState } from 'react'

export interface ChatDraft { input: string; files: Array<{ path: string; name: string }>; mode: 'steer' | 'followup' }
const memory = new Map<string, ChatDraft>()
const empty = (): ChatDraft => ({ input: '', files: [], mode: 'followup' })
const keyFor = (workspace: string, sessionId?: string | null) => 'agent-chat-draft:v1:' + JSON.stringify([workspace, sessionId ?? null])
function read(key: string): ChatDraft {
  if (memory.has(key)) return memory.get(key)!
  try {
    const data = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (data && typeof data.input === 'string' && Array.isArray(data.files) && data.files.length <= 32
      && data.files.every((f: any) => typeof f?.path === 'string' && typeof f?.name === 'string')
      && (data.mode === 'steer' || data.mode === 'followup')) return data
  } catch { /* Drafts still work in memory when storage is unavailable. */ }
  return empty()
}
/** Chat is keyed by workspace/session. Storage contains drafts, never file contents. */
export function useChatDraft(workspace: string, sessionId?: string | null) {
  const key = keyFor(workspace, sessionId)
  const [draft, setDraft] = useState<ChatDraft>(() => read(key))
  useEffect(() => {
    memory.set(key, draft)
    try { sessionStorage.setItem(key, JSON.stringify(draft)) } catch { /* memory fallback */ }
  }, [key, draft])
  return [draft, setDraft] as const
}
