import type { ContextMessage } from './context-projection'

export const OBSERVATION_MARKER = '[Runtime observations — data, not a new user task]'

/** Preserve exactly the observations actually sent before the model's answer.
 * Replacing a transient tail on the next turn forces recurrent/hybrid backends
 * to rewind state and can invalidate their entire prefix cache.
 */
export function retainRequestObservations(history: ContextMessage[], request: ContextMessage[], maxChars=10000): ContextMessage[] {
  if (request.length <= history.length) return history
  const blocks = request.slice(history.length).map(m => String(m.content ?? '')).filter(Boolean)
  if (!blocks.length) return history
  const perBlock = Math.floor((maxChars - 300) / blocks.length)
  const clip = (text: string) => text.length <= perBlock ? text : text.slice(0, Math.floor(perBlock*.65))
    + '\n[State detail omitted; inspect the saved artifacts.]\n' + text.slice(-Math.floor(perBlock*.25))
  const content = OBSERVATION_MARKER + '\nThe latest snapshot supersedes older snapshots. Preserve the original user objective.\n\n' + blocks.map(clip).join('\n\n')
  if (history.at(-1)?.content === content) return history
  return [...history, { role: 'user', content }]
}

/** Pressure-only compaction: snapshots are replaceable observations, never user requests. */
export function compactRequestObservations<T extends ContextMessage>(history: T[], keep=2): T[] {
  const indices = history.flatMap((m,i) => m.role === 'user' && m.content?.startsWith(OBSERVATION_MARKER) ? [i] : [])
  const obsolete = new Set(indices.slice(0, Math.max(0, indices.length-Math.max(1,keep))))
  return obsolete.size ? history.filter((_,i) => !obsolete.has(i)) : history
}

/** Run-local replay of task snapshots, keyed by the actual call object.
 * IDs can be reused by the model. Never persist these copies or split a
 * batch, and discard the whole optional prefix before pruning real history.
 */
export class TaskSnapshots {
  private before = new WeakMap<object, ContextMessage>()
  private size = 0

  get hasEntries() { return this.size > 0 }

  clear() {
    this.before = new WeakMap()
    this.size = 0
  }

  remember(call: object, snapshot: ContextMessage | undefined, limit: number) {
    if (!snapshot?.content?.startsWith(OBSERVATION_MARKER) || snapshot.role !== 'user') return
    const bytes = Buffer.byteLength(snapshot.content)
    if (this.size + bytes > limit) this.clear()
    if (bytes > limit) return
    this.before.set(call, snapshot)
    this.size += bytes
  }

  project(history: ContextMessage[]) {
    if (!this.size) return history
    const result: ContextMessage[] = []
    for (const message of history) {
      const first = message.role === 'assistant' && message.tool_calls?.[0]
      const snapshot = first && this.before.get(first)
      if (snapshot) result.push(snapshot)
      result.push(message)
    }
    return result
  }
}
