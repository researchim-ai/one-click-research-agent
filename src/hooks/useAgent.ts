import { useEffect, useRef, useCallback, useState } from 'react'
import type { AgentEvent, DownloadProgress, AppStatus, SystemResources, CorpusSelectionPayload } from '../../electron/types'
import type { SessionInfo } from '../../electron/agent'
import { applyChatEvent, chatKey, emptyChat, type ChatState } from '../utils/agent-chat-state'
export interface ToolCall { name: string; args: Record<string, unknown>; result?: string; approvalId?: string; approvalStatus?: 'pending' | 'approved' | 'denied' }
export interface StreamingFile { toolName: string; path: string; content: string; done: boolean }
export interface ChatMessage { id: string; role: 'user' | 'assistant' | 'status'; content: string; thinking?: string; toolCalls?: ToolCall[]; streamingFile?: StreamingFile; done?: boolean; corpusSelection?: CorpusSelectionPayload }
export interface QueuedMessage { mode?: 'steer' | 'followup'; id: string; text: string }
interface Target { workspace: string; sessionId: string }

export function useAgent() {
  const [workspace, setWorkspaceState] = useState(() => localStorage.getItem('workspace') || '')
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [status, setStatus] = useState<AppStatus | null>(null)
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null)
  const [buildStatus, setBuildStatus] = useState<string | null>(null)
  const [gpuResources, setGpuResources] = useState<SystemResources | null>(null)
  const [autoOpenFile, setAutoOpenFile] = useState<{ path: string; token: number } | null>(null)
  const [, render] = useState(0)
  const [clock, setClock] = useState(Date.now())
  const [runningProjects, setRunningProjects] = useState<Target[]>([])
  const states = useRef(new Map<string, ChatState>())
  const targets = useRef(new Map<string, Target>())
  const loads = useRef(new Map<string, Promise<void>>())
  const bufferedEvents = useRef(new Map<string, AgentEvent[]>())
  const finishedTargets = useRef(new Set<string>())
  const saveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const streamTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const visible = useRef({ workspace, sessionId: activeSessionId ?? '' })
  visible.current = { workspace, sessionId: activeSessionId ?? '' }
  const stateFor = (t: Target) => states.current.get(chatKey(t.workspace, t.sessionId)) ?? emptyChat()
  const updateRuns = () => setRunningProjects([...targets.current.entries()].filter(([key]) => states.current.get(key)?.busy).map(([, target]) => target))
  const persist = (target: Target, immediate = false) => {
    const key = chatKey(target.workspace, target.sessionId)
    const previous = saveTimers.current.get(key); if (previous) clearTimeout(previous)
    const save = () => { saveTimers.current.delete(key); void window.api.saveUiMessages(target.workspace, target.sessionId, stateFor(target).messages).catch(() => {}) }
    if (immediate) save(); else saveTimers.current.set(key, setTimeout(save, 500))
  }
  const put = (target: Target, state: ChatState, immediate = true) => {
    const key = chatKey(target.workspace, target.sessionId)
    states.current.set(key, state); targets.current.set(key, target)
    if (immediate) render(v => v + 1)
    else if (!streamTimer.current) streamTimer.current = setTimeout(() => { streamTimer.current = null; render(v => v + 1) }, 100)
  }
  const loadChat = async (target: Target) => {
    const key = chatKey(target.workspace, target.sessionId)
    if (states.current.has(key)) return
    if (loads.current.has(key)) return loads.current.get(key)
    const loading = (async () => {
      const messages = await window.api.getUiMessages(target.workspace, target.sessionId).catch(() => [])
      let state: ChatState = { ...emptyChat(), messages, counter: Math.max(0, ...messages.map(m => Number(m.id) || 0)) }
      for (const event of bufferedEvents.current.get(key) ?? []) state = applyChatEvent(state, event)
      bufferedEvents.current.delete(key)
      if (!states.current.has(key)) put(target, state)
      if (finishedTargets.current.has(key)) { updateRuns(); persist(target, true) }
    })().finally(() => { loads.current.delete(key) })
    loads.current.set(key, loading)
    return loading
  }
  const pollStatus = useCallback(async () => { try { setStatus(await window.api.getStatus()) } catch {} }, [])
  const refreshSessions = useCallback(async () => {
    const ws = visible.current.workspace
    if (!ws) return
    const list = await window.api.listSessions(ws).catch(() => [])
    if (visible.current.workspace === ws) setSessions(list)
  }, [])

  useEffect(() => {
    let stale = false
    setActiveSessionId(null); setSessions([])
    if (!workspace || !window.api) return
    void (async () => {
      let list = await window.api.listSessions(workspace)
      let id = await window.api.getActiveSessionId(workspace)
      if (!list.length) { id = await window.api.createSession(workspace); list = await window.api.listSessions(workspace) }
      if (!id || !list.some(s => s.id === id)) id = list[0]?.id ?? null
      if (stale) return
      setSessions(list); setActiveSessionId(id)
      if (id) { await window.api.switchSession(workspace, id); if (!stale) await loadChat({ workspace, sessionId: id }) }
    })().catch(error => { if (!stale) setBuildStatus(error.message) })
    return () => { stale = true }
  }, [workspace])

  useEffect(() => {
    if (!window.api) return
    const off = window.api.onAgentEvent((event: AgentEvent) => {
      if (!event.workspace || !event.sessionId) return
      const target = { workspace: event.workspace, sessionId: event.sessionId }
      if (event.type === 'open_file') {
        if (chatKey(target.workspace, target.sessionId) === chatKey(visible.current.workspace, visible.current.sessionId) && event.filePath) setAutoOpenFile({ path: event.filePath, token: Date.now() })
        return
      }
      if (['task_state','tool_outcome','tool_loadout'].includes(event.type)) return
      const key = chatKey(target.workspace, target.sessionId)
      const currentRunId = states.current.get(key)?.runId
      if (currentRunId && event.runId && currentRunId !== event.runId) return
      if (event.type === 'run_finished') finishedTargets.current.add(key)
      if (!states.current.has(key)) {
        bufferedEvents.current.set(key, [...(bufferedEvents.current.get(key) ?? []), event])
        void loadChat(target)
        return
      }
      put(target, applyChatEvent(stateFor(target), event), !['thinking','tool_streaming','response','stream_stats'].includes(event.type) || !!event.done)
      persist(target, event.type === 'run_finished')
      if (event.type === 'run_finished') { updateRuns(); void refreshSessions() }
    })
    const offDownload = window.api.onDownloadProgress(setDownloadProgress)
    const offBuild = window.api.onBuildStatus(setBuildStatus)
    const pollRuns = async () => {
      const runs = await window.api.listAgentRuns().catch(() => [])
      // On renderer reload, reconstruct running targets without overwriting live events.
      for (const target of runs) {
        await loadChat(target)
        const state = stateFor(target)
        if (finishedTargets.current.has(chatKey(target.workspace, target.sessionId))) continue
        let restored: ChatState = { ...state, busy: true, runId: target.runId ?? state.runId, started: target.startedAt ?? Date.now(), assistantId: state.assistantId ?? state.messages.slice().reverse().find(m => m.role === 'assistant' && !m.done)?.id }
        for (const approval of target.pendingApprovals ?? []) restored = applyChatEvent(restored, approval)
        put(target, restored); persist(target, true)
      }
      updateRuns()
    }
    void pollRuns(); void pollStatus()
    const timer = setInterval(() => { void pollStatus(); setClock(Date.now()) }, 2000)
    return () => {
      off(); offDownload(); offBuild(); clearInterval(timer)
      if (streamTimer.current) clearTimeout(streamTimer.current)
      for (const [key, timer] of saveTimers.current) { clearTimeout(timer); const target = targets.current.get(key); if (target) persist(target, true) }
    }
  }, [])

  const current = activeSessionId ? stateFor({ workspace, sessionId: activeSessionId }) : emptyChat()
  useEffect(() => {
    if (!runningProjects.length) { setGpuResources(null); return }
    const poll = () => { void window.api.detectResources().then(setGpuResources).catch(() => {}) }
    poll(); const timer = setInterval(poll, 3000); return () => clearInterval(timer)
  }, [runningProjects.length])
  useEffect(() => {
    if (!workspace || !activeSessionId) return
    const target = { workspace, sessionId: activeSessionId }
    void window.api.getAgentRecovery(workspace, activeSessionId).then(recovery => { put(target, { ...stateFor(target), queue: recovery.inbox }) }).catch(() => {})
  }, [workspace, activeSessionId])

  const dispatch = async (target: Target, text: string) => {
    const state = stateFor(target)
    if (state.busy) return false
    finishedTargets.current.delete(chatKey(target.workspace, target.sessionId))
    const runId = crypto.randomUUID()
    const userId = String(state.counter + 1), assistantId = String(state.counter + 2)
    put(target, { ...state, runId, messages: [...state.messages, { id: userId, role: 'user', content: text }, { id: assistantId, role: 'assistant', content: '', toolCalls: [] }], counter: state.counter + 2, assistantId, busy: true, started: Date.now(), activity: { phase: 'starting', label: 'Запуск агента…' } })
    updateRuns(); persist(target, true)
    let result: string
    try { result = await window.api.sendMessage(text, target.workspace, target.sessionId, runId) }
    catch (error: any) { result = 'Error: ' + (error.message ?? error) }
    let next = stateFor(target)
    if (next.runId !== runId) return !result.startsWith('Error:')
    if (result.startsWith('Error:') && !next.messages.some(m => m.role === 'status' && m.content.includes(result.slice(6).trim()))) next = applyChatEvent(next, { type: 'error', content: result.slice(6).trim() })
    // Worker also emits run_finished, including when this project is offscreen.
    put(target, applyChatEvent(next, { type: 'run_finished', content: result, runId }))
    updateRuns(); persist(target, true); void refreshSessions()
    return !result.startsWith('Error:')
  }
  const sendMessage = async (text: string, mode: 'steer' | 'followup' = 'followup') => {
    if (!text.trim() || !workspace || !activeSessionId) return false
    const target = { workspace, sessionId: activeSessionId }
    if (stateFor(target).busy) {
      const id = crypto.randomUUID()
      try { await window.api.enqueueAgentInput(workspace, activeSessionId, text, mode, id); return true }
      catch (error: any) {
        const recovery = await window.api.getAgentRecovery(workspace, activeSessionId).catch(() => null)
        if (recovery) put(target, { ...stateFor(target), queue: recovery.inbox })
        if (recovery?.acceptedInputIds.includes(id)) return true
        put(target, applyChatEvent(stateFor(target), { type: 'error', content: error.message })); return false
      }
    }
    void dispatch(target, text.trim()); return true
  }
  const cancel = async () => { if (workspace && activeSessionId) await window.api.cancelAgent(workspace, activeSessionId) }
  const setWorkspace = (ws: string) => { setWorkspaceState(ws); setActiveSessionId(null); localStorage.setItem('workspace', ws); void window.api.setWorkspace(ws) }
  const openRunningProject = async (target: Target) => {
    if (!await window.api.switchSession(target.workspace, target.sessionId)) return
    if (visible.current.workspace !== target.workspace) setWorkspace(target.workspace)
    else setActiveSessionId(target.sessionId)
    await loadChat(target)
  }
  const newSession = async () => {
    if (!workspace) return
    const id = await window.api.createSession(workspace)
    if (visible.current.workspace !== workspace) return
    await window.api.switchSession(workspace, id); setActiveSessionId(id); await loadChat({ workspace, sessionId: id }); await refreshSessions()
  }
  const switchToSession = async (id: string) => {
    if (!workspace || id === activeSessionId) return
    if (await window.api.switchSession(workspace, id)) { setActiveSessionId(id); await loadChat({ workspace, sessionId: id }) }
  }
  const startResearchRun = async (text: string, title?: string) => {
    if (!text.trim() || !workspace) return false
    const ws = workspace, id = await window.api.createSession(ws)
    if (title?.trim()) await window.api.renameSession(ws, id, title.trim().slice(0, 80))
    if (visible.current.workspace === ws) { await window.api.switchSession(ws, id); setActiveSessionId(id) }
    await refreshSessions(); return dispatch({ workspace: ws, sessionId: id }, text)
  }
  const resetChat = async () => {
    if (!activeSessionId || current.busy) return
    await window.api.resetAgent(workspace)
    put({ workspace, sessionId: activeSessionId }, emptyChat()); persist({ workspace, sessionId: activeSessionId }, true)
  }
  const removeSession = async (id: string) => {
    if (stateFor({ workspace, sessionId: id }).busy) return
    await window.api.deleteSession(workspace, id)
    const removedKey = chatKey(workspace, id)
    const saveTimer = saveTimers.current.get(removedKey); if (saveTimer) clearTimeout(saveTimer)
    saveTimers.current.delete(removedKey); targets.current.delete(removedKey); states.current.delete(removedKey)
    const list = await window.api.listSessions(workspace)
    if (visible.current.workspace !== workspace) return
    setSessions(list)
    if (visible.current.sessionId === id) { const next = await window.api.getActiveSessionId(workspace); setActiveSessionId(next); if (next) await loadChat({ workspace, sessionId: next }) }
  }
  const renameActiveSession = async (title: string) => { if (activeSessionId) { await window.api.renameSession(workspace, activeSessionId, title); await refreshSessions() } }
  const removeQueuedMessage = async (id: string) => { if (activeSessionId) { await window.api.removeAgentInput(workspace, activeSessionId, id); const state = await window.api.getAgentRecovery(workspace, activeSessionId); put({ workspace, sessionId: activeSessionId }, { ...stateFor({ workspace, sessionId: activeSessionId }), queue: state.inbox }) } }
  const respondApproval = (id: string, approved: boolean) => {
    window.api.respondApproval(id, approved)
    for (const [key, state] of states.current) {
      if (!state.messages.some(m => m.toolCalls?.some(t => t.approvalId === id))) continue
      const target = targets.current.get(key)!
      put(target, { ...state, messages: state.messages.map(m => ({ ...m, toolCalls: m.toolCalls?.map(t => t.approvalId === id ? { ...t, approvalStatus: approved ? 'approved' : 'denied' } : t) })) }); persist(target)
    }
  }
  return {
    messages: current.messages, busy: current.busy, status, downloadProgress, buildStatus,
    workspace, setWorkspace, contextUsage: current.context, tokensPerSecond: current.tokensPerSecond, autoOpenFile,
    agentActivity: current.activity, busyElapsedSec: current.busy ? Math.max(0, Math.floor((clock - current.started) / 1000)) : 0, gpuResources,
    sendMessage, startResearchRun, resetChat, pollStatus, respondApproval, cancel,
    queuedMessages: current.queue, removeQueuedMessage, sessions, activeSessionId,
    newSession, switchToSession, removeSession, renameActiveSession, openRunningProject, runningProjects: runningProjects.map(t => ({ ...t, needsApproval: stateFor(t).messages.some(m => m.toolCalls?.some(c => c.approvalStatus === 'pending')) })),
  }
}
