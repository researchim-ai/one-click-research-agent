import {it,expect} from 'vitest'
import {normalizeSearxngResults} from '../electron/web-search-results'
it('rejects malformed redirects, non-web URLs and credentials before applying the result limit',()=>{
 const raw=[{url:'http:///go/v1/invalid',title:'bad redirect'},{url:'javascript:alert(1)'},{url:'https://user:password@example.org/'},{url:'https://example.org/a b'},{url:'https://docs.searxng.org/',title:'Documentation'},{url:'https://github.com/searxng/searxng'}]
 const results=normalizeSearxngResults(raw,1)
 expect(results).toHaveLength(1);expect(results[0].url).toBe('https://docs.searxng.org/');expect(results[0].title).toBe('Documentation')
})
it('deduplicates fragment variants while preserving provider evidence',()=>{
 const results=normalizeSearxngResults([{url:'https://example.org/a#one',engines:['bing'],content:'Snippet'},{url:'https://example.org/a#two'},{link:'https://example.org/b'}],5)
 expect(results).toHaveLength(2);expect(results[0]).toMatchObject({url:'https://example.org/a',engines:['bing'],content:'Snippet'});expect(results[1].url).toBe('https://example.org/b')
 expect(normalizeSearxngResults(null,5)).toEqual([])
})
it('enforces explicit site constraints before applying limits when providers ignore them',()=>{
 const urls=['https://iq-uv.com/','https://docs.astral.sh.example.org/uv/','https://example.org/?q=docs.astral.sh','https://docs.astral.sh/uvx','https://docs.astral.sh/uv/concepts/','https://github.com/astral-sh/uv'].map(url=>({url}))
 expect(normalizeSearxngResults(urls,1,'uv site:docs.astral.sh/uv')[0].url).toBe(urls[4].url)
 expect(normalizeSearxngResults(urls,10,'(site:ASTRAL.sh OR site:github.com/astral-sh/uv) -site:docs.astral.sh')).toEqual([urls[5]])
 expect(normalizeSearxngResults(urls,10,'site:docs.python.org uv')).toEqual([])
 expect(normalizeSearxngResults(urls,10,'uv -site:astral.sh')).toHaveLength(4)
})
