import { beforeEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { executeTool } from '../electron/tools'

vi.mock('child_process', async original => ({ ...await original<typeof import('child_process')>(), execFileSync: vi.fn() }))
vi.mock('../electron/search-cache', () => ({ get: () => null, set: () => {} }))

const run = vi.mocked(execFileSync)
beforeEach(() => {
  run.mockReset().mockReturnValue('<feed></feed>')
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
it('retains the RAG subject in fallback searches instead of OR-ing generic terms',()=>{
 for (const query of ['retrieval-augmented generation errors survey','retrieval augmented generation diagnosis survey','RAG hallucination generation survey']){
  run.mockClear()
  executeTool('search_arxiv',{query},process.cwd())
  const broad=(run.mock.calls[1][1] as string[])[2]
  expect(broad).toMatch(/all:"retrieval[- ]augmented generation"/)
  expect(broad).toContain('all:survey')
  expect(broad).not.toContain('OR all:generation')
 }
})

it('keeps both the LLM domain and subject when broadening a survey request', () => {
  for (const query of ['extreme low-bit quantization LLM survey', 'large language models quantization survey']) {
    run.mockClear()
    executeTool('search_arxiv', { query, from_date: '2025-01-01', sort_by: 'submittedDate' }, process.cwd())
    const args = run.mock.calls[2][1] as string[]
    expect((run.mock.calls[1][1] as string[])[2]).toContain('(ti:quantization) AND (ti:survey)')
    expect(args[2]).toContain('(all:llm OR all:llms OR all:"large language models") AND (all:quantization) AND (ti:survey)')
    expect(args[2]).not.toContain('all:extreme')
    expect(args[2]).toContain('submittedDate:[202501010000 TO ')
    expect(args[4]).toBe('submittedDate')
  }
})
it('does not accept incidental review mentions in the first arXiv query',()=>{
 executeTool('search_arxiv',{query:'extreme low-bit quantization LLM survey review'},process.cwd())
 expect((run.mock.calls[0][1] as string[])[2]).toContain('(ti:survey OR ti:review)')
})

it('does not register an Atom error as an arXiv paper or broaden a rejected query',()=>{
  run.mockReturnValueOnce('<feed><entry><id>https://arxiv.org/api/errors#bad_query</id><title>Error</title></entry></feed>')
  expect(executeTool('search_arxiv',{query:'learning models survey'},process.cwd())).toMatch(/^Error: arXiv rejected/)
  expect(run).toHaveBeenCalledTimes(1)
})

it.each(['post-training quantization large language models 2-bit 4-bit quality speed','LLM quantization survey extreme low-bit weight activation'])('keeps the method when an exact query for %s has no results',query=>{
  executeTool('search_arxiv',{query,from_date:'2022-01-01',to_date:'2024-12-31'},process.cwd())
  const fallback=(run.mock.calls[1][1] as string[])[2]
  expect(fallback).toContain('all:"large language models") AND (')
  expect(fallback).toContain(query.includes('survey')?'ti:quantization':'all:quantization')
  expect(fallback).not.toContain('OR ti:weight')
  expect(fallback).toContain('submittedDate:[202201010000 TO 202412312359]')
})
