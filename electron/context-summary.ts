import { serviceFetch } from './service-http'
/** Bounded auxiliary inference. The deadline covers headers AND the response body. */
export async function requestContextSummary(url: string, prompt: string, maxTokens: number,
  signal?: AbortSignal, timeoutMs = 20000): Promise<string | null> {
  const abort = new AbortController()
  const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stopped = new Promise<null>(resolve => {
    onAbort = () => resolve(null)
    combined.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => { abort.abort(); resolve(null) }, timeoutMs)
  })
  try {
    if (combined.aborted) return null
    const operation = (async () => {
      const response = await serviceFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen', messages: [{ role: 'user', content: prompt }], temperature: 0.1,
          max_tokens: Math.max(256, maxTokens), chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none' }),
        signal: combined })
      if (!response.ok) return null
      const json: any = await response.json()
      const choice = json.choices?.[0]
      if (choice?.finish_reason && choice.finish_reason !== 'stop') return null
      const content = choice?.message?.content
      return typeof content === 'string' && content.trim().length >= 50 ? content : null
    })()
    return await Promise.race([operation, stopped])
  } catch { return null }
  finally {
    if (timer) clearTimeout(timer)
    if (onAbort) combined.removeEventListener('abort', onAbort)
  }
}
