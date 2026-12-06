import { useEffect, useRef, useState } from 'react'
import type { AgentTask } from '../../electron/task-state'

/** Session-scoped snapshots and events. Slow IPC replies cannot overwrite a newer event. */
export function useAgentTask(workspace: string, sessionId: string | null) {
  const scope = JSON.stringify([workspace, sessionId])
  const [snapshotScope, setSnapshotScope] = useState(scope)
  const [task, setTask] = useState<AgentTask | null>(null)
  const [error, setError] = useState('')
  const epoch = useRef(0)
  useEffect(() => {
    const generation = ++epoch.current
    let stopped = false, eventVersion = 0, pending = false
    setSnapshotScope(scope); setTask(null); setError('')
    if (!workspace || !sessionId || !window.api?.getAgentTask) return
    const refresh = async () => {
      if (pending) return
      pending = true
      const before = eventVersion
      try {
        const snapshot = await window.api.getAgentTask(workspace, sessionId)
        if (!stopped && epoch.current === generation && before === eventVersion) { setTask(snapshot); setError('') }
      } catch (e: any) {
        if (!stopped && before === eventVersion) setError(e.message ?? String(e))
      } finally { pending = false }
    }
    const off = window.api.onAgentEvent(event => {
      if (event.workspace !== workspace || event.sessionId !== sessionId || event.type !== 'task_state' || !event.task) return
      eventVersion++; setTask(event.task); setError('')
    })
    void refresh()
    const timer = setInterval(refresh, 4000)
    return () => { stopped = true; off(); clearInterval(timer) }
  }, [workspace, sessionId])
  return { task: snapshotScope === scope ? task : null, error: snapshotScope === scope ? error : '' }
}
