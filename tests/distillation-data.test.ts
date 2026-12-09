import { it, expect } from 'vitest'
import { sameJson, assistantFromSse, supervisedRequests, assessTrajectory, verifyDirectAnswer } from '../scripts/distillation/data.mjs'
function event(delta:unknown,finish_reason:string|null=null) {return 'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\n\n'}
it('verifies ordinary instruction retention without rewarding unnecessary tool use',()=>{
 const task={answer_format:'json',expected_answer:{a:[1,2],b:true}}
 expect(verifyDirectAnswer(task,{response:'{ "b":true, "a":[1,2] }',toolCalls:[]})).toMatchObject({passed:true})
 expect(verifyDirectAnswer(task,{response:'{"a":[2,1],"b":true}'})).toMatchObject({passed:false})
 expect(verifyDirectAnswer(task,{response:'{"a":[1,2],"b":true}',toolCalls:[{name:'read_file'}]})).toMatchObject({passed:false})
 expect(verifyDirectAnswer({expected_answer:'391'},{response:'391'})).toMatchObject({passed:true})
})
it('keeps exact JSON semantics rather than accepting a completion claim',()=>{
 expect(sameJson({a:1,items:[2,3]},{items:[2,3],a:1})).toBe(true)
 expect(sameJson({a:1,extra:true},{a:1})).toBe(false)
 expect(sameJson({items:[2,3]},{items:[3,2]})).toBe(false)
 expect(sameJson({a:1},{a:'1'})).toBe(false)
})

it('does not supervise a premature completion even when a later recovery succeeds',()=>{
 const premature={finish:'stop',messages:[],message:{content:'Done already'}}
 const corrected={finish:'stop',messages:[{role:'user',content:'README is missing. Continue.'}],message:{content:'README written and verified'}}
 expect(supervisedRequests([premature,corrected])).toEqual([corrected])
 expect(assessTrajectory([premature,corrected],{accepted:true,status:'completed',check:{passed:true}})).toMatchObject({category:'recovery',metrics:{prematureAnswers:1}})
})

it('keeps a legitimate failed test invocation as recovery rather than teaching the agent to avoid it',()=>{
 const check={finish:'tool_calls',messages:[],message:{tool_calls:[{id:'test',function:{name:'execute_command',arguments:{command:'python3 -m unittest -v'}}}]}}
 const final={finish:'stop',messages:[{role:'tool',tool_call_id:'test',content:'Exit code: 1\nFAIL: expected 3, got 2'}],message:{content:'Fixed and checked'}}
 expect(supervisedRequests([check,final])).toEqual([check,final])
 expect(assessTrajectory([check,final],{accepted:true,status:'completed',check:{passed:true}})).toMatchObject({category:'recovery',metrics:{observedFailures:1}})
})

it('uses the nearest observation and rejects ambiguous call ID reuse from clean data',()=>{
 const first={finish:'tool_calls',messages:[],message:{tool_calls:[{id:'same',function:{name:'update_task',arguments:{status:'wrong'}}}]}}
 const retry={finish:'tool_calls',messages:[{role:'tool',tool_call_id:'same',content:'Error: invalid status'}],message:{tool_calls:[{id:'same',function:{name:'update_task',arguments:{status:'running'}}}]}}
 const final={finish:'stop',messages:[{role:'tool',tool_call_id:'same',content:'Updated'}],message:{content:'Done'}}
 expect(supervisedRequests([first,retry,final])).toEqual([retry,final])
 expect(assessTrajectory([first,retry,final],{accepted:true,status:'completed',check:{passed:true}})).toMatchObject({eligible:false,reasons:['reused_call_ids']})
})

function codingTrace(names=['read_file','update_task','write_file','execute_command','verify_task']) {
 const history:any[]=[],requests:any[]=[]
 names.forEach((name,index)=>{
  const call={id:'call-'+index,function:{name,arguments:{}}}
  requests.push({finish:'tool_calls',messages:[...history],message:{tool_calls:[call]}})
  history.push({role:'assistant',tool_calls:[call]},{role:'tool',tool_call_id:call.id,content:name==='execute_command'?'Exit code: 0\nOK':'Observed success'})
 })
 requests.push({finish:'stop',messages:history,message:{content:'Готово: код, тесты и README проверены.'}})
 return requests
}
const verified={accepted:true,status:'completed',check:{passed:true}}
it('admits a full observed workflow but never trusts completion without independent verification',()=>{
 expect(assessTrajectory(codingTrace(),verified,{coding:true})).toMatchObject({eligible:true,category:'clean_verified'})
 expect(assessTrajectory(codingTrace(),{...verified,check:{passed:false}},{coding:true})).toMatchObject({eligible:false,reasons:['unverified_outcome']})
 const contaminated=codingTrace();contaminated[0].capture_case_id='old-case'
 expect(assessTrajectory(contaminated,{...verified,id:'new-case'},{coding:true})).toMatchObject({eligible:false,reasons:['cross_episode_capture']})
})
it('requires checks after the last edit and keeps oracle-assisted recovery out of the clean category',()=>{
 expect(assessTrajectory(codingTrace(['read_file','update_task','execute_command','verify_task','write_file']),verified,{coding:true})).toMatchObject({eligible:false,reasons:expect.arrayContaining(['no_execution_after_last_edit','no_verification_after_last_edit'])})
 expect(assessTrajectory(codingTrace(),{...verified,repaired:true},{coding:true})).toMatchObject({eligible:true,category:'recovery'})
 expect(assessTrajectory(codingTrace(['read_file','write_file','update_task','execute_command','verify_task']),verified,{coding:true})).toMatchObject({eligible:false,reasons:['plan_after_edit']})
})

it('learns teacher corrections on student states without supervising student mistakes',()=>{
 const student={phase:'student',finish:'tool_calls',messages:[],message:{tool_calls:[{id:'student-write',function:{name:'write_file',arguments:{path:'solution.py',content:'wrong'}}}]}}
 const teacher=codingTrace().map(r=>({...r,phase:'teacher_correction',messages:[{role:'tool',tool_call_id:'student-write',content:'Written'},...r.messages]}))
 const requests=[student,...teacher]
 expect(supervisedRequests(requests)).not.toContain(student)
 expect(assessTrajectory(requests,verified,{coding:true})).toMatchObject({eligible:true,category:'recovery',metrics:{targets:teacher.length}})
})

it('does not demand re-editing already implemented and verified work just to accept a final correction',()=>{
 const original=codingTrace(),source=original.slice(0,-1).map(r=>({...r,phase:'student'}))
 const final={...original.at(-1),phase:'teacher_correction'}
 expect(supervisedRequests([...source,final])).toEqual([final])
 expect(assessTrajectory([...source,final],verified,{coding:true})).toMatchObject({eligible:true,category:'recovery',metrics:{targets:1}})
})

it('does not require another code test run merely because documentation was written after passing tests',()=>{
 const requests=codingTrace(['read_file','update_task','write_file','execute_command','write_file','verify_task'])
 requests[4].message.tool_calls[0].function.arguments={path:'README.md',content:'Checks passed'}
 expect(assessTrajectory(requests,verified,{coding:true})).toMatchObject({eligible:true})
})
it('captures teacher reasoning and reconstructs fragmented tool arguments',()=>{
 const raw=event({reasoning_content:'Проверю файл.'})
  +event({tool_calls:[{index:0,id:'call_1',function:{name:'read_file',arguments:'{"pa'}}]})
  +event({tool_calls:[{index:0,id:'call_1',function:{arguments:'th":"данные.json"}'}}]},'tool_calls')+'data: [DONE]\n\n'
 expect(assistantFromSse(raw)).toMatchObject({finish:'tool_calls',message:{reasoning_content:'Проверю файл.',tool_calls:[{id:'call_1',function:{name:'read_file',arguments:{path:'данные.json'}}}]}})
})
it('rejects truncated or malformed teacher calls before creating training examples',()=>{
 expect(()=>assistantFromSse(event({content:'incomplete'}))).toThrow('finish reason')
 expect(()=>assistantFromSse(event({tool_calls:[{index:0,function:{name:'write_file',arguments:'{"path":'}}]},'length'))).toThrow()
 expect(()=>assistantFromSse('data: {bad}\n')).toThrow()
})
it('keeps recovery context while excluding rejected teacher actions from the targets',async()=>{
 const {supervisedRequests}=await import('../scripts/distillation/data.mjs')
 const bad={finish:'tool_calls',messages:[],message:{tool_calls:[{id:'bad'}]}}
 const recovery={finish:'tool_calls',messages:[{role:'tool',tool_call_id:'bad',content:'Error: invalid status'}],message:{tool_calls:[{id:'good'}]}}
 const final={finish:'stop',messages:[{role:'tool',tool_call_id:'good',content:'Saved'}],message:{content:'Done'}}
 expect(supervisedRequests([bad,recovery,final])).toEqual([recovery,final])
 expect(recovery.messages[0].content).toContain('Error:')
})
