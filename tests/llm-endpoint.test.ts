import { expect, it } from 'vitest'
import { getLlmBase, normalizeLlmBase, withLlmEndpoint } from '../electron/llm-endpoint'

it('keeps auxiliary LLM endpoints scoped across asynchronous runs and restores the desktop default', async () => {
  expect(normalizeLlmBase(' http://localhost:123/v1/chat/completions/ ')).toBe('http://localhost:123')
  const [a, b] = await Promise.all([
    withLlmEndpoint('http://localhost:123/', async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      return getLlmBase()
    }),
    withLlmEndpoint('http://localhost:456/v1/chat/completions', async () => {
      await Promise.resolve()
      return getLlmBase()
    }),
  ])
  expect(a).toBe('http://localhost:123')
  expect(b).toBe('http://localhost:456')
  expect(getLlmBase()).toBe('http://127.0.0.1:7863')
})
