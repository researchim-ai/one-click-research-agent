import { useMemo } from 'react'
import type { AgentActivity } from '../../electron/types'
import type { ChatMessage } from './useAgent'
import { callState, countCalls } from '../utils/tool-activity'
export type RunStepStatus = 'running' | 'ok' | 'failed' | 'degraded' | 'info' | 'interrupted' | 'skipped' | 'recovered'
export interface RunStep {
  id:string;kind:'tool'|'note';name:string;status:RunStepStatus;startedAt:number;endedAt?:number;durationMs?:number;detail?:string
  args?:Record<string,unknown>;result?:string;noteKind?:'agent'|'status'
}
export interface ToolStat { name:string;total:number;failed:number;degraded:number }
/** One source of truth: the same hydrated, scoped messages the chat displays.
 * Do not maintain a second ephemeral event subscriber that loses history on reload. */
export function buildRunTimeline(messages:readonly ChatMessage[],busy:boolean):RunStep[]{
 const steps:RunStep[]=[]
 for(const message of messages){
  for(const [index,tool]of(message.toolCalls??[]).entries()){
   const status = callState(tool,busy)
   steps.push({id:`${message.id}:tool:${index}`,kind:'tool',name:tool.name,args:tool.args,result:tool.result,status,startedAt:tool.startedAt??0,endedAt:tool.endedAt,durationMs:tool.durationMs??tool.progress?.elapsedMs,
    detail:tool.result?.trim().split('\n').find(Boolean)?.slice(0,240)})
  }
  if(message.role==='assistant'&&message.content.trim())steps.push({id:`${message.id}:agent`,kind:'note',name:'',noteKind:'agent',detail:message.content,status:'info',startedAt:message.createdAt??0})
  else if(message.role==='status'&&message.content.trim())steps.push({id:`${message.id}:status`,kind:'note',name:message.content,noteKind:'status',status:/^⚠|^Error\b/.test(message.content)?'failed':'info',startedAt:message.createdAt??0})
 }
 return steps.slice(-400)
}
export function useRunActivity(messages:readonly ChatMessage[],busy:boolean,activity:AgentActivity|null){
 const steps=useMemo(()=>buildRunTimeline(messages,busy),[messages,busy])
 // Timeline rendering is bounded. Counters include the whole conversation,
 // and a status warning must not double-count a failed tool.
 const {counts,toolStats}=useMemo(()=>{
  const calls = messages.flatMap(m => m.toolCalls ?? [])
  const map = new Map<string,ToolStat>()
  for (const call of calls) {
    const stat = map.get(call.name) ?? {name:call.name,total:0,failed:0,degraded:0}
    const status = callState(call,busy)
    stat.total++
    if (status === 'failed') stat.failed++
    if (status === 'interrupted') stat.degraded++
    map.set(call.name,stat)
  }
  return {counts:countCalls(calls,busy),toolStats:[...map.values()].sort((a,b)=>b.failed-a.failed||b.total-a.total)}
 },[messages,busy])
 return {counts,steps,currentPhase:busy?activity?.phase??'starting':null,activityLabel:busy?activity?.label??null:null,running:busy,failedCount:counts.failed,toolStats}
}
