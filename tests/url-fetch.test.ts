import { it, expect } from 'vitest'
import { htmlToPage } from '../electron/url-fetch'

it.each(['markdown','text'] as const)('extracts mathematical metrics once in %s without changing numbers or flattening exponents',format=>{
  const html=`<html><title>Observed study</title><article><h1>Observed results</h1><p>${'The study measures agent throughput and reports its experimental settings. '.repeat(12)}</p><p>We achieve <math><semantics><mrow><mn>2.1</mn><mo>×</mo></mrow><annotation encoding="application/x-tex">2.1\\times</annotation></semantics></math> throughput at <math><semantics><mn>64</mn><annotation encoding="application/x-tex">64</annotation></semantics></math> games per thread. The bound is <math><semantics><msup><mi>n</mi><mn>2</mn></msup><annotation encoding="application/x-tex">n^2</annotation></semantics></math>.</p></article></html>`
  const page=htmlToPage(html,'https://example.invalid/study','text/html',format,'https://example.invalid/study')
  expect(page.content).toContain('2.1× throughput at 64 games per thread')
  expect(page.content).not.toContain('6464');expect(page.content).not.toContain('2.1×2.1')
  expect(page.content).toContain('n^2');expect(page.content).not.toContain('n2n^2')
})
