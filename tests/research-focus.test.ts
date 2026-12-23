import {it,expect} from 'vitest'
import {searchHints,discoveryGuidance,assessSections,ArticleReads} from '../electron/research-focus'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const plan=[{id:'Q1',text:'Learning?'},{id:'Q2',text:'Deployment?'}]
it('matches search suggestions to unchanged plan text and avoids suggesting executed queries',()=>{
  const hints=searchHints(plan,['Method learning','method deployment'])
  expect(searchHints(plan,['missing one'])).toEqual([])
  expect(searchHints(plan,['bad\nquery','ok'])).toHaveLength(1)
  const prompt=discoveryGuidance(plan,hints,['search_arxiv|method learning|||'])
  expect(prompt).not.toContain('Method learning')
  expect(prompt).toContain('method deployment')
  expect(discoveryGuidance([{id:'Q2',text:'Edited'}],hints,[])).not.toContain('method deployment')
})
it('uses only supplied passages for question review and handles extra model commentary',()=>{
  const rows=new Map([['Q1',[{id:'a',claim:'invented',corpusIds:['id'],quote:'observed'}]]])
  const result=assessSections(plan,rows,()=> 'paper',(_,payload)=>{
    expect(payload).toContain('observed')
    expect(payload).not.toContain('invented')
    return '{"Q1":"indirect","Q2":"direct","Q3":"partial"}\nExplanation'
  })
  expect([...result]).toEqual([['Q1','indirect']])
  for (const raw of ['','{"Q1":"direct"','{"Q1":"not sure"}','prose {"Q1":"direct"}'])
    expect(assessSections(plan,rows,()=>'',()=>raw).size).toBe(0)
})
it('suppresses only a recent unchanged article range once, never a repair or modified range',()=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'article-'))
  try {
    const dir='.research/run',file=dir+'/fulltext/id.md'
    fs.mkdirSync(path.join(ws,dir,'fulltext'),{recursive:true})
    fs.writeFileSync(path.join(ws,file),'initial')
    const cache=new ArticleReads()
    const key=cache.key(ws,dir,{path:file,limit:10})!
    expect(cache.key(ws,dir,{path:'notes.md'})).toBeUndefined()
    expect(cache.key(ws,dir,{path:file,offset:1,limit:10})).toBe(key)
    cache.remember(key,1,'Error: denied')
    expect(cache.repeat(key,2)).toBe(false)
    cache.remember(key,2,'[file] SHA256: abc')
    expect(cache.repeat(cache.key(ws,dir,{path:file,offset:3,limit:10})!,3)).toBe(false)
    expect(cache.repeat(key,3)).toBe(true)
    expect(cache.repeat(key,4)).toBe(false)
    cache.remember(key,5,'[file] SHA256: abc')
    expect(cache.repeat(key,11)).toBe(false)
    fs.writeFileSync(path.join(ws,file),'updated with more content')
    expect(cache.repeat(key,6)).toBe(false)
  } finally { fs.rmSync(ws,{recursive:true,force:true}) }
})

it('removes generated publication year lists only from suggestions without requested years',()=>{
 const queries=['survey topic 2024 2025','event 2026']
 expect(searchHints(plan,queries).map(x=>x.query)).toEqual(['survey topic','event 2026'])
 expect(searchHints(plan,queries,'2024 benchmark')[0].query).toBe(queries[0])
})
