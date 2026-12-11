import { beforeEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { executeTool } from '../electron/tools'
import { AdaptiveThrottle } from '../electron/host-resilience'

vi.mock('child_process', async original => ({ ...await original<typeof import('child_process')>(), execFileSync: vi.fn() }))
vi.mock('../electron/search-cache', () => ({ get: () => null, set: () => {} }))

const run = vi.mocked(execFileSync)
beforeEach(() => {
  run.mockReset().mockReturnValue('<feed></feed>')
  vi.spyOn(AdaptiveThrottle.prototype, 'current').mockReturnValue(0)
})

it('keeps subject phrases, dates and date ordering when broadening a recent arXiv search', () => {
  const result = executeTool('search_arxiv', {
    query: 'artificial intelligence machine learning breakthroughs', from_date: '2026-11-30',
    to_date: '2026-12-07', sort_by: 'submittedDate', max_results: 2,
  }, process.cwd())
  expect(run).toHaveBeenCalledTimes(2)
  const [strict, broad] = run.mock.calls.map(call => call[1] as string[])
  expect(strict[2]).toContain('all:breakthroughs')
  expect(broad[2]).toContain('all:"artificial intelligence" OR all:"machine learning"')
  expect(broad[2]).not.toContain('breakthroughs')
  for (const args of [strict, broad]) {
    expect(args[2]).toContain('submittedDate:[202611300000 TO 202612072359]')
    expect(args[4]).toBe('submittedDate')
  }
  expect(result).toContain('in the requested date range')
})

it('rejects invalid explicit bounds rather than silently replacing them with inferred dates', () => {
  expect(executeTool('search_arxiv', { query: 'FlashAttention today', from_date: 'invalid' }, process.cwd())).toContain('Error: from_date')
  expect(executeTool('search_arxiv', { query: 'FlashAttention', from_date: '2026-12-08', to_date: '2026-12-07' }, process.cwd())).toContain('from_date cannot be later')
  expect(run).not.toHaveBeenCalled()
})

it('uses concrete arXiv API dates when only one bound is provided', () => {
  const utcDay = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  executeTool('search_arxiv', { query: 'FlashAttention', from_date: '2024-01-01' }, process.cwd())
  executeTool('search_arxiv', { query: 'FlashAttention', to_date: '2025-01-01' }, process.cwd())
  expect(run.mock.calls.map(call => (call[1] as string[])[2])).toEqual([
    `(all:flashattention) AND submittedDate:[202401010000 TO ${utcDay}2359]`,
    '(all:flashattention) AND submittedDate:[190001010000 TO 202501012359]',
  ])
})
