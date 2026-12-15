import { it, expect } from 'vitest'
import { htmlToPage } from '../electron/url-fetch'

it.each(['markdown','text'] as const)('extracts mathematical metrics once in %s without changing numbers or flattening exponents',format=>{
  const html=`<html><title>Observed study</title><article><h1>Observed results</h1><p>${'The study measures agent throughput and reports its experimental settings. '.repeat(12)}</p><p>We achieve <math><semantics><mrow><mn>2.1</mn><mo>×</mo></mrow><annotation encoding="application/x-tex">2.1\\times</annotation></semantics></math> throughput at <math><semantics><mn>64</mn><annotation encoding="application/x-tex">64</annotation></semantics></math> games per thread. The bound is <math><semantics><msup><mi>n</mi><mn>2</mn></msup><annotation encoding="application/x-tex">n^2</annotation></semantics></math>.</p></article></html>`
  const page=htmlToPage(html,'https://example.invalid/study','text/html',format,'https://example.invalid/study')
  expect(page.content).toContain('2.1× throughput at 64 games per thread')
  expect(page.content).not.toContain('6464');expect(page.content).not.toContain('2.1×2.1')
  expect(page.content).toContain('n^2');expect(page.content).not.toContain('n2n^2')
})

it('preserves measurement units, grouped headers and row labels in scholarly tables',()=>{
  const html='<article><p>'+'Results from the experiment are summarized below. '.repeat(15)+'</p><table><caption>Table 4. RTX 5080</caption><thead><tr><th rowspan="2">Model</th><th colspan="2">Inference</th></tr><tr><th>sec/token ↓</th><th>tok/s ↑</th></tr></thead><tbody><tr><td rowspan="2">Llama 2 13B</td><td>0.0152</td><td>66</td></tr><tr><td>0.0167</td><td>60</td></tr></tbody></table></article>'
  const page=htmlToPage(html,'https://example.invalid/study','text/html','markdown','https://example.invalid/study')
  expect(page.content).toContain('Table 4. RTX 5080')
  expect(page.content).toContain('| Model | Inference / sec/token ↓ | Inference / tok/s ↑ |')
  expect(page.content).toContain('| Llama 2 13B | 0.0152 | 66 |\n| Llama 2 13B | 0.0167 | 60 |')
})

it.each(['markdown','text'] as const)('keeps LaTeXML model groups with plain td headers in %s',format=>{
  const rows = [
    ['Model','Method','Bits','sec/token ↓','tok/s ↑'],
    ['Llama 2 7B','FP16','16','0.0162','61'],['','QuIP# (RHT)','4','0.0100','100'],
    ['Llama 2 13B','FP16','16','OOM','OOM'],['','QuIP# (RHT)','4','0.0152','66'],
  ]
  const html='<article><p>'+'Results from the experiment are summarized below. '.repeat(15)+'</p><table class="ltx_tabular">'+rows.map(row=>'<tr><td>'+row.join('</td><td>')+'</td></tr>').join('')+'</table></article>'
  const page=htmlToPage(html,'https://example.invalid/study','text/html',format,'https://example.invalid/study')
  expect(page.content).toContain('| Model | Method | Bits | sec/token ↓ | tok/s ↑ |')
  expect(page.content).toContain('| Llama 2 13B | QuIP# (RHT) | 4 | 0.0152 | 66 |')
})

it('separates a numeric baseline placed inside a LaTeXML header',()=>{
  const html='<article><p>'+'Results from the experiment are summarized below. '.repeat(15)+'</p><table class="ltx_tabular"><thead><tr><td>WBits</td><td>Wiki↓</td><td>C4↓</td></tr><tr><td>16</td><td>3.319</td><td>5.709</td></tr></thead><tbody><tr><td>4</td><td>3.596</td><td>5.905</td></tr></tbody></table></article>'
  const page=htmlToPage(html,'https://example.invalid/study','text/html','markdown','https://example.invalid/study')
  expect(page.content).toContain('| WBits | Wiki↓ | C4↓ |\n| --- | --- | --- |\n| 16 | 3.319 | 5.709 |')
})
