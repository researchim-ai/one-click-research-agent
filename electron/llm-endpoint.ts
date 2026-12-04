import { AsyncLocalStorage } from 'node:async_hooks'

const endpoint = new AsyncLocalStorage<string>()

export function normalizeLlmBase(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/v1\/chat\/completions$/, '')
}

/** Auxiliary tool requests must use the same server as their agent run. */
export function getLlmBase(): string {
  return endpoint.getStore() ?? 'http://127.0.0.1:7863'
}

export function withLlmEndpoint<T>(url: string, operation: () => T): T {
  return endpoint.run(normalizeLlmBase(url), operation)
}
