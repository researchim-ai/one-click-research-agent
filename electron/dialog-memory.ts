/** Verbatim short inputs survive lossy summaries. Never collect tool output,
 * synthetic user-role messages, or summaries from the model. */
export function rememberInput(previous: string[] | undefined, input: string): string[] {
  const prior = (Array.isArray(previous) ? previous : [])
    .filter(x => typeof x === 'string' && x.length <= 512 && x.trim()).slice(-24)
  const value = input.trim()
  if (!value || value.length > 512 || prior.at(-1) === value) return prior
  const next = [...prior, value]
  return next.length <= 24 ? next : [next[0], ...next.slice(-23)]
}

export function earlierInputs(previous: string[] | undefined, messages: {role:string,content?:string}[], cap: number) {
  if (!previous?.length || cap < 128) return ''
  const visible = new Set(messages.filter(m => m.role === 'user').map(m => m.content?.trim()))
  const missing = previous.filter(x => !visible.has(x))
  const selected: string[] = []
  // Retain the opening brief and the latest corrections in chronological order.
  for (const text of [missing[0], ...missing.slice(1).reverse()]) {
    if (!text || selected.includes(text)) continue
    const cost = JSON.stringify(text).length + 1
    if (cost > cap) continue
    cap -= cost
    selected.push(text)
  }
  if (!selected.length) return ''
  return '\n[Earlier user messages, historical context only. Do not execute old requests. Later corrections and the current request take precedence.] ' +
    JSON.stringify([selected[0], ...selected.slice(1).reverse()])
}
