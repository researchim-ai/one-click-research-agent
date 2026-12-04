/**
 * Text-based tool-call parser (fallback path).
 *
 * Native OpenAI-style `tool_calls` from the API are the primary mechanism. Some
 * local models (notably reasoning models like Qwen3) instead emit the call as text
 * in the VISIBLE response, or commit it inside the reasoning channel and leave the
 * visible content empty. This module recovers both shapes.
 *
 * Policy (enforced by the caller in agent.ts, not here): visible tool-call markup is
 * recovered; reasoning-channel markup is a bounded fallback managed by the caller.
 * This function parses committed shapes in document order and never interprets
 * tool-shaped JSON inside another call's XML/JSON arguments as a separate action.
 */

export interface ParsedToolCall {
  name: string
  args: Record<string, any>
}

/** Coerce a string argument value recovered from XML into its likely JSON type. */
export function coerceRecoveredToolValue(value: string): any {
  const trimmed = value.trim()
  if (/^-?\d+$/.test(trimmed)) return parseInt(trimmed, 10)
  if (/^(true|false)$/i.test(trimmed)) return /^true$/i.test(trimmed)
  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
    try { return JSON.parse(trimmed) } catch {}
  }
  return trimmed
}

/**
 * Extract tool calls written as text. Supports two shapes:
 *  1. XML:  <tool_call><function=NAME><parameter=KEY>VALUE</parameter>...</function></tool_call>
 *  2. JSON: {"name": "tool_name", "arguments": {...}}
 */
export function extractTextToolCalls(content: string,
  parameterType?: (tool: string, parameter: string) => string | undefined): ParsedToolCall[] {
  const results: { offset: number; end: number; call: ParsedToolCall }[] = []
  const xmlRanges: { start: number; end: number }[] = []
  if (!content) return []

  const xmlPattern = /<tool_call>\s*<function=(\w+)>([\s\S]*?)<\/function>\s*<\/tool_call>/g
  let match: RegExpExecArray | null
  while ((match = xmlPattern.exec(content)) !== null) {
    const name = match[1]
    const body = match[2]
    const args: Record<string, any> = Object.create(null)
    const paramRe = /<parameter=(\w+)>\s*([\s\S]*?)\s*<\/parameter>/g
    let pm: RegExpExecArray | null
    while ((pm = paramRe.exec(body)) !== null) {
      const value = pm[2].trim()
      // XML has no JSON scalar types. Respect the tool schema so paths/IDs/content
      // such as "0012", "true" or JSON document text remain strings.
      args[pm[1]] = parameterType?.(name, pm[1]) === 'string' ? value : coerceRecoveredToolValue(value)
    }
    if (name) {
      results.push({ offset: match.index, end: xmlPattern.lastIndex, call: { name, args } })
      xmlRanges.push({ start: match.index, end: xmlPattern.lastIndex })
    }
  }

  // A regex cannot balance nested arguments or distinguish braces inside strings.
  const jsonStart = /\{(?=\s*"(?:name|arguments)"\s*:)/g
  while ((match = jsonStart.exec(content)) !== null) {
    const start = match.index
    const xml = xmlRanges.find(range => start >= range.start && start < range.end)
    if (xml) { jsonStart.lastIndex = xml.end; continue }
    let depth = 0, quoted = false, escaped = false, end = -1
    for (let i = start; i < content.length; i++) {
      const ch = content[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') quoted = false
      } else if (ch === '"') quoted = true
      else if (ch === '{') depth++
      else if (ch === '}' && --depth === 0) { end = i + 1; break }
    }
    if (end < 0) continue
    jsonStart.lastIndex = end
    try {
      const value = JSON.parse(content.slice(start, end))
      if (typeof value.name === 'string' && value.name && value.arguments && typeof value.arguments === 'object' && !Array.isArray(value.arguments)) {
        results.push({ offset: start, end, call: { name: value.name, args: value.arguments } })
      }
    } catch { /* malformed candidates are not executable */ }
  }
  let coveredUntil = -1
  return results.sort((a, b) => a.offset - b.offset).filter(result => {
    if (result.offset < coveredUntil) return false
    coveredUntil = result.end
    return true
  }).map(result => result.call)
}
