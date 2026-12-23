import { it, expect } from 'vitest'
import { applyChatEvent, emptyChat, chatKey } from '../src/utils/agent-chat-state'
it('keeps copied session IDs in two projects independent during streaming and completion', () => {
  const states = new Map([[chatKey('A', 'copied'), emptyChat()], [chatKey('B', 'copied'), emptyChat()]])
  for (const workspace of ['A','B']) {
    const key = chatKey(workspace, 'copied')
    let state = states.get(key)!
    state = { ...state, busy: true }
    state = applyChatEvent(state, { type: 'response', content: workspace + '_NONCE' })
    states.set(key, state)
  }
  states.set(chatKey('A','copied'), applyChatEvent(states.get(chatKey('A','copied'))!, { type: 'run_finished' }))
  expect(states.get(chatKey('A','copied'))).toMatchObject({ busy: false, messages: [{ content: 'A_NONCE', done: true }] })
  expect(states.get(chatKey('B','copied'))).toMatchObject({ busy: true, messages: [{ content: 'B_NONCE' }] })
})
it('attaches approvals to the right tool and preserves status until explicit user choice', () => {
  let state = applyChatEvent(emptyChat(), { type: 'tool_call', name: 'write_file', args: { path: 'a' } })
  state = applyChatEvent(state, { type: 'command_approval', name: 'write_file', approvalId: 'approve-a' })
  const old = state
  state = applyChatEvent(state, { type: 'tool_result', name: 'write_file', result: '[Denied by user]' })
  expect(state.messages[0].toolCalls![0]).toMatchObject({ approvalId: 'approve-a', approvalStatus: 'pending', result: '[Denied by user]' })
  expect(old.messages[0].toolCalls![0].result).toBeUndefined()
})
it('retains queues and creates paired assistant turns while backgrounded', () => {
  let state = applyChatEvent(emptyChat(), { type: 'response', content: 'First', done: true })
  state = applyChatEvent(state, { type: 'new_turn' })
  state = applyChatEvent(state, { type: 'thinking', content: 'Reasoning' })
  state = applyChatEvent(state, { type: 'response', content: 'Second' })
  state = applyChatEvent(state, { type: 'inbox', inbox: [{ id: 'q', text: 'Followup', mode: 'followup', at: 1 }] })
  expect(state.messages.map(m => m.content)).toEqual(['First','Second']); expect(state.queue[0].text).toBe('Followup')
  expect(state.messages[1].thinking).toBe('Reasoning')
})
it('replaying the same pending approval after reload does not create duplicate calls', () => {
  let state = applyChatEvent(emptyChat(), { type: 'tool_call', name: 'write_file', args: { path: 'a' } })
  state = applyChatEvent(state, { type: 'command_approval', name: 'write_file', approvalId: 'live-approval' })
  state = applyChatEvent(state, { type: 'command_approval', name: 'write_file', approvalId: 'live-approval' })
  expect(state.messages[0].toolCalls).toHaveLength(1)
})
it('ignores a late completion from an older run of the same chat', () => {
  const state = { ...emptyChat(), busy: true, runId: 'new-run' }
  const next = applyChatEvent(state, { type: 'run_finished', runId: 'old-run' })
  expect(next.busy).toBe(true)
})
it('streams bounded command snapshots without duplicating output, preserves failures, and ignores late progress', () => {
  let state = applyChatEvent(emptyChat(), { type: 'tool_call', name: 'execute_command' })
  const old = state
  state = applyChatEvent(state, { type: 'command_progress', name: 'execute_command', commandProgress: { elapsedMs: 5000, stdout: 'x'.repeat(9000), stderr: 'warning' } })
  expect(old.messages[0].toolCalls![0].progress).toBeUndefined()
  expect(state.messages[0].toolCalls![0].progress!.stdout).toHaveLength(4000)
  state = applyChatEvent(state, { type: 'command_progress', name: 'execute_command', commandProgress: { elapsedMs: 10000, stdout: 'latest only', stderr: '' } })
  expect(state.messages[0].toolCalls![0].progress!.stdout).toBe('latest only')
  state = applyChatEvent(state, { type: 'tool_outcome', name: 'execute_command', toolOutcome: { content: 'Exit code: 1', isError: true } })
  state = applyChatEvent(state, { type: 'tool_result', name: 'execute_command', result: 'Exit code: 1' })
  expect(state.messages[0].toolCalls![0]).toMatchObject({ failed: true, result: 'Exit code: 1', durationMs: 10000, progress: undefined })
  expect(applyChatEvent(state, { type: 'command_progress', name: 'execute_command', commandProgress: { elapsedMs: 11000, stdout: 'late', stderr: '' } })).toBe(state)
  state = applyChatEvent(state, { type: 'run_finished' })
  expect(applyChatEvent(state, { type: 'command_progress', name: 'execute_command' })).toBe(state)
})
it('marks unfinished tool calls as incomplete on run termination instead of spinning forever', () => {
  let state = applyChatEvent(emptyChat(), { type: 'tool_call', name: 'execute_command' })
  state = applyChatEvent(state, { type: 'run_finished' })
  expect(state.messages[0].toolCalls![0]).toMatchObject({ interrupted: true, progress: undefined })
})

it('keeps the review card across completion without duplicating the text fallback', () => {
  const planCheckpoint = { intro: 'Начинаю', items: [{ id: 'Q1', text: 'a | b', done: false, level: 0 }] }
  const state = applyChatEvent(emptyChat(), { type: 'response', content: 'Начинаю\n- Q1 a | b', planCheckpoint, done: true })
  expect(applyChatEvent(state, { type: 'run_finished' }).messages).toMatchObject([{ content: 'Начинаю', planCheckpoint, done: true }])
})

it('refreshes source cards in place only for the matching research directory',()=>{
  const send=(state:ReturnType<typeof emptyChat>,outputDir:string,screened:number)=>
    applyChatEvent(state,{type:'corpus_selection',corpusSelection:{outputDir,screened,minimum:15,items:[]}})
  const a=send(emptyChat(),'a',40), b=send(a,'b',50), latest=send(b,'a',119)
  expect(latest.messages.map(m=>m.corpusSelection?.screened)).toEqual([119,50])
  expect(a.messages[0].corpusSelection?.screened).toBe(40)
})

it('shows the rendered host command from the approval event instead of the original template parameters',()=>{
  let state=applyChatEvent(emptyChat(),{type:'tool_call',name:'custom',args:{value:'x'}})
  state=applyChatEvent(state,{type:'command_approval',name:'custom',args:{value:'x',command:'echo x',hostExecution:true},approvalId:'once'})
  expect(state.messages[0].toolCalls?.[0].args).toMatchObject({hostExecution:true,command:'echo x'})
})
