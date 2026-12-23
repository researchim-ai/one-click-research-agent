import type { ChatMessage, ToolCall } from '../hooks/useAgent'
import { toolFailed } from './tool-presentation'

export function callState(tool: ToolCall, busy: boolean) {
  if (tool.searchDisposition) return tool.searchDisposition
  if (tool.approvalStatus === 'denied' || toolFailed(tool.result, tool.failed)) return 'failed'
  if (tool.interrupted || (tool.result === undefined && !busy)) return 'interrupted'
  return tool.result === undefined ? 'running' : 'ok'
}

export function countCalls(calls: Iterable<ToolCall>, busy: boolean) {
  const counts = { total: 0, ok: 0, running: 0, failed: 0, interrupted: 0, skipped: 0, recovered: 0 }
  for (const call of calls) {
    counts.total++
    counts[callState(call, busy)]++
  }
  return counts
}
export type CallCounts = ReturnType<typeof countCalls>

type Entry = { id: string; tool: ToolCall } | { id: string; note: string }
export type ActivityBatch = { kind: 'batch'; id: string; entries: Entry[]; calls: ToolCall[] }
type Row = ActivityBatch | { kind: 'message'; message: ChatMessage }

// Only fold known progress notices. Warnings, decisions and unknown statuses stay visible.
const routine = ['🗜', '🔧 Проверки пока не пройдены', '🔧 Quality checks pending', '🔧 Продолжаю исследование:', '🔧 Continuing research:',
  '✅ Проверки качества пройдены', '✅ Quality checks passed',
  'Проверяю итоговый отчёт…', 'Checking the final report…']

export function chatRows(messages: readonly ChatMessage[]): Row[] {
  const rows: Row[] = []
  let batch: ActivityBatch | undefined
  for (const message of messages) {
    const calls = message.toolCalls ?? []
    if (message.role === 'status' && batch && !message.corpusSelection && !message.planCheckpoint &&
        routine.some(prefix => message.content.startsWith(prefix))) {
      batch.entries.push({ id: message.id, note: message.content })
      continue
    }
    const groupable = message.role === 'assistant' && !message.planCheckpoint && !message.corpusSelection &&
      !message.streamingFile && !message.thinking && !calls.some(t => t.approvalStatus === 'pending')
    if (groupable && calls.length) {
      if (!batch) {
        batch = { kind: 'batch', id: message.id, entries: [], calls: [] }
        rows.push(batch)
      }
      calls.forEach((tool,i) => {
        batch!.calls.push(tool)
        batch!.entries.push({ id: message.id + ':' + i, tool })
      })
      if (!message.content.trim()) continue
      rows.push({ kind: 'message', message: { ...message, toolCalls: undefined } })
    } else {
      if (groupable && message.done && !message.content) continue
      rows.push({ kind: 'message', message })
    }
    batch = undefined
  }
  return rows
}
