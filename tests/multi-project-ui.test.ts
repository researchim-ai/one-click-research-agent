// @vitest-environment jsdom
import { it, expect, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { useAgent } from '../src/hooks/useAgent'
import type { AgentEvent } from '../electron/types'

it('keeps background chat history, routes events and cancels only the visible project', async () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear(); localStorage.setItem('workspace', 'A')
  const listeners = new Set<(event: AgentEvent) => void>(), sessions = new Map<string, string>([['A','a'],['B','b']])
  const histories = new Map<string, any[]>([['A', [{ id: '1', role: 'user', content: 'OLD_A' }]], ['B', [{ id: '1', role: 'user', content: 'OLD_B' }]]])
  const pending = new Map<string, (result: string) => void>()
  const api = {
    listSessions: vi.fn(async (ws: string) => [{ id: sessions.get(ws)!, title: ws, createdAt: 0, updatedAt: 0, messageCount: 1 }]),
    getActiveSessionId: vi.fn(async (ws: string) => sessions.get(ws)!),
    switchSession: vi.fn(async () => true), getUiMessages: vi.fn(async (ws: string) => histories.get(ws) ?? []),
    saveUiMessages: vi.fn(async (ws: string, _id: string, messages: any[]) => { histories.set(ws, messages) }),
    getAgentRecovery: vi.fn(async () => ({ inbox: [], acceptedInputIds: [] })), listAgentRuns: vi.fn(async () => []),
    getStatus: vi.fn(async () => ({})), detectResources: vi.fn(async () => ({})),
    onAgentEvent: (f: any) => { listeners.add(f); return () => listeners.delete(f) },
    onDownloadProgress: () => () => {}, onBuildStatus: () => () => {}, setWorkspace: vi.fn(async () => {}),
    sendMessage: vi.fn((_text: string, ws: string) => new Promise<string>(resolve => { pending.set(ws, resolve) })),
    cancelAgent: vi.fn(async () => {}), respondApproval: vi.fn(),
  }
  ;(window as any).api = api
  let agent!: ReturnType<typeof useAgent>
  const Component = () => { agent = useAgent(); return createElement('div', null, agent.messages.map(m => m.content).join('|')) }
  const container = document.createElement('div'); document.body.appendChild(container)
  const root = createRoot(container)
  const flush = async (fn: () => void | Promise<unknown> = () => {}) => { await act(async () => { await fn(); await new Promise(r => setTimeout(r, 5)) }) }
  const emit = (workspace: string, sessionId: string, event: AgentEvent) => { for (const listener of listeners) listener({ ...event, workspace, sessionId }) }
  try {
    await flush(() => { root.render(createElement(Component)) })
    expect(agent.messages[0].content).toBe('OLD_A')
    await flush(() => agent.sendMessage('TASK_A'))
    await flush(() => agent.setWorkspace('A'))
    expect(agent.activeSessionId).toBe('a')
    expect(agent.busy).toBe(true)
    expect(api.setWorkspace).not.toHaveBeenCalled()
    await flush(() => { agent.setWorkspace('B') })
    await flush()
    expect(agent.messages[0].content).toBe('OLD_B'); expect(agent.busy).toBe(false)
    await flush(() => agent.sendMessage('TASK_B'))
    await flush(() => { emit('A','a',{ type: 'response', content: 'ANSWER_A', done: true }); emit('B','b',{ type: 'response', content: 'ANSWER_B', done: true }) })
    expect(agent.messages.map(m => m.content)).toEqual(['OLD_B','TASK_B','ANSWER_B'])
    expect(agent.runningProjects).toHaveLength(2)
    await flush(() => agent.cancel())
    expect(api.cancelAgent).toHaveBeenLastCalledWith('B','b')
    const oldACompletion = pending.get('A')!
    await flush(() => { emit('A','a',{ type: 'run_finished' }) })
    expect(agent.busy).toBe(true); expect(agent.messages.map(m => m.content).join()).not.toContain('ANSWER_A')
    await flush(() => agent.openRunningProject({ workspace: 'A', sessionId: 'a' })); await flush()
    expect(agent.messages.map(m => m.content)).toEqual(['OLD_A','TASK_A','ANSWER_A']); expect(agent.busy).toBe(false)
    await flush(() => agent.sendMessage('TASK_A2'))
    await flush(() => oldACompletion('ANSWER_A'))
    expect(agent.busy).toBe(true) // old IPC response must not finish the newer run
    await flush(() => { emit('A','a',{ type: 'response', content: 'ANSWER_A2', done: true }); emit('A','a',{ type: 'run_finished' }); pending.get('A')!('ANSWER_A2') })
    await flush(() => { emit('B','b',{ type: 'run_finished' }); pending.get('B')!('ANSWER_B') })
    expect(histories.get('A')!.map(m => m.content)).toContain('ANSWER_A')
    expect(histories.get('B')!.map(m => m.content)).toContain('ANSWER_B')
  } finally { await act(async () => root.unmount()); container.remove(); delete (window as any).api }
})

it('restores a pending tool approval after renderer reload and ignores an older run completion', async () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear(); localStorage.setItem('workspace', 'A')
  const listeners = new Set<(event: AgentEvent) => void>()
  const approval: AgentEvent = { type: 'command_approval', name: 'write_file', args: { path: 'result.txt' }, approvalId: 'live-approval', workspace: 'A', sessionId: 'a', runId: 'live-run' }
  const api = {
    listSessions: async () => [{ id: 'a', title: 'A' }], getActiveSessionId: async () => 'a', switchSession: async () => true,
    getUiMessages: async () => [{ id: '1', role: 'user', content: 'Write result' }, { id: '2', role: 'assistant', content: '', done: false, toolCalls: [{ name: 'write_file', args: { path: 'result.txt' } }] }],
    saveUiMessages: vi.fn(async () => {}), getAgentRecovery: async () => ({ inbox: [], acceptedInputIds: [] }),
    listAgentRuns: async () => [{ workspace: 'A', sessionId: 'a', runId: 'live-run', startedAt: Date.now() - 15000, pendingApprovals: [approval] }],
    getStatus: async () => ({}), detectResources: async () => ({}), setWorkspace: async () => {},
    onAgentEvent: (f: any) => { listeners.add(f); return () => listeners.delete(f) },
    onDownloadProgress: () => () => {}, onBuildStatus: () => () => {}, respondApproval: vi.fn(), cancelAgent: vi.fn(async () => {}),
  }
  ;(window as any).api = api
  let agent!: ReturnType<typeof useAgent>
  const Component = () => { agent = useAgent(); return createElement('div') }
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container)
  const flush = async (fn: () => void = () => {}) => { await act(async () => { fn(); await new Promise(r => setTimeout(r, 10)) }) }
  try {
    await flush(() => root.render(createElement(Component)))
    expect(agent.busy).toBe(true)
    expect(agent.runningProjects[0].needsApproval).toBe(true)
    expect(agent.messages[1].toolCalls).toEqual([{ name: 'write_file', args: { path: 'result.txt' }, approvalId: 'live-approval', approvalStatus: 'pending' }])
    await flush(() => { for (const listener of listeners) listener(approval) })
    expect(agent.messages[1].toolCalls).toHaveLength(1)
    await flush(() => { for (const listener of listeners) listener({ type: 'run_finished', workspace: 'A', sessionId: 'a', runId: 'previous-run' }) })
    expect(agent.busy).toBe(true)
    await flush(() => agent.respondApproval('live-approval', true))
    expect(api.respondApproval).toHaveBeenCalledWith('live-approval', true)
    expect(agent.messages[1].toolCalls![0].approvalStatus).toBe('approved')
    await flush(() => { for (const listener of listeners) listener({ type: 'run_finished', workspace: 'A', sessionId: 'a', runId: 'live-run' }) })
    expect(agent.busy).toBe(false)
  } finally { await act(async () => root.unmount()); container.remove(); delete (window as any).api }
})

it('a delayed queue-removal reply preserves response tokens received while it was pending', async () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear(); localStorage.setItem('workspace', 'A')
  const listeners = new Set<(event: AgentEvent) => void>()
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const api = {
    listSessions: async () => [{ id: 'a', title: 'A' }], getActiveSessionId: async () => 'a', switchSession: async () => true,
    getUiMessages: async () => [{ id: '1', role: 'assistant', content: 'BEFORE', done: false }], saveUiMessages: async () => {},
    getAgentRecovery: async () => ({ inbox: [], acceptedInputIds: [] }), listAgentRuns: async () => [{ workspace: 'A', sessionId: 'a', runId: 'r' }],
    getStatus: async () => ({}), detectResources: async () => ({}),
    onAgentEvent: (f: any) => { listeners.add(f); return () => listeners.delete(f) }, onDownloadProgress: () => () => {}, onBuildStatus: () => () => {},
    removeAgentInput: vi.fn(async () => { await delayed }),
  }
  ;(window as any).api = api
  let agent!: ReturnType<typeof useAgent>
  const Component = () => { agent = useAgent(); return createElement('div') }
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container)
  const flush = async (fn: () => void = () => {}) => { await act(async () => { fn(); await new Promise(r => setTimeout(r, 10)) }) }
  try {
    await flush(() => root.render(createElement(Component)))
    let pending!: Promise<void>
    await flush(() => { pending = agent.removeQueuedMessage('q') })
    await flush(() => { for (const listener of listeners) listener({ type: 'response', content: 'AFTER_NONCE', workspace: 'A', sessionId: 'a', runId: 'r', done: true }) })
    await act(async () => { release(); await pending })
    expect(agent.messages[0].content).toBe('AFTER_NONCE')
  } finally { await act(async () => root.unmount()); container.remove(); delete (window as any).api }
})

it.each(['run snapshot','queue snapshot'])('does not let a delayed %s overwrite newer live state',async mode=>{
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  localStorage.clear();localStorage.setItem('workspace','A')
  const listeners=new Set<(e:AgentEvent)=>void>()
  let releaseRuns!:(value:any[])=>void,releaseQueue!:(value:any)=>void,complete!:(value:string)=>void,currentRun=''
  const slowRuns=new Promise<any[]>(r=>releaseRuns=r),slowQueue=new Promise<any>(r=>releaseQueue=r)
  const api={
    listSessions:async()=>[{id:'a',title:'A'}],getActiveSessionId:async()=>'a',switchSession:async()=>true,
    getUiMessages:async()=>[{id:'1',role:'assistant',content:'OLD',done:true}],saveUiMessages:async()=>{},
    getAgentRecovery:()=>mode==='queue snapshot'?slowQueue:Promise.resolve({inbox:[],acceptedInputIds:[]}),
    listAgentRuns:()=>mode==='run snapshot'?slowRuns:Promise.resolve([{workspace:'A',sessionId:'a',runId:'live-run'}]),
    getStatus:async()=>({}),detectResources:async()=>({}),onAgentEvent:(f:any)=>{listeners.add(f);return()=>listeners.delete(f)},
    onDownloadProgress:()=>()=>{},onBuildStatus:()=>()=>{},
    sendMessage:(_text:string,_ws:string,_id:string,runId:string)=>{currentRun=runId;return new Promise<string>(r=>complete=r)},
  }
  ;(window as any).api=api
  let agent!:ReturnType<typeof useAgent>
  const Component=()=>{agent=useAgent();return createElement('div')},container=document.createElement('div');document.body.appendChild(container);const root=createRoot(container)
  const flush=async(fn:()=>unknown=()=>{})=>{await act(async()=>{fn();await new Promise(r=>setTimeout(r,5))})}
  const emit=(event:AgentEvent)=>{for(const l of listeners)l({...event,workspace:'A',sessionId:'a'})}
  try{
    await flush(()=>root.render(createElement(Component)))
    if(mode==='run snapshot'){
      await flush(()=>emit({type:'run_finished',runId:'old-run'}))
      await flush(()=>agent.sendMessage('NEW_TASK'))
      await flush(()=>releaseRuns([{workspace:'A',sessionId:'a',runId:'old-run',startedAt:1}]))
      await flush(()=>emit({type:'response',runId:currentRun,content:'NEW_RUN_NONCE',done:true}))
      expect(agent.messages.some(m=>m.content==='NEW_RUN_NONCE')).toBe(true)
      await flush(()=>complete('NEW_RUN_NONCE'))
    }else{
      await flush(()=>emit({type:'inbox',runId:'live-run',inbox:[{id:'fresh',text:'FRESH_QUEUE_NONCE',mode:'steer',at:1}]}))
      await flush(()=>releaseQueue({inbox:[],acceptedInputIds:[]}))
      expect(agent.queuedMessages.map(q=>q.text)).toContain('FRESH_QUEUE_NONCE')
    }
  }finally{releaseRuns([]);releaseQueue({inbox:[],acceptedInputIds:[]});if(complete)await flush(()=>complete('Done'));await act(async()=>root.unmount());container.remove();delete(window as any).api}
})
it('hydrates saved history before applying a fast queue reply',async()=>{
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  localStorage.clear();localStorage.setItem('workspace','A')
  let release!:(messages:any[])=>void
  const history=new Promise<any[]>(r=>release=r)
  ;(window as any).api={listSessions:async()=>[{id:'a',title:'A'}],getActiveSessionId:async()=>'a',switchSession:async()=>true,getUiMessages:()=>history,saveUiMessages:async()=>{},getAgentRecovery:async()=>({inbox:[],acceptedInputIds:[]}),listAgentRuns:async()=>[],getStatus:async()=>({}),detectResources:async()=>({}),onAgentEvent:()=>()=>{},onDownloadProgress:()=>()=>{},onBuildStatus:()=>()=>{}}
  let agent!:ReturnType<typeof useAgent>
  const Component=()=>{agent=useAgent();return createElement('div')},container=document.createElement('div');document.body.appendChild(container);const root=createRoot(container)
  const flush=async(fn:()=>unknown=()=>{})=>act(async()=>{fn();await new Promise(r=>setTimeout(r,5))})
  try{await flush(()=>root.render(createElement(Component)));await flush();await flush(()=>release([{id:'7',role:'assistant',content:'SAVED_HISTORY_NONCE',done:true}]));expect(agent.messages.map(m=>m.content)).toContain('SAVED_HISTORY_NONCE')}
  finally{release([]);await act(async()=>root.unmount());container.remove();delete(window as any).api}
})
it('waits for live-run restoration before routing a message as steering or a new task',async()=>{
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  localStorage.clear();localStorage.setItem('workspace','A')
  let release!:(runs:any[])=>void
  const runs=new Promise<any[]>(r=>release=r)
  const api={listSessions:async()=>[{id:'a',title:'A'}],getActiveSessionId:async()=>'a',switchSession:async()=>true,getUiMessages:async()=>[],saveUiMessages:async()=>{},getAgentRecovery:async()=>({inbox:[],acceptedInputIds:[]}),listAgentRuns:()=>runs,getStatus:async()=>({}),detectResources:async()=>({}),onAgentEvent:()=>()=>{},onDownloadProgress:()=>()=>{},onBuildStatus:()=>()=>{},sendMessage:vi.fn(async()=>'Wrong new task'),enqueueAgentInput:vi.fn(async()=>{})}
  ;(window as any).api=api
  let agent!:ReturnType<typeof useAgent>
  const Component=()=>{agent=useAgent();return createElement('div')},container=document.createElement('div');document.body.appendChild(container);const root=createRoot(container)
  const flush=async(fn:()=>unknown=()=>{})=>act(async()=>{fn();await new Promise(r=>setTimeout(r,5))})
  try{
    await flush(()=>root.render(createElement(Component)))
    let sent!:Promise<boolean>
    await flush(()=>{sent=agent.sendMessage('STEER_EXISTING_RUN','steer')})
    await flush(()=>release([{workspace:'A',sessionId:'a',runId:'existing-run',startedAt:1}]))
    await act(async()=>{expect(await sent).toBe(true)})
    expect(api.sendMessage).not.toHaveBeenCalled();expect(api.enqueueAgentInput).toHaveBeenCalledWith('A','a','STEER_EXISTING_RUN','steer',expect.any(String))
  }finally{release([]);await act(async()=>root.unmount());container.remove();delete(window as any).api}
})
it.each(['reset','delete'])('shows %s failures while keeping the existing conversation intact',async action=>{
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  localStorage.clear();localStorage.setItem('workspace','A')
  ;(window as any).api={listSessions:async()=>[{id:'a',title:'A'}],getActiveSessionId:async()=>'a',switchSession:async()=>true,getUiMessages:async()=>[{id:'1',role:'assistant',content:'PRESERVED_CHAT',done:true}],saveUiMessages:async()=>{},getAgentRecovery:async()=>({inbox:[],acceptedInputIds:[]}),listAgentRuns:async()=>[],getStatus:async()=>({}),detectResources:async()=>({}),onAgentEvent:()=>()=>{},onDownloadProgress:()=>()=>{},onBuildStatus:()=>()=>{},resetAgent:async()=>{throw new Error('RESET_DENIED_NONCE')},deleteSession:async()=>{throw new Error('DELETE_DENIED_NONCE')}}
  let agent!:ReturnType<typeof useAgent>
  const Component=()=>{agent=useAgent();return createElement('div')},container=document.createElement('div');document.body.appendChild(container);const root=createRoot(container)
  try{await act(async()=>{root.render(createElement(Component));await new Promise(r=>setTimeout(r,5))});await act(async()=>{if(action==='reset')await agent.resetChat();else await agent.removeSession('a')});expect(agent.messages.some(m=>m.content==='PRESERVED_CHAT')).toBe(true);expect(agent.messages.some(m=>m.content.includes(action==='reset'?'RESET_DENIED_NONCE':'DELETE_DENIED_NONCE'))).toBe(true);expect(agent.activeSessionId).toBe('a')}
  finally{await act(async()=>root.unmount());container.remove();delete(window as any).api}
})
