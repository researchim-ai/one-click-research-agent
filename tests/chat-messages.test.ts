import { expect, it } from 'vitest'
import { mergeLeadingSystemMessages } from '../electron/chat-messages'

it('preserves policy and project contracts in one initial system message without changing stored history', () => {
  const messages = [
    { role: 'system', content: 'Policy' },
    { role: 'system', content: '[Project contract]\nRun tests' },
    { role: 'user', content: 'Task' },
    { role: 'assistant', content: 'Action' },
  ]
  const snapshot = structuredClone(messages)
  expect(mergeLeadingSystemMessages(messages)).toEqual([
    { role: 'system', content: 'Policy\n\n[Project contract]\nRun tests' }, ...messages.slice(2),
  ])
  expect(messages).toEqual(snapshot)
})

it('does not move late system instructions or alter tool-call ordering', () => {
  const messages = [{ role: 'system', content: 'Policy' }, { role: 'user', content: 'Task' }, { role: 'system', content: 'Later' }]
  expect(mergeLeadingSystemMessages(messages)).toBe(messages)
  expect(mergeLeadingSystemMessages([])).toEqual([])
})
