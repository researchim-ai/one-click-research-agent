import { it, expect, vi, afterEach } from 'vitest'
import { requestContextSummary } from '../electron/context-summary'
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
it('disables auxiliary thinking and leaves no deadline timer on success', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', async (_url: string, options: any) => {
    const body = JSON.parse(options.body)
    expect(body.chat_template_kwargs.enable_thinking).toBe(false); expect(body.reasoning_effort).toBe('none')
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'A grounded summary of earlier work with sources and unresolved questions.' } }] })
  })
  expect(await requestContextSummary('http://fixture.invalid', 'summarize', 300)).toContain('grounded summary')
  expect(vi.getTimerCount()).toBe(0)
})
it('bounds a stuck response body as well as a stuck request', async () => {
  vi.useFakeTimers(); let signal: AbortSignal | undefined
  vi.stubGlobal('fetch', async (_url: string, options: any) => {
    signal = options.signal
    return { ok: true, json: () => new Promise(() => {}) }
  })
  const pending = requestContextSummary('http://fixture.invalid', 'summarize', 300, undefined, 100)
  await vi.advanceTimersByTimeAsync(100)
  expect(await pending).toBeNull(); expect(signal?.aborted).toBe(true); expect(vi.getTimerCount()).toBe(0)
})
it('responds to parent cancellation even when a transport ignores its signal', async () => {
  vi.useFakeTimers(); vi.stubGlobal('fetch', () => new Promise(() => {}))
  const abort = new AbortController(), pending = requestContextSummary('http://fixture.invalid', 'summarize', 300, abort.signal)
  abort.abort(); expect(await pending).toBeNull(); expect(vi.getTimerCount()).toBe(0)
})
it('does not use a length-limited summary as completed memory', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ choices: [{ finish_reason: 'length', message: { content: 'X'.repeat(100) } }] }))
  expect(await requestContextSummary('http://fixture.invalid', 'summarize', 300)).toBeNull()
})
