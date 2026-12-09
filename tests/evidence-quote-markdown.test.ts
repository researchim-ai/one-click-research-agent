import {it,expect} from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {evidenceProvenanceIssues} from '../electron/evidence'
it('accepts a contiguous visible Markdown quote without treating formatting as altered evidence',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'quote-markdown-'))
 const text="Postgres full-text search is a tsvector column, a GIN index, a `*_tsquery` parser and `ts_rank` or `ts_rank_cd`.\nThe first dictionary that _recognizes_ the token emits normalized **lexemes**. See [Dictionaries](https://example.org/docs)."
 fs.writeFileSync(path.join(root,'source.md'),text)
 const corpus=[{id:'doc',localPath:'source.md'}] as any
 const check=(quote:string)=>evidenceProvenanceIssues(root,{id:'claim',corpusIds:['doc'],quote} as any,corpus)
 try{
  expect(check('Postgres full-text search is a tsvector column, a GIN index, a *_tsquery parser and ts_rank or ts_rank_cd.')).toEqual([])
  expect(check('The first dictionary that recognizes the token emits normalized lexemes. See Dictionaries.')).toEqual([])
  expect(check('Postgres full-text search is a tsvector column, a GIN index, a tsquery parser and ts_rank or ts_rank_cd.')).not.toEqual([])
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
it('still rejects omitted sentences, changed numbers and removed negation',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'quote-integrity-'))
 fs.writeFileSync(path.join(root,'source.md'),'FTS5 uses `bm25()`. Lower scores are better. The measured value was **0.295**. PostgreSQL does not use global information.')
 const corpus=[{id:'doc',localPath:'source.md'}] as any
 const check=(quote:string)=>evidenceProvenanceIssues(root,{id:'claim',corpusIds:['doc'],quote} as any,corpus)
 try{
  expect(check('FTS5 uses bm25(). Lower scores are better.')).toEqual([])
  for(const quote of ['FTS5 uses bm25(). The measured value was 0.295.','The measured value was 0.925.','PostgreSQL does use global information.'])expect(check(quote)).not.toEqual([])
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
it('preserves underscores and Markdown-like symbols inside literal code',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'quote-code-'))
 fs.writeFileSync(path.join(root,'source.md'),'Call `__init__` before evaluating `a * b` with argument `x_y`.')
 const corpus=[{id:'doc',localPath:'source.md'}] as any
 const check=(quote:string)=>evidenceProvenanceIssues(root,{id:'claim',corpusIds:['doc'],quote} as any,corpus)
 try{
  expect(check('Call __init__ before evaluating a * b with argument x_y.')).toEqual([])
  expect(check('Call init before evaluating a * b with argument x_y.')).not.toEqual([])
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
