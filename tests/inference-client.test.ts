import { afterEach, it, expect, vi } from 'vitest'

afterEach(() => vi.unstubAllGlobals())

function streamed(text: string) {
  const bytes = new TextEncoder().encode(text)
  return new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
    controller.close()
  } }))
}

it('preserves split UTF-8, tool argument deltas and final server timing/usage', async () => {
  // @ts-expect-error Runtime CLI module is deliberately plain Node JavaScript.
  const { streamChat } = await import('../scripts/inference-client.mjs')
  const chunks = [
    { choices: [{ delta: { content: 'Данные', tool_calls: [{ index: 0, id: 'tc-1', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"input.txt"}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { completion_tokens: 9, prompt_tokens: 42 }, timings: { predicted_per_second: 73 } },
  ]
  vi.stubGlobal('fetch', vi.fn(async () => streamed(chunks.map(c => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n')))
  const result = await streamChat('http://fixture.invalid', { messages: [] })
  expect(result.content).toBe('Данные')
  expect(JSON.parse(result.toolCalls[0].function.arguments)).toEqual({ path: 'input.txt' })
  expect(result.usage.completion_tokens).toBe(9)
  expect(result.timings.predicted_per_second).toBe(73)
  expect(result.finishReason).toBe('tool_calls')
})

it('fails a cut-off stream instead of counting partial output as a successful run', async () => {
  // @ts-expect-error Runtime CLI module is deliberately plain Node JavaScript.
  const { streamChat } = await import('../scripts/inference-client.mjs')
  vi.stubGlobal('fetch', vi.fn(async () => streamed('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')))
  await expect(streamChat('http://fixture.invalid', { messages: [] })).rejects.toThrow('Incomplete SSE')
})
