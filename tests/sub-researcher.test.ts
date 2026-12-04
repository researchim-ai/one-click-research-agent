import { it, expect, vi, afterEach } from 'vitest'
import { runSubResearcher } from '../electron/sub-researcher'
import { getSourceTracker } from '../electron/sources'

afterEach(()=>vi.unstubAllGlobals())
it('enforces total tool-call budget, source whitelist and canonical citation IDs across multi-call turns',async()=>{
  const session='sub-budget-test';getSourceTracker(session).clear()
  getSourceTracker(session).add({title:'Existing parent source',url:'https://existing.invalid',sourceTool:'search_web'})
  const bodies:any[]=[], executor=vi.fn(()=> '1. New source\nURL: https://new.invalid/source\nSnippet: Observed result, not a full-text read.')
  vi.stubGlobal('fetch',vi.fn(async(url,options)=>{
    expect(url).toBe('http://fixture.invalid/v1/chat/completions')
    const body=JSON.parse(options.body);bodies.push(body)
    expect(options.signal).toBeInstanceOf(AbortSignal)
    if(bodies.length===1)return Response.json({usage:{completion_tokens:100},choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:
      ['search_pubmed','search_web','search_web','search_web'].map((name,i)=>({id:String(i),type:'function',function:{name,arguments:JSON.stringify({query:'question',max_results:500})}}))}}]})
    return Response.json({usage:{completion_tokens:50},choices:[{finish_reason:'stop',message:{role:'assistant',content:'Discovery lead [2]; full text was not read.'}}]})
  }))
  const r=await runSubResearcher({task:'Find discovery leads',maxIters:2,parentSessionId:session,apiUrl:'http://fixture.invalid/v1/chat/completions',allowedSearchTools:['search_web']},executor)
  expect(executor).toHaveBeenCalledTimes(2)
  expect(executor.mock.calls.every((args:any[])=>args[0]==='search_web'&&args[1].max_results===10)).toBe(true)
  expect(r.status).toBe('completed');expect(r.sourcesAdded).toBe(1)
  expect(bodies[1].messages.filter((m:any)=>m.role==='tool').map((m:any)=>m.content).join('\n')).toContain('[2] New source')
  expect(bodies[1].tools).toEqual([])
  expect(bodies[0].reasoning_effort).toBe('none')
})
it('treats a length-truncated final answer as partial',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({usage:{completion_tokens:128},choices:[{finish_reason:'length',message:{role:'assistant',content:'Incomplete report'}}]})))
  const r=await runSubResearcher({task:'Question',maxIters:1,budgetTokens:128,parentSessionId:'sub-truncated',apiUrl:'http://fixture.invalid'},()=> '')
  expect(r.status).toBe('partial')
})
