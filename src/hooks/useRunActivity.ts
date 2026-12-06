import { useMemo } from 'react'
import type { AgentActivity } from '../../electron/types'
import type { ChatMessage } from './useAgent'
import { toolFailed } from '../utils/tool-presentation'
export type RunStepStatus = 'running' | 'ok' | 'failed' | 'degraded' | 'info' | 'interrupted'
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
   const complete=tool.result!==undefined,interrupted=tool.interrupted||!complete&&!busy
   const status:RunStepStatus=toolFailed(tool.result,tool.failed)?'failed':interrupted?'interrupted':complete?'ok':'running'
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
 const toolStats=useMemo(()=>{
  const map=new Map<string,ToolStat>()
  for(const step of steps){if(step.kind!=='tool')continue;const stat=map.get(step.name)??{name:step.name,total:0,failed:0,degraded:0};stat.total++;if(step.status==='failed')stat.failed++;if(step.status==='degraded'||step.status==='interrupted')stat.degraded++;map.set(step.name,stat)}
  return [...map.values()].sort((a,b)=>b.failed-a.failed||b.total-a.total)
 },[steps])
 return{steps,currentPhase:busy?activity?.phase??'starting':null,activityLabel:busy?activity?.label??null:null,running:busy,failedCount:steps.filter(s=>s.status==='failed').length,toolStats}
}
