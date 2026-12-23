import type { EvidenceSaved } from './evidence'

// In-process only. Never serialize a write receipt into an LLM request or
// accept one from a saved transcript. Older replies stay visible on resume.
export const evidenceReceipt = Symbol('evidenceReceipt')
export const researchEffect = Symbol('researchEffect')
export interface ResearchEffect {
  report?: { dir:string; summary:string }
  searchPause?: import('./search-dispatch').SearchPause
  limitReached?: boolean
  sources?: number
  built?: boolean
  screened?: boolean
  audit?: { blockers: number, warnings: number }
}

/** Pure context projection. Authoritative research artifacts and in-flight durable
 * actions live outside this view. Never split a retained tool batch from its results.
 */
export interface ContextMessage {
  [researchEffect]?: ResearchEffect
  [evidenceReceipt]?: Parameters<EvidenceSaved>[0]
  role: string
  content?: string
  tool_calls?: any[]
  tool_call_id?: string
}
/** Observations about successful effects must be based on saved results, not intent. */
export function completedToolCalls(messages: readonly ContextMessage[], index: number): any[] {
  const calls = messages[index]?.role === 'assistant' ? messages[index].tool_calls ?? [] : []
  const replies: ContextMessage[] = []
  for (let i = index + 1; i < messages.length && messages[i].role === 'tool'; i++) replies.push(messages[i])
  return calls.filter(call => {
    const matching = replies.filter(reply => reply.tool_call_id === call.id)
    return matching.length === 1 && typeof matching[0].content === 'string'
      && !/^(?:Error\b|\[Denied)/i.test(matching[0].content)
  })
}
export function repairToolHistory(messages: readonly ContextMessage[]): ContextMessage[] {
  const result: ContextMessage[] = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const replies: ContextMessage[] = []
      while (i + 1 < messages.length && messages[i + 1].role === 'tool') replies.push(messages[++i])
      const counts = new Map<string, number>()
      for (const call of message.tool_calls) counts.set(call.id, (counts.get(call.id) ?? 0) + 1)
      const paired: any[] = [], pairedReplies: ContextMessage[] = [], unmatched: any[] = []
      const used = new Set<ContextMessage>()
      for (const call of message.tool_calls) {
        const matching = replies.filter(reply => reply.tool_call_id === call.id)
        let validArgs = false
        try {
          const args = typeof call.function?.arguments === 'string' ? JSON.parse(call.function.arguments) : call.function?.arguments
          validArgs = !!args && typeof args === 'object' && !Array.isArray(args)
        } catch { /* malformed historical arguments are observations, not active calls */ }
        if (typeof call.id === 'string' && call.id && typeof call.function?.name === 'string' && call.function.name
          && validArgs && counts.get(call.id) === 1 && matching.length === 1) {
          paired.push(call); pairedReplies.push(matching[0]); used.add(matching[0])
        } else unmatched.push(call)
      }
      if (paired.length) result.push({ ...message, tool_calls: paired }, ...pairedReplies)
      else if (message.content) result.push({ role: 'assistant', content: message.content })
      if (unmatched.length) result.push({ role: 'assistant', content:
        '[Historical tool exchange with unavailable or ambiguous outcome. Check artifacts before repeating side effects.]\n'
        + JSON.stringify(unmatched) })
      for (const reply of replies) if (!used.has(reply)) result.push({ role: 'assistant', content:
        `[Historical tool result without a unique matching call: ${reply.tool_call_id ?? 'unknown'}; observation only]\n${reply.content ?? ''}` })
    } else if (message.role === 'tool') {
      result.push({ role: 'assistant', content: `[Historical orphan tool result: ${message.tool_call_id ?? 'unknown'}; observation only]\n${message.content ?? ''}` })
    } else result.push(message)
  }
  return result
}
function groupsOfNormalized(messages: readonly ContextMessage[]): ContextMessage[][] {
  const groups: ContextMessage[][] = []
  for (let i = 0; i < messages.length; i++) {
    const group = [messages[i]]
    if (messages[i].role === 'assistant' && messages[i].tool_calls?.length) {
      while (i + 1 < messages.length && messages[i + 1].role === 'tool') group.push(messages[++i])
    }
    groups.push(group)
  }
  return groups
}
export function atomicContextGroups(messages: readonly ContextMessage[]): ContextMessage[][] {
  return groupsOfNormalized(repairToolHistory(messages))
}

/** For already normalized histories. With too few user turns, keep the latest two
 * atomic groups instead of walking beyond the end of the array or collapsing them.
 */
export function recentContextBoundary(messages: readonly ContextMessage[], turns: number, maxToolTurns?: number): number {
  // A single approved investigation may contain hundreds of tool exchanges.
  // Count whole assistant batches, never individual parallel replies.
  if (maxToolTurns && maxToolTurns > 0) {
    let batches = 0
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant' && messages[i].tool_calls?.length && ++batches === maxToolTurns)
        return Math.max(i, recentContextBoundary(messages, turns))
    }
  }
  let users = 0
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user' && ++users >= turns) return i
  const groups = groupsOfNormalized(messages)
  return Math.max(0, messages.length - groups.slice(-2).reduce((sum, group) => sum + group.length, 0))
}
export function partitionForSummary(messages: readonly ContextMessage[], turns: number) {
  const normalized = repairToolHistory(messages)
  const boundary = recentContextBoundary(normalized, turns)
  let latestUser = -1
  for (let i = normalized.length - 1; i >= 0; i--) if (normalized[i].role === 'user') { latestUser = i; break }
  const systems = normalized.filter(m => m.role === 'system')
  const old = normalized.filter((m, i) => m.role !== 'system' && i < boundary && i !== latestUser)
  const recent = normalized.filter((m, i) => m.role !== 'system' && (i >= boundary || i === latestUser))
  return { systems, old, recent }
}

export class ContextBudgetError extends Error {}
/** Keep system instructions, latest user and the latest complete tool exchange.
 * If those cannot fit, report it; never truncate system policy or send broken pairs.
 */
export function projectContextToBudget(messages: readonly ContextMessage[], budget: number,
  estimate: (messages: ContextMessage[]) => number): { messages: ContextMessage[]; droppedGroups: number; fits: boolean } {
  const groups = atomicContextGroups(messages)
  const protectedGroups = new Set<number>()
  let latestUser = -1, latestTools = -1, latestNonSystem = -1
  for (let i = 0; i < groups.length; i++) {
    if (groups[i].some(m => m.role === 'system')) protectedGroups.add(i)
    if (groups[i].some(m => m.role === 'user')) latestUser = i
    if (groups[i][0]?.tool_calls?.length) latestTools = i
    if (groups[i].some(m => m.role !== 'system')) latestNonSystem = i
  }
  if (latestUser >= 0) protectedGroups.add(latestUser)
  const latest = latestTools > latestUser ? latestTools : latestNonSystem
  if (latest >= 0) for (let i = latest; i < groups.length; i++) protectedGroups.add(i)
  const optional = groups.map((_, i) => i).filter(i => !protectedGroups.has(i))
  const candidate = (drop: number) => {
    const keep = new Set([...protectedGroups, ...optional.slice(drop)])
    return groups.flatMap((group, i) => keep.has(i) ? group : [])
  }
  const minimal = candidate(optional.length)
  if (estimate(minimal) > budget) return { messages: minimal, droppedGroups: optional.length, fits: false }
  let low = 0, high = optional.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (estimate(candidate(middle)) <= budget) high = middle
    else low = middle + 1
  }
  return { messages: candidate(low), droppedGroups: low, fits: true }
}
