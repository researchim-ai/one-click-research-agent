import type { AgentEvent, AgentActivity } from '../../electron/types'
import type { ChatMessage, QueuedMessage } from '../hooks/useAgent'

export const chatKey = (workspace: string, sessionId: string) => `${workspace}\0${sessionId}`
export interface ChatState {
  runId?: string
  messages: ChatMessage[]; counter: number; assistantId?: string; busy: boolean; started: number
  queue: QueuedMessage[]; activity: AgentActivity | null
  context: AgentEvent['contextUsage'] | null; tokensPerSecond: number | null
}
export function emptyChat(): ChatState { return { messages: [], counter: 0, busy: false, started: 0, queue: [], activity: null, context: null, tokensPerSecond: null } }
/** One event updates one addressed conversation, including while it is offscreen. */
export function applyChatEvent(state: ChatState, ev: AgentEvent): ChatState {
  if (state.runId && ev.runId && state.runId !== ev.runId) return state
  const next = { ...state, runId: state.runId ?? ev.runId, messages: [...state.messages] }
  const id = () => String(++next.counter)
  const assistant = () => {
    let index = next.messages.findIndex(m => m.id === next.assistantId)
    if (index < 0) {
      next.assistantId = id(); index = next.messages.length
      next.messages.push({ id: next.assistantId, role: 'assistant', content: '', toolCalls: [] })
    }
    const value = { ...next.messages[index], toolCalls: next.messages[index].toolCalls?.map(t => ({ ...t })) }
    next.messages[index] = value
    return value
  }
  switch (ev.type) {
    case 'thinking': { const a = assistant(); a.thinking = (a.thinking ?? '') + (ev.content ?? ''); break }
    case 'response': { const a = assistant(); if (ev.content) a.content = ev.content; if (ev.done) { a.done = true; next.activity = null }; break }
    case 'tool_streaming': { const a = assistant(); a.streamingFile = ev.done ? undefined : { toolName: ev.name ?? '', path: ev.toolStreamPath ?? '', content: ev.toolStreamContent ?? '', done: false }; break }
    case 'new_turn': { const a = assistant(); a.done = true; next.assistantId = undefined; assistant(); break }
    case 'tool_call': { const a = assistant(); a.toolCalls = [...(a.toolCalls ?? []), { name: ev.name ?? '', args: ev.args ?? {} }]; break }
    case 'command_approval': {
      if (ev.approvalId && next.messages.some(m => m.toolCalls?.some(t => t.approvalId === ev.approvalId))) break
      const a = assistant(); let tc = a.toolCalls?.slice().reverse().find(t => t.name === ev.name && !t.approvalId); if (!tc) { tc = { name: ev.name ?? '', args: ev.args ?? {} }; a.toolCalls = [...(a.toolCalls ?? []), tc] }; tc.approvalId = ev.approvalId; tc.approvalStatus = 'pending'; break }
    case 'tool_result': { const a = assistant(); const tc = a.toolCalls?.slice().reverse().find(t => t.name === ev.name && t.result === undefined); if (tc) tc.result = ev.result; break }
    case 'status': if (!/Supervisor: автоматическая пауза|^\[Supervisor pause @ iteration/i.test(ev.content ?? '')) next.messages.push({ id: id(), role: 'status', content: ev.content ?? '' }); break
    case 'error': next.messages.push({ id: id(), role: 'status', content: `⚠ ${ev.content}` }); break
    case 'inbox': next.queue = ev.inbox ?? []; break
    case 'inbox_applied': next.messages.push(...(ev.inbox ?? []).map(q => ({ id: id(), role: 'user' as const, content: q.text }))); break
    case 'context_usage': next.context = ev.contextUsage ?? null; break
    case 'stream_stats': next.tokensPerSecond = ev.tokensPerSecond ?? null; break
    case 'agent_activity': next.activity = ev.activity ?? null; break
    case 'corpus_selection': {
      if (!ev.corpusSelection) break
      const reverseIndex = next.messages.slice().reverse().findIndex(m => !!m.corpusSelection)
      const index = reverseIndex < 0 ? -1 : next.messages.length - 1 - reverseIndex
      if (index >= 0) next.messages[index] = { ...next.messages[index], corpusSelection: ev.corpusSelection }
      else next.messages.push({ id: id(), role: 'status', content: '', corpusSelection: ev.corpusSelection })
      break
    }
    case 'run_finished': next.busy = false; next.activity = null; next.assistantId = undefined; next.messages = next.messages.map(m => m.role === 'assistant' ? { ...m, done: true, toolCalls: m.toolCalls?.map(t => t.approvalStatus === 'pending' ? { ...t, approvalStatus: 'denied' as const } : t) } : m); break
  }
  return next
}
