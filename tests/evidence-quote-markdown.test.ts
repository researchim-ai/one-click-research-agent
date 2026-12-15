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
it('does not count the title alone as a supporting passage',()=>{
 const title='A Survey of Retrieval and Generation'
 const corpus=[{id:'doc',title,snippet:title+'\nWe tested four retrieval methods.'}] as any
 const check=(quote:string)=>evidenceProvenanceIssues('.', {id:'claim',corpusIds:['doc'],quote} as any,corpus)
 expect(check(title).join(' ')).toContain('source title')
 expect(check('We tested four retrieval methods.')).toEqual([])
})
it('recognizes PDF word wraps without erasing negation, numeric ranges or inline hyphens',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'quote-pdf-'))
 const body='18,000 nat-\nurally generated responses did not improve Top-5 doc-\r\nument retrieval. Range 1-\n2.'
 const file=path.join(root,'source.md')
 const check=(quote:string)=>evidenceProvenanceIssues(root,{id:'claim',corpusIds:['doc'],quote} as any,[{id:'doc',localPath:'source.md'}] as any)
 try{
  fs.writeFileSync(file,'# Paper\n\nSource: https://example.org\nOpen-access PDF: https://example.org/p.pdf\nPages: 17\n\n---\n\n'+body)
  const quote='18,000 naturally generated responses did not improve Top-5 document retrieval.'
  expect(check(quote)).toEqual([])
  expect(check(body)).toEqual([])
  expect(check('Range 1-2.')).toEqual([])
  expect(check('Range 1-3.')).not.toEqual([])
  for(const changed of [quote.replace(' not',''),quote.replace('18','19'),quote.replace('Top-5','Top5'),'Range 12.']) expect(check(changed)).not.toEqual([])
  fs.appendFileSync(file,'\nWe did not com-\nplete the fine-\ntuning in 12 min-\nutes.')
  fs.appendFileSync(file,'\nMeasured accuracy at 2-\nbit quantization.')
  expect(check('Measured accuracy at 2-bit quantization.')).toEqual([])
  expect(check('Measured accuracy at 4-bit quantization.')).not.toEqual([])
  expect(check('Measured accuracy at 2bit quantization.')).not.toEqual([])
  const mixed='We did not complete the fine-tuning in 12 minutes.'
  expect(check(mixed)).toEqual([])
  for(const changed of [mixed.replace('12','13'),mixed.replace(' not',''),mixed.replace('complete','com-plete-')])expect(check(changed)).not.toEqual([])
  fs.writeFileSync(file,body)
  expect(check(quote)).not.toEqual([])
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
it('recognizes escaped underscores in exported Markdown prose only',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'quote-escape-'))
 const file=path.join(root,'paper.md')
 const check=(quote:string)=>evidenceProvenanceIssues(root,{corpusIds:['doc'],quote} as any,[{id:'doc',localPath:'paper.md'}] as any)
 const body='Evaluation of llama\\_2 showed no improvement. Literal `code\\_2`.'
 try{
  fs.writeFileSync(file,'Title: Paper\nFormat: markdown\n\n---\n\n'+body)
  expect(check('Evaluation of llama_2 showed no improvement.')).toEqual([])
  for(const changed of ['llama_3 showed no improvement.', 'llama_2 showed improvement.', 'Literal code_2.'])expect(check(changed)).not.toEqual([])
  fs.writeFileSync(file,body)
  expect(check('Evaluation of llama_2 showed no improvement.')).not.toEqual([])
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})

it('unescapes a mathematical star only in exported Markdown prose', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quote-star-'))
  const header = 'Title: Study\nFormat: markdown\n'
  const source = 'Above d\\* the score did not exceed 12.'
  const quote = 'Above d* the score did not exceed 12.'
  const check = (text: string) => evidenceProvenanceIssues(root, {id:'claim', corpusIds:['doc'], quote:text} as any,
    [{id:'doc',localPath:'source.md'}] as any)
  try {
    fs.writeFileSync(path.join(root,'source.md'), header + source)
    expect(check(quote)).toEqual([])
    for (const token of ['*', 'not ', '2']) expect(check(quote.replace(token,''))).not.toEqual([])
    for (const text of [source, header + '`' + source + '`', header + source.replace('\\*','\\\\*')]) {
      fs.writeFileSync(path.join(root,'source.md'), text)
      expect(check(quote)).not.toEqual([])
    }
  } finally { fs.rmSync(root,{recursive:true,force:true}) }
})
