import {it,expect} from 'vitest'
import { SearchDispatch } from '../electron/search-dispatch'
import { researchSearchSignature } from '../electron/research-workflow'
import { applyChatEvent,emptyChat } from '../src/utils/agent-chat-state'
import { countCalls } from '../src/utils/tool-activity'
import { buildRunTimeline } from '../src/hooks/useRunActivity'

const query={query:'V-JEPA survey',from_date:'2024-01-01',to_date:'2026-12-16',max_results:4,output_dir:'.research/run'}
it('deduplicates equivalent deferred queries, checks permission again and only retries once',()=>{
 const d=new SearchDispatch(),pause={retryAt:500,skipped:true}
 d.pause(query,pause)
 d.pause({...query,query:' v‑JEPA   survey '},pause)
 expect(d.takeReady(499,()=>true)).toBeUndefined()
 expect(d.takeReady(500,()=>false)).toBeUndefined()
 expect(d.takeReady(501,()=>true)).toMatchObject({max_results:4,from_date:query.from_date,to_date:query.to_date})
 d.pause(query,pause)
 expect(d.takeReady(999,()=>true)).toBeUndefined()
 const key=(a:object)=>researchSearchSignature('search_arxiv',{...query,...a})
 expect(key({start:10})).not.toBe(key({}))
 expect(key({sort_order:'ascending'})).not.toBe(key({}))
 expect(key({from_date:'2025-01-01'})).not.toBe(key({}))
})
it('avoids replaying resolved queries, incompatible syntax and unavailable OpenAlex',()=>{
 const d=new SearchDispatch()
 d.pause(query,{retryAt:1,skipped:false})
 d.resolve(query)
 expect(d.takeReady(2,()=>true)).toBeUndefined()
 expect(d.alternative({...query,start:1},2)).toBeUndefined()
 expect(d.alternative({...query,query:'ti:JEPA'},2)).toBeUndefined()
 d.pauseOpenAlex(55)
 expect(d.alternative(query,54)).toBeUndefined()
 expect(d.alternative({...query,sort_by:'relevance'},55)).toEqual({...query,open_pdf:true})
})
it('distinguishes skipped, recovered and failed searches after persistence',()=>{
 let state=emptyChat()
 for(const searchDisposition of ['skipped','recovered',undefined] as const){
   const name='search_arxiv'
   state=applyChatEvent(state,{type:'tool_call',name,args:query})
   state=applyChatEvent(state,{type:'tool_outcome',name,toolOutcome:{content:'Error: HTTP 429',isError:true}})
   state=applyChatEvent(state,{type:'tool_result',name,searchDisposition,result:searchDisposition==='recovered'?'OpenAlex results':'Error: HTTP 429'})
 }
 const messages=JSON.parse(JSON.stringify(state.messages))
 expect(countCalls(messages[0].toolCalls,false)).toMatchObject({total:3,ok:0,skipped:1,recovered:1,failed:1})
 expect(buildRunTimeline(messages,false).map(s=>s.status)).toEqual(['skipped','recovered','failed'])
})
