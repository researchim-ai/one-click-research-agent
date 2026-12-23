import type { AgentEvent, AgentActivity } from '../../electron/types'
import type { ChatMessage, QueuedMessage } from '../hooks/useAgent'

export const chatKey = (workspace: string, sessionId: string) => `${workspace}\0${sessionId}`
export interface ChatState {
  jobs: import('../../electron/managed-jobs').JobSnapshot[]
  runId?: string
  messages: ChatMessage[]; counter: number; assistantId?: string; busy: boolean; started: number
  queue: QueuedMessage[]; activity: AgentActivity | null
  prefill?: AgentEvent['prefill']
  context: AgentEvent['contextUsage'] | null; tokensPerSecond: number | null
}
export function emptyChat(): ChatState { return { jobs: [], messages: [], counter: 0, busy: false, started: 0, queue: [], activity: null, context: null, tokensPerSecond: null } }
/** One event updates one addressed conversation, including while it is offscreen. */
export function applyChatEvent(state: ChatState, ev: AgentEvent): ChatState {
  if (state.runId && ev.runId && state.runId !== ev.runId) return state
  const next = { ...state, runId: state.runId ?? ev.runId, messages: [...state.messages] }
  const id = () => String(++next.counter)
  const assistant = () => {
    let index = next.messages.findIndex(m => m.id === next.assistantId)
    if (index < 0) {
      next.assistantId = id(); index = next.messages.length
      next.messages.push({ id: next.assistantId, role: 'assistant', createdAt: Date.now(), content: '', toolCalls: [] })
    }
    const value = { ...next.messages[index], toolCalls: next.messages[index].toolCalls?.map(t => ({ ...t })) }
    next.messages[index] = value
    return value
  }
  switch (ev.type) {
    case 'job_update': if (ev.job) next.jobs = [...state.jobs.filter(j => j.id !== ev.job!.id), { ...ev.job }].slice(-20); break
    case 'thinking': { const a = assistant(); a.thinking = (a.thinking ?? '') + (ev.content ?? ''); break }
    case 'response': {
      const a = assistant()
      if (ev.planCheckpoint) {
        a.planCheckpoint = ev.planCheckpoint
        a.content = ev.planCheckpoint.intro
      } else if (ev.content) a.content = ev.content
      if (ev.done) { a.done = true; next.activity = null }
      break
    }
    case 'tool_streaming': { const a = assistant(); a.streamingFile = ev.done ? undefined : { toolName: ev.name ?? '', path: ev.toolStreamPath ?? '', content: ev.toolStreamContent ?? '', done: false }; break }
    case 'new_turn': { const a = assistant(); a.done = true; next.assistantId = undefined; assistant(); break }
    case 'tool_call': { const a = assistant(); a.toolCalls = [...(a.toolCalls ?? []), { name: ev.name ?? '', args: ev.args ?? {}, startedAt: Date.now() }]; break }
    case 'command_approval': {
      if (ev.approvalId && next.messages.some(m => m.toolCalls?.some(t => t.approvalId === ev.approvalId))) break
      const a = assistant(); let tc = a.toolCalls?.slice().reverse().find(t => t.name === ev.name && !t.approvalId); if (!tc) { tc = { name: ev.name ?? '', args: ev.args ?? {}, startedAt: Date.now() }; a.toolCalls = [...(a.toolCalls ?? []), tc] }; if (ev.args) tc.args = ev.args; tc.approvalId = ev.approvalId; tc.approvalStatus = 'pending'; break }
    case 'command_progress':
    case 'tool_outcome': {
      // Streaming updates must never create a new turn or revive a finished call.
      const existing = next.messages.find(m => m.id === next.assistantId)
      if (!existing?.toolCalls?.some(t => t.name === ev.name && t.result === undefined && !t.interrupted)) return state
      const tc = assistant().toolCalls!.slice().reverse().find(t => t.name === ev.name && t.result === undefined && !t.interrupted)!
      if (ev.type === 'tool_outcome') tc.failed = ev.toolOutcome?.isError
      else if (ev.commandProgress) tc.progress = { ...ev.commandProgress, stdout: ev.commandProgress.stdout.slice(-4000), stderr: ev.commandProgress.stderr.slice(-4000) }
      break
    }
    case 'tool_result': {
      const tc = assistant().toolCalls?.slice().reverse().find(t => t.name === ev.name && t.result === undefined)
      if (!tc) break
      tc.result = ev.result
      if (ev.searchDisposition) {
        tc.searchDisposition = ev.searchDisposition
        tc.failed = false
      }
      tc.endedAt = Date.now()
      tc.durationMs = tc.progress?.elapsedMs ?? (tc.startedAt !== undefined ? tc.endedAt - tc.startedAt : undefined)
      tc.progress = undefined
      break
    }
    case 'status': if (!/Supervisor: автоматическая пауза|^\[Supervisor pause @ iteration/i.test(ev.content ?? '')) next.messages.push({ id: id(), role: 'status', content: ev.content ?? '' }); break
    case 'error': next.messages.push({ id: id(), role: 'status', content: `⚠ ${ev.content}` }); break
    case 'inbox': next.queue = ev.inbox ?? []; break
    case 'inbox_applied': next.messages.push(...(ev.inbox ?? []).map(q => ({ id: id(), role: 'user' as const, content: q.text }))); break
    case 'context_usage': next.context = ev.contextUsage ?? null; break
    case 'stream_stats':
      next.tokensPerSecond = ev.tokensPerSecond ?? null
      if (ev.prefill || ev.tokensPerSecond === 0) next.prefill = ev.prefill
      break
    case 'agent_activity': next.activity = ev.activity ?? null; break
    case 'corpus_selection': {
      if (!ev.corpusSelection) break
      const reverseIndex = next.messages.slice().reverse().findIndex(m => m.corpusSelection?.outputDir === ev.corpusSelection!.outputDir)
      const index = reverseIndex < 0 ? -1 : next.messages.length - 1 - reverseIndex
      if (index >= 0) next.messages[index] = { ...next.messages[index], corpusSelection: ev.corpusSelection }
      else next.messages.push({ id: id(), role: 'status', content: '', corpusSelection: ev.corpusSelection })
      break
    }
    case 'run_finished': next.busy = false; next.activity = null; next.assistantId = undefined; next.messages = next.messages.map(m => m.role === 'assistant' ? { ...m, done: true, toolCalls: m.toolCalls?.map(t => ({ ...t, progress: undefined, durationMs: t.progress?.elapsedMs ?? t.durationMs, interrupted: t.result === undefined, approvalStatus: t.approvalStatus === 'pending' ? 'denied' as const : t.approvalStatus })) } : m); break
  }
  return next
}
