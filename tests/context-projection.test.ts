import { it, expect } from 'vitest'
import { repairToolHistory, atomicContextGroups, partitionForSummary, recentContextBoundary, projectContextToBudget, type ContextMessage } from '../electron/context-projection'
const pair = (id: string, text = id): ContextMessage[] => [
  { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: id }) } }] },
  { role: 'tool', tool_call_id: id, content: text },
]
const estimate = (messages: ContextMessage[]) => JSON.stringify(messages).length
function assertPairs(messages: ContextMessage[]) {
  for (const group of atomicContextGroups(messages)) if (group[0].tool_calls?.length) {
    expect(group[0].tool_calls.map(c => c.id).sort()).toEqual(group.slice(1).map(m => m.tool_call_id).sort())
  }
}

it('projects whole exchanges while preserving exact system policy, latest request and fresh evidence IDs', () => {
  const system = { role: 'system', content: 'SYSTEM POLICY MUST REMAIN EXACT' }, user = { role: 'user', content: 'Find contradiction evidence' }
  const newest = pair('latest', 'C-final / corpus=abcdef1234 / result at tail ' + 'X'.repeat(200))
  const original = [system, user, ...pair('old-1', 'A'.repeat(1500)), ...pair('old-2', 'B'.repeat(1500)), ...newest]
  const before = JSON.stringify(original)
  const projection = projectContextToBudget(original, estimate([system, user, ...newest]) + 50, estimate)
  expect(projection.fits).toBe(true); expect(projection.droppedGroups).toBeGreaterThan(0)
  expect(projection.messages).toContainEqual(system); expect(projection.messages).toContainEqual(user)
  expect(projection.messages.at(-1)?.content).toBe(newest[1].content)
  expect(JSON.stringify(original)).toBe(before); assertPairs(projection.messages)
})

it('refuses impossible budgets instead of trimming system instructions or splitting the last exchange', () => {
  const messages = [{ role: 'system', content: 'mandatory' }, { role: 'user', content: 'user request' }, ...pair('fresh', 'large result')]
  const projection = projectContextToBudget(messages, 1, estimate)
  expect(projection.fits).toBe(false); expect(projection.messages).toEqual(messages)
})

it('can drop a previous task’s large tool exchange after a new user request', () => {
  const messages = [{ role: 'system', content: 'policy' }, { role: 'user', content: 'old task' }, ...pair('old', 'X'.repeat(10000)), { role: 'user', content: 'new independent task' }]
  const projection = projectContextToBudget(messages, 300, estimate)
  expect(projection.fits).toBe(true)
  expect(projection.messages).toEqual([messages[0], messages.at(-1)])
})

it('finds a finite compaction boundary with one user turn and keeps the latest request in summary input partition', () => {
  const messages = [{ role: 'system', content: 'policy' }, { role: 'user', content: 'original task' }, ...pair('a'), ...pair('b'), ...pair('c')]
  const boundary = recentContextBoundary(messages, 4)
  expect(boundary).toBeGreaterThan(0); expect(boundary).toBeLessThan(messages.length)
  const partition = partitionForSummary(messages, 4)
  expect(partition.old.length).toBeGreaterThan(0)
  expect(partition.recent).toContainEqual(messages[1]); assertPairs(partition.recent)
})

it('repairs incomplete, duplicate and orphan history without inventing successful outcomes', () => {
  const calls = [...pair('a'), ...pair('b')]
  const incomplete = [calls[0], { role: 'user', content: 'Continue' }, { role: 'tool', tool_call_id: 'orphan', content: 'C-original / corpus abcdef1234' }]
  const result = repairToolHistory(incomplete)
  expect(result.every(m => m.role !== 'tool')).toBe(true)
  expect(JSON.stringify(result)).toContain('unavailable'); expect(JSON.stringify(result)).toContain('C-original')
  const duplicate = repairToolHistory([{ role: 'assistant', tool_calls: [calls[0].tool_calls![0], calls[0].tool_calls![0]] }, calls[1]])
  expect(duplicate.some(m => m.tool_calls)).toBe(false)
  expect(repairToolHistory(duplicate)).toEqual(duplicate)
})

it('retains the valid part of a damaged parallel batch as complete pairs', () => {
  const a = pair('a'), b = pair('b')
  const repaired = repairToolHistory([{ role: 'assistant', tool_calls: [...a[0].tool_calls!, ...b[0].tool_calls!] }, b[1]])
  expect(repaired[0].tool_calls?.map(c => c.id)).toEqual(['b'])
  expect(repaired[1]).toEqual(b[1]); expect(JSON.stringify(repaired)).toContain('unavailable')
  assertPairs(repaired)
})

it('builds working-memory effects only from local successful results, not denied or missing intents', async () => {
  const { completedToolCalls } = await import('../electron/context-projection')
  const calls = ['ok', 'denied', 'failed', 'missing'].map(id => ({ id, function: { name: 'write_file', arguments: JSON.stringify({ path: id }) } }))
  const messages = [{ role: 'assistant', tool_calls: calls }, { role: 'tool', tool_call_id: 'ok', content: 'Wrote file' },
    { role: 'tool', tool_call_id: 'denied', content: '[Denied by user] not approved' }, { role: 'tool', tool_call_id: 'failed', content: 'Error: Access denied' },
    { role: 'user', content: 'Next task' }, ...pair('missing', 'A different turn must not satisfy the missing result')]
  expect(completedToolCalls(messages, 0).map(call => call.id)).toEqual(['ok'])
})

it('bounds the protected research history by whole batches even with only two real user turns', () => {
  const messages: ContextMessage[] = [
    {role:'user', content:'topic'}, {role:'user',content:'approved'},
    ...pair('large'), ...pair('old'), {role:'user',content:'snapshot'},
    ...pair('a'), ...pair('b'), {role:'user',content:'new snapshot'},
    {role:'assistant',tool_calls:[...pair('c')[0].tool_calls!,...pair('d')[0].tool_calls!]},
    pair('c')[1], pair('d')[1],
  ]
  expect(recentContextBoundary(messages,4)).toBe(0)
  expect(recentContextBoundary(messages,4,3)).toBe(7)
  assertPairs(messages.slice(recentContextBoundary(messages,4,3)))
})
