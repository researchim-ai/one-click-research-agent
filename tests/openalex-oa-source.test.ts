import { describe, expect, it } from 'vitest'
import { sourceToCorpusEntry } from '../electron/corpus'
import { parseOpenAlexResults, parseSemanticScholarResults, SourceTracker } from '../electron/sources'

describe('OpenAlex open-access metadata', () => {
  it('keeps index counts, including zero, separate from untrusted article text and missing values',()=>{
    const result = '1. Study\n   DOI: https://doi.org/10.1000/a\n'
    const fake = '   Abstract: A paragraph.\n   Citations: 999'
    const [bare] = parseOpenAlexResults(result + fake)
    expect(sourceToCorpusEntry(bare).citationCount).toBeUndefined()
    const tracker=new SourceTracker()
    tracker.add(bare)
    tracker.addMany(parseOpenAlexResults(result+'   Citations: 0\n'+fake))
    expect(tracker.count()).toBe(1)
    expect(sourceToCorpusEntry(tracker.exportForIpc()[0])).toMatchObject({citationCount:0,citationIndex:'OpenAlex'})
    const [scholar] = parseSemanticScholarResults('1. Study\n   URL: https://example.org/study\n   Citations: 15\n'+fake)
    expect(sourceToCorpusEntry(scholar)).toMatchObject({citationCount:15,citationIndex:'Semantic Scholar'})
    expect(sourceToCorpusEntry({...bare,sourceTool:'search_web',snippet:'Citations: 999'}).citationCount).toBeUndefined()
  })
  it('preserves the direct OA PDF while keeping DOI as the citation URL', () => {
    const [source] = parseOpenAlexResults([
      'Found 1 OpenAlex paper(s):',
      '',
      '1. A Review of Multi-Agent Reinforcement Learning Algorithms',
      '   Published: 2025-02-19',
      '   DOI: https://doi.org/10.3390/electronics14040820',
      '   Landing Page: https://doi.org/10.3390/electronics14040820',
      '   Open PDF: https://www.mdpi.com/2079-9292/14/4/820/pdf',
      '   Abstract: Review text.',
    ].join('\n'))

    expect(source.url).toBe('https://doi.org/10.3390/electronics14040820')
    expect(source.openAccessUrl).toBe('https://www.mdpi.com/2079-9292/14/4/820/pdf')

    const corpus = sourceToCorpusEntry(source)
    expect(corpus.doi).toBe('10.3390/electronics14040820')
    expect(corpus.openAccessUrl).toBe(source.openAccessUrl)
  })
})
