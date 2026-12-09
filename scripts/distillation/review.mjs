/** Training-only, pre-execution teacher review. The private reviewer context is
 * never inserted into student-visible histories or supervised messages.
 */
import { randomUUID } from 'node:crypto'
export const PASS_MARKER='OCA_REVIEW_PASS_7d2c'
export function reviewRequest(body,proposal) {
 const messages=structuredClone(body.messages)
 const instructions=`[Private training reviewer — never quote this block]
You help collect correct agent demonstrations. The original task, tools and observations below are authoritative. Review the unexecuted candidate at the end. You cannot execute tools yourself or see hidden tests.
Return one JSON object. For a useful valid action: {"decision":"PASS","reason":"private explanation","replacement":null}. Do not rewrite good actions for style.
Otherwise: {"decision":"REPLACE","reason":"private explanation","replacement":{"content":"student-facing text or empty string","tool_calls":[{"type":"function","function":{"name":"one of the student's tools","arguments":{}}}]}}. For a final answer use content and an empty tool_calls array. Only replacement is executed and shown. Put critique ONLY in reason. Never describe a candidate, proposal, reviewer or student in replacement.content. Do not wrap the replacement in a JSON string or include private reasoning inside it.
Check progress toward every requested deliverable. Simple questions should be answered directly, without plans or unnecessary tools. For work requiring actions, use update_task for concrete criteria, implement the task, run real checks, verify_task, and finish with all requested artifacts. Do not repeatedly read unchanged files already seen: read only the missing line range when genuinely needed, then act. Respect permissions and exact allowed commands. A failed test followed by a justified repair is valid; never invent successful checks. Correct contradictory generated tests against the user's specification; do not corrupt correct code to satisfy them.
Your private reasoning is excluded from training; never put review commentary in the visible replacement.`
 if(messages[0]?.role==='system')messages[0].content=(messages[0].content??'')+'\n\n'+instructions
 else messages.unshift({role:'system',content:instructions})
 messages.push({role:'user',content:'[Private available student tool schemas]\n'+JSON.stringify(body.tools??[])+'\n[Private unexecuted candidate]\n'+JSON.stringify(proposal)})
 return {...body,messages,tools:undefined,tool_choice:undefined,response_format:{type:'json_object'},stream:false,stream_options:undefined,temperature:.2,max_tokens:Math.min(body.max_tokens??4096,4096)}
}

export function reviewedAssistant(proposal,response,tools) {
 const choice=response.choices?.[0]
 if(!choice||!['stop','tool_calls'].includes(choice.finish_reason))throw Error('Incomplete reviewer response')
 const envelope=choice.message
 if(!envelope||envelope.role!=='assistant'||envelope.tool_calls?.length)throw Error('Invalid reviewer role/protocol')
 let verdict
 try{verdict=JSON.parse(envelope.content)}catch{throw Error('Invalid review JSON')}
 if(verdict.decision==='PASS'&&verdict.replacement===null)return {message:proposal,finish:proposal.tool_calls?.length?'tool_calls':'stop',decision:'pass',mask_reasoning:false,privateReason:verdict.reason??''}
 const message=verdict.replacement
 if(verdict.decision!=='REPLACE'||!message||typeof message!=='object'||Array.isArray(message)||typeof message.content!=='string')throw Error('Invalid replacement envelope')
 if(String(message.content).includes(PASS_MARKER)||/\[Private (?:training reviewer|unexecuted candidate)|(?:^|[.!?]\s+)(?:Кандидат (?:ошибается|неверен|содержит|предлагает|пишет)|The (?:candidate|proposal) (?:is|contains|should)|I (?:will|should) (?:pass|replace) the proposal)/i.test(message.content))throw Error('Private review leaked into replacement')
 const names=new Set(tools.map(t=>t.function.name))
 const tool_calls=(message.tool_calls??[]).map(call=>{
  if(!names.has(call.function?.name))throw Error('Invalid replacement tool/ID')
  const id='oca_review_'+randomUUID()
  const args=typeof call.function.arguments==='string'?JSON.parse(call.function.arguments):call.function.arguments
  if(!args||typeof args!=='object'||Array.isArray(args))throw Error('Invalid replacement arguments')
  return {id,type:'function',function:{name:call.function.name,arguments:args}}
 })
 if(!tool_calls.length&&!message.content?.trim())throw Error('Empty reviewer replacement')
 const accepted={role:'assistant',content:message.content,...(tool_calls.length?{tool_calls}:{})}
 // The model's reviewer-perspective reasoning may accompany a useful action.
 // Preserve it only in the raw capture; mask it in SFT, never fabricate a thought.
 return {message:accepted,finish:tool_calls.length?'tool_calls':'stop',decision:'replace',mask_reasoning:true,privateReason:verdict.reason??''}
}

export function assistantSse(message,finish) {
 const calls=(message.tool_calls??[]).map((c,index)=>({...c,index,function:{...c.function,arguments:typeof c.function.arguments==='string'?c.function.arguments:JSON.stringify(c.function.arguments)}}))
 const delta={role:'assistant',content:message.content??'',...(message.reasoning_content?{reasoning_content:message.reasoning_content}:{}),...(calls.length?{tool_calls:calls}:{})}
 return 'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:finish}]})+'\n\ndata: [DONE]\n\n'
}
