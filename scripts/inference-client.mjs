import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'

export async function serverJson(baseUrl, route, body, timeoutMs = 10000) {
  const response = await fetch(baseUrl.replace(/\/$/, '') + route, {
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`${route}: HTTP ${response.status}: ${(await response.text()).slice(0, 1000)}`)
  return response.json()
}

export async function streamChat(baseUrl, body, timeoutMs = 180000) {
  const start = performance.now()
  const response = await fetch(baseUrl.replace(/\/$/, '') + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`chat: HTTP ${response.status}: ${(await response.text()).slice(0, 1000)}`)
  if (!response.body) throw new Error('Empty streaming body')
  let content = '', reasoning = '', usage = null, timings = null, firstTokenMs = null, finishReason = null
  let buffer = '', done = false
  const tools = new Map(), decoder = new TextDecoder()
  const consume = (line) => {
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (data === '[DONE]') { done = true; return }
    if (!data) return
    const chunk = JSON.parse(data)
    if (chunk.error) throw new Error(`Streaming error: ${JSON.stringify(chunk.error)}`)
    usage = chunk.usage ?? usage
    timings = chunk.timings ?? timings
    const choice = chunk.choices?.[0], delta = choice?.delta
    finishReason = choice?.finish_reason ?? finishReason
    if (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length) firstTokenMs ??= performance.now() - start
    content += delta?.content ?? ''
    reasoning += delta?.reasoning_content ?? ''
    for (const tc of delta?.tool_calls ?? []) {
      const current = tools.get(tc.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
      if (tc.id) current.id = tc.id
      current.function.name += tc.function?.name ?? ''
      current.function.arguments += tc.function?.arguments ?? ''
      tools.set(tc.index, current)
    }
  }
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true })
    const lines = buffer.split('\n'); buffer = lines.pop() ?? ''
    for (const line of lines) consume(line.trim())
  }
  buffer += decoder.decode()
  if (buffer.trim()) consume(buffer.trim())
  if (!done || !finishReason) throw new Error('Incomplete SSE stream: missing completion marker or finish_reason')
  const elapsedMs = performance.now() - start
  const toolCalls = [...tools.values()]
  return { content, reasoning, toolCalls, usage, timings, firstTokenMs, elapsedMs, finishReason,
    outputSha256: createHash('sha256').update(JSON.stringify({ content, reasoning, toolCalls })).digest('hex'),
    endToEndTokensPerSecond: usage?.completion_tokens ? usage.completion_tokens * 1000 / elapsedMs : null }
}
