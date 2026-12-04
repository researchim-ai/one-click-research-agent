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
