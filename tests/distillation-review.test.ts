import { expect, it } from 'vitest'
import { PASS_MARKER, reviewRequest, reviewedAssistant, assistantSse } from '../scripts/distillation/review.mjs'
import { assistantFromSse } from '../scripts/distillation/data.mjs'
import { captureScope } from '../scripts/distillation/capture.mjs'
const tools=[{type:'function',function:{name:'read_file',parameters:{type:'object',properties:{path:{type:'string'}}}}}]
const proposal={role:'assistant',content:'Проверю файл.',tool_calls:[{id:'p1',type:'function',function:{name:'read_file',arguments:{path:'a.py'}}}]}
it('keeps reviewer guidance and unexecuted drafts out of the original student request',()=>{
 const body={messages:[{role:'system',content:'Application policy'},{role:'user',content:'Task'}],tools,max_tokens:2048,stream:true}
 const before=structuredClone(body),review=reviewRequest(body,proposal)
 expect(body).toEqual(before)
 expect(review.messages[0].content).toContain('Application policy')
 expect(review.messages.at(-1)?.content).toContain('Private unexecuted candidate')
 expect(review.tools).toBeUndefined()
 expect(review.messages.at(-1)?.content).toContain('read_file')
 expect(review.response_format).toEqual({type:'json_object'})
 expect(review.stream).toBe(false)
})
it('passes useful student actions unchanged and never emits the private pass marker',()=>{
 const accepted=reviewedAssistant(proposal,{choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify({decision:'PASS',reason:'Useful action',replacement:null})}}]},tools)
 expect(accepted.message).toBe(proposal)
 expect(accepted.mask_reasoning).toBe(false)
 const sse=assistantSse(accepted.message,accepted.finish)
 expect(sse).not.toContain(PASS_MARKER)
 expect(assistantFromSse(sse).message).toEqual(proposal)
})
it('validates replacement tools and marks private reviewer reasoning for loss masking',()=>{
 const replacement={...proposal,reasoning_content:'The draft needs another file.',tool_calls:[{id:'r1',type:'function',function:{name:'read_file',arguments:'{"path":"b.py"}'}}]}
 const envelope={role:'assistant',reasoning_content:'PRIVATE_REVIEW',content:JSON.stringify({decision:'REPLACE',reason:'The draft needs another file.',replacement})}
 const result=reviewedAssistant(proposal,{choices:[{finish_reason:'stop',message:envelope}]},tools)
 expect(result).toMatchObject({decision:'replace',mask_reasoning:true,message:{tool_calls:[{function:{arguments:{path:'b.py'}}}]}})
 expect(JSON.stringify(result.message)).not.toContain('The draft')
 expect(JSON.stringify(result.message)).not.toContain('PRIVATE_REVIEW')
 expect(assistantFromSse(assistantSse(result.message,result.finish)).message).toEqual(result.message)
 expect(()=>reviewedAssistant(proposal,{choices:[{finish_reason:'length',message:envelope}]},tools)).toThrow('Incomplete')
 expect(()=>reviewedAssistant(proposal,{choices:[{finish_reason:'stop',message:envelope}]},[])).toThrow('Invalid replacement tool')
 expect(()=>reviewedAssistant(proposal,{choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify({decision:'REPLACE',replacement:{content:'Кандидат ошибается: надо другое действие.'}})}}]},tools)).toThrow('leaked')
})

it('drops late responses after timeout instead of labeling them as the next episode',async()=>{
 const old=captureScope('old'),next=captureScope('next')
 let finish:(value:unknown)=>void=()=>{}
 const pending=new Promise(resolve=>{finish=resolve}).then(value=>old.commit(value))
 old.close();next.commit({episode:'next',answer:'current'})
 finish({episode:'old',answer:'late'})
 expect(await pending).toBe(false)
 expect(old.signal.aborted).toBe(true)
 expect(old.requests).toEqual([])
 expect(next.requests).toEqual([{episode:'next',answer:'current',capture_case_id:'next'}])
})
