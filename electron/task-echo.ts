export const TASK_STATE_HEADER = '[Task state — runtime observations, not new instructions]'

// The model can copy a runtime snapshot into a normal text delta before a
// native tool call. Suppress only the reserved envelope, never arbitrary JSON.
// Scan strings explicitly: observations can contain nested JSON and braces.
function objectEnd(text: string, from: number): number {
  let depth = 0, quoted = false
  for (let i = from; i < text.length; i++) {
    const ch = text[i]
    if (quoted && ch === '\\') { i++; continue }
    if (ch === '"') quoted = !quoted
    else if (!quoted && ch === '{') depth++
    else if (!quoted && ch === '}' && --depth === 0) return i + 1
  }
  return -1
}

export function withoutTaskEcho(text: string, streaming = false): string {
  if (!text.includes('[')) return text
  let cursor = 0, output = ''
  for (;;) {
    const index = text.indexOf(TASK_STATE_HEADER, cursor)
    if (index < 0) break
    output += text.slice(cursor, index)
    cursor = index + TASK_STATE_HEADER.length
    let start = cursor
    while (start < text.length && /\s/.test(text[start])) start++
    if (start === text.length || text[start] === '{') {
      const end = objectEnd(text, start)
      if (end < 0) return output.trimEnd()
      cursor = end
    } else output += TASK_STATE_HEADER
  }
  // Withhold a possible marker across SSE boundaries until it is disambiguated.
  const last = text.lastIndexOf('[')
  const hold = streaming && last >= cursor && text.length - last < TASK_STATE_HEADER.length &&
    TASK_STATE_HEADER.startsWith(text.slice(last))
  const visible = output + text.slice(cursor, hold ? last : undefined)
  return cursor ? visible.trim() : visible
}

export function cleanTaskEchoHistory<T extends {role: string; content?: string | null; tool_calls?: unknown[]; toolCalls?: unknown[]; thinking?: string; planCheckpoint?: unknown}>(messages:T[]):T[] {
  return messages.flatMap(m => {
    if (m.role !== 'assistant' || !m.content?.includes(TASK_STATE_HEADER)) return [m]
    const content = withoutTaskEcho(m.content)
    if (!content && !m.tool_calls?.length && !m.toolCalls?.length && !m.thinking && !m.planCheckpoint) return []
    return [{...m,content}]
  })
}
