import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { threadId } from 'node:worker_threads'
import { appDataRoot } from './data-dir'
import { writeFileAtomic, removeOwnedFileSync } from './atomic-file'
import { canonicalWorkspaceIdentity } from './workspace-identity'

export class DurabilityError extends Error {}
export class RecoveryRequiredError extends Error {
  constructor(public readonly actions: JournalAction[]) {
    super(`Recovery required: ${actions.map(a => `${a.name} (${a.id})`).join(', ')}. Review the interrupted actions before continuing.`)
  }
}
export interface JournalAction {
  id: string; name: string; args: Record<string, any>; key: string
  status: 'running' | 'completed' | 'not_executed' | 'retry_allowed'; retrySafe: boolean; result?: string
}
export interface InboxMessage { id: string; text: string; mode: 'steer' | 'followup'; at: number }
interface JournalState {
  version: 1; seq: number; session: any
  active: null | { id: string; recovering: boolean; actions: JournalAction[] }
  inbox: InboxMessage[]
  receipts: Record<string, string>
}
const readonlyTools = new Set(['read_data', 'job_status', 'list_jobs', 'wait_job', 'compare_jobs','read_file', 'list_directory', 'find_files', 'search_files', 'get_current_time',
  'list_corpus', 'list_selected_corpus', 'list_evidence', 'evidence_matrix', 'evidence_coverage_by_plan',
  'full_text_status', 'list_research_skills', 'load_research_skill', 'recommend_research_skills'])
const retrySafeTools = new Set(['search_arxiv', 'search_openalex', 'search_huggingface_papers', 'search_web',
  'search_crossref', 'search_semantic_scholar', 'search_pubmed', 'search_biorxiv', 'search_europe_pmc',
  'smart_search', 'search_knowledge', 'recall_findings'])
function stable(value: any): any {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]))
  return value
}
const digest = (value: any) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function journalFile(workspace: string, sessionId: string): string {
  const canonical = canonicalWorkspaceIdentity(workspace)
  return path.join(appDataRoot(), 'engine-journals', digest(canonical).slice(0, 24), digest(sessionId) + '.json')
}

/** A checksummed, fsynced append log with atomic snapshots. One owner holds the lease
 * across asynchronous tools. Snapshot seq makes snapshot + WAL rotation crash-safe.
 */
export class DurableRunJournal {
  private state: JournalState = { version: 1, seq: 0, session: null, active: null, inbox: [], receipts: {} }
  private leased = false
  private poisoned = false
  private validBytes = 0
  private token = randomUUID()
  constructor(readonly file: string) { this.load() }
  private get wal() { return this.file + '.wal' }
  private get lock() { return this.file + '.lock' }

  private load(): void {
    if (fs.existsSync(this.file)) {
      const state = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (state.version !== 1 || !Number.isSafeInteger(state.seq) || !Array.isArray(state.inbox)) throw new DurabilityError('Invalid journal snapshot')
      this.state = { ...state, receipts: state.receipts ?? {} }
    }
    const data = fs.existsSync(this.wal) ? fs.readFileSync(this.wal, 'utf8') : ''
    const lines = data.split('\n'); lines.pop() // only a newline-terminated record is committed
    for (const line of lines) {
      try {
        const { hash, ...record } = JSON.parse(line)
        if (hash !== digest(record)) throw new Error('checksum mismatch')
        if (record.seq > this.state.seq) {
          if (record.seq !== this.state.seq + 1) throw new Error('sequence gap')
          this.apply(record.type, record.data); this.state.seq = record.seq
        }
      } catch (error: any) { throw new DurabilityError(`Corrupt journal record: ${error.message}`) }
      this.validBytes += Buffer.byteLength(line + '\n')
    }
  }
  claim(): void {
    // Serialize stale-owner reclamation as well as fresh claims. A crashed claim
    // guard fails closed; the parent can remove it after the owning worker exits.
    const guard = this.file + '.claim.lock'
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    let fd: number
    try { fd = fs.openSync(guard, 'wx', 0o600) } catch (error: any) {
      throw new DurabilityError(`Journal claim is busy or was interrupted; inspect ${guard}: ${error.message}`)
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, threadId, token: this.token })); fs.fsyncSync(fd)
      this.claimUnderGuard()
    } finally { fs.closeSync(fd); removeOwnedFileSync(guard) }
  }
  private claimUnderGuard(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    try {
      const fd = fs.openSync(this.lock, 'wx', 0o600)
      try {
        try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, threadId, token: this.token })); fs.fsyncSync(fd) }
        finally { fs.closeSync(fd) }
      } catch (error) {
        // Exclusive creation succeeded, but ownership was never durably established.
        // Do not strand an apparently live PID lease after a failed fsync/write/close.
        removeOwnedFileSync(this.lock)
        throw error
      }
    } catch (error: any) {
      if (error.code !== 'EEXIST') throw error
      let owner: any
      try { owner = JSON.parse(fs.readFileSync(this.lock, 'utf8')) } catch { throw new DurabilityError('Journal lease is unreadable; review it before recovery') }
      if (!Number.isInteger(owner.pid) || owner.pid <= 0) throw new DurabilityError('Invalid journal owner')
      try { process.kill(owner.pid, 0) } catch (alive: any) {
        if (alive.code === 'ESRCH') { removeOwnedFileSync(this.lock); return this.claimUnderGuard() }
      }
      throw new DurabilityError('This session journal is owned by a running process or worker')
    }
    this.leased = true
    // Reload under the lease: an inspector may have been created before another run settled.
    this.state = { version: 1, seq: 0, session: null, active: null, inbox: [], receipts: {} }; this.validBytes = 0
    try {
      this.load()
      if (fs.existsSync(this.wal) && fs.statSync(this.wal).size !== this.validBytes) {
        const fd = fs.openSync(this.wal, 'r+'); try { fs.ftruncateSync(fd, this.validBytes); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      }
    } catch (error) { this.close(); throw error }
  }
  close(): void {
    if (!this.leased) return
    const owner = JSON.parse(fs.readFileSync(this.lock, 'utf8'))
    if (owner.token === this.token) removeOwnedFileSync(this.lock)
    this.leased = false
  }
  assertHealthy(): void {
    if (this.poisoned || !this.leased) throw new DurabilityError('Journal unavailable; execution stopped before further side effects')
  }
  private append(type: string, data: any): void {
    this.assertHealthy()
    const record = { seq: this.state.seq + 1, type, data }
    try {
      const fd = fs.openSync(this.wal, 'a', 0o600)
      try { fs.writeFileSync(fd, JSON.stringify({ ...record, hash: digest(record) }) + '\n'); fs.fsyncSync(fd) }
      finally { fs.closeSync(fd) }
      this.apply(type, structuredClone(data)); this.state.seq = record.seq
      if (fs.statSync(this.wal).size > 16 * 1024 * 1024) this.compact()
    } catch (error: any) { this.poisoned = true; throw new DurabilityError(`Journal write failed: ${error.message}`) }
  }
  private apply(type: string, data: any): void {
    switch (type) {
      case 'start': this.state.session = data.session; this.state.active = { id: data.id, recovering: data.recovering, actions: data.actions }; break
      case 'checkpoint': this.state.session = data; break
      case 'session-tail': {
        const previous = this.state.session
        if (!Array.isArray(previous?.messages) || !Number.isSafeInteger(data.keep) ||
            data.keep < 0 || data.keep > previous.messages.length || !Array.isArray(data.tail)) {
          throw new DurabilityError('Invalid session prefix')
        }
        const next = { ...previous, ...data.fields }
        for (const key of data.removed) delete next[key]
        next.messages = previous.messages.slice(0, data.keep).concat(data.tail)
        this.state.session = next
        break
      }
      case 'action': this.state.active!.actions.push(data); break
      case 'result': Object.assign(this.state.active!.actions.find(a => a.id === data.id)!, data); break
      case 'settled': this.state.session = data; this.state.active = null; break
      case 'enqueue':
        if (!Object.hasOwn(this.state.receipts, data.id)) {
          Object.defineProperty(this.state.receipts, data.id, { value: digest({ text: data.text, mode: data.mode }), enumerable: true, writable: true, configurable: true })
          this.state.inbox.push(data)
        }
        break
      case 'consume':
        this.state.session = data.session; this.state.inbox = this.state.inbox.filter(m => !data.ids.includes(m.id))
        if (data.nextTaskId) this.state.active = { id: data.nextTaskId, recovering: false, actions: [] }
        break
      case 'remove': this.state.inbox = this.state.inbox.filter(m => m.id !== data.id); break
      default: throw new Error(`Unknown journal event: ${type}`)
    }
  }
  private compact(): void {
    writeFileAtomic(this.file, JSON.stringify(this.state))
    writeFileAtomic(this.wal, '')
    this.validBytes = 0
  }
  inspect() { return structuredClone({ active: this.state.active, inbox: this.state.inbox, acceptedInputIds: Object.keys(this.state.receipts) }) }
  pendingInputs(mode?: InboxMessage['mode']): InboxMessage[] {
    return structuredClone(mode ? this.state.inbox.filter(m => m.mode === mode) : this.state.inbox)
  }
  hasPendingInputs(): boolean { return this.state.inbox.length > 0 }
  recoveryView() {
    return structuredClone({
      active: this.state.active ? { ...this.state.active, actions: this.state.active.actions.filter(a => a.status === 'running' && !a.retrySafe) } : null,
      inbox: this.state.inbox, acceptedInputIds: Object.keys(this.state.receipts),
    })
  }
  start(id: string, session: any): { session: any; recovered: boolean } {
    this.assertHealthy()
    const previous = this.state.active
    const blocked = previous?.actions.filter(a => a.status === 'running' && !a.retrySafe) ?? []
    if (blocked.length) throw new RecoveryRequiredError(blocked)
    const recovering = !!previous
    const restored = structuredClone(recovering ? this.state.session ?? session : session)
    if (recovering) {
      for (const action of previous!.actions.filter(a => a.status === 'completed')) {
        const callId = 'recovered-' + action.id
        if (restored.messages.some((m: any) => m.tool_call_id === callId)) continue
        restored.messages.push({ role: 'assistant', tool_calls: [{ id: callId, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.args) } }] },
          { role: 'tool', tool_call_id: callId, content: action.result ?? '' })
      }
      restored.messages.push({ role: 'user', content: '[Runtime recovery] The completed actions above were recovered from durable storage. Their effects already happened. Continue the interrupted task; do not repeat them.' })
      restored.journalRecoveredRunId = previous!.id
    }
    const actions = (previous?.actions ?? []).map(a => a.status === 'running'
      ? { ...a, status: 'retry_allowed', result: 'Interrupted retry-safe task; no automatic replay was performed.' } : a)
    this.append('start', { id, session: restored, recovering, actions })
    return { session: restored, recovered: recovering }
  }
  checkpoint(session: any): void {
    this.assertHealthy()
    const previous = this.state.session
    if (!Array.isArray(previous?.messages) || !Array.isArray(session?.messages) || previous.id !== session.id) {
      return this.append('checkpoint', session)
    }
    // Previous state is an independent clone. Compare values, since tools and
    // compaction can edit earlier messages in place or shorten the history.
    let keep = 0
    const limit = Math.min(previous.messages.length, session.messages.length)
    while (keep < limit && isDeepStrictEqual(previous.messages[keep], session.messages[keep])) keep++
    const fields = Object.fromEntries(Object.entries(session).filter(([key, value]) =>
      key !== 'messages' && value !== undefined && !isDeepStrictEqual(previous[key], value)))
    const removed = Object.keys(previous).filter(key => !Object.hasOwn(session, key) || session[key] === undefined)
    if (keep === previous.messages.length && keep === session.messages.length &&
        !removed.length && !Object.keys(fields).length) return
    this.append('session-tail', { keep, tail: session.messages.slice(keep), fields, removed })
  }
  settle(session: any): void {
    const pending = this.state.active?.actions.filter(a => a.status === 'running' && !a.retrySafe) ?? []
    if (pending.length) throw new RecoveryRequiredError(pending)
    this.append('settled', session); this.compact()
  }
  resolve(actionId: string, status: 'completed' | 'not_executed', result: string): void {
    if (typeof result !== 'string' || !result.trim()) throw new Error('A recovery explanation is required')
    const action = this.state.active?.actions.find(a => a.id === actionId)
    if (!action || action.status !== 'running') throw new Error('No such interrupted action')
    this.append('result', { id: actionId, status, result })
  }
  enqueue(message: InboxMessage): void {
    if (!message.id || !message.text.trim()) throw new Error('A nonempty message and id are required')
    if (!['steer', 'followup'].includes(message.mode)) throw new Error('Invalid inbox mode')
    const accepted = Object.hasOwn(this.state.receipts, message.id)
    if (accepted && this.state.receipts[message.id] !== digest({ text: message.text, mode: message.mode })) throw new Error('Message id reused with different content')
    if (!accepted) this.append('enqueue', message)
  }
  consume(ids: string[], session: any, nextTask = false): void {
    this.append('consume', { ids, session, nextTaskId: nextTask ? randomUUID() : null })
  }
  remove(id: string): void { this.append('remove', { id }) }
  private begin(name: string, args: Record<string, any>, forceUnsafe = false): { id: string } | { cached: string } {
    this.assertHealthy()
    const pending = this.state.active?.actions.filter(a => a.status === 'running' && !a.retrySafe) ?? []
    if (pending.length) throw new RecoveryRequiredError(pending)
    const key = digest(stable({ name, args }))
    if (this.state.active?.recovering) {
      const saved = this.state.active.actions.find(a => a.key === key && a.status === 'completed')
      if (saved) return { cached: saved.result ?? '' }
    }
    const action: JournalAction = { id: randomUUID(), name, args, key, status: 'running',
      retrySafe: !forceUnsafe && retrySafeTools.has(name) }
    this.append('action', action)
    return { id: action.id }
  }
  toolSync(name: string, args: Record<string, any>, action: () => string, forceUnsafe = false): string {
    if (!forceUnsafe && readonlyTools.has(name)) { this.assertHealthy(); return action() }
    const started = this.begin(name, args, forceUnsafe)
    if ('cached' in started) return started.cached
    const result = action()
    this.append('result', { id: started.id, status: 'completed', result })
    return result
  }
  async toolAsync(name: string, args: Record<string, any>, action: () => Promise<string>, forceUnsafe = false): Promise<string> {
    if (!forceUnsafe && readonlyTools.has(name)) { this.assertHealthy(); return action() }
    const started = this.begin(name, args, forceUnsafe)
    if ('cached' in started) return started.cached
    const result = await action()
    this.append('result', { id: started.id, status: 'completed', result })
    return result
  }
}

const scope = new AsyncLocalStorage<{ journal: DurableRunJournal; nested: boolean }>()
export function withDurableRun<T>(journal: DurableRunJournal, operation: () => T): T {
  return scope.run({ journal, nested: false }, operation)
}
export function durableToolSync(name: string, args: Record<string, any>, action: () => string, forceUnsafe = false): string {
  const current = scope.getStore()
  return !current || current.nested ? action() : current.journal.toolSync(name, args, () => scope.run({ ...current, nested: true }, action), forceUnsafe)
}
export function durableToolAsync(name: string, args: Record<string, any>, action: () => Promise<string>, forceUnsafe = false): Promise<string> {
  const current = scope.getStore()
  return !current || current.nested ? action() : current.journal.toolAsync(name, args, () => scope.run({ ...current, nested: true }, action), forceUnsafe)
}

/** Called only after a worker's exit event; never releases a live worker's lease. */
export function releaseExitedWorkerJournals(exitedThreadId: number): void {
  const root = path.join(appDataRoot(), 'engine-journals')
  if (!fs.existsSync(root)) return
  for (const dir of fs.readdirSync(root)) {
    const folder = path.join(root, dir)
    if (!fs.statSync(folder).isDirectory()) continue
    for (const file of fs.readdirSync(folder).filter(f => f.endsWith('.lock'))) {
      const lock = path.join(folder, file)
      try {
        const owner = JSON.parse(fs.readFileSync(lock, 'utf8'))
        if (owner.pid === process.pid && owner.threadId === exitedThreadId) removeOwnedFileSync(lock)
      } catch { /* unreadable leases require explicit inspection */ }
    }
  }
}

export function inspectAgentJournal(workspace: string, sessionId: string) {
  return new DurableRunJournal(journalFile(workspace, sessionId)).inspect()
}
export function inspectAgentRecovery(workspace: string, sessionId: string) {
  return new DurableRunJournal(journalFile(workspace, sessionId)).recoveryView()
}
export function resolveAgentAction(workspace: string, sessionId: string, actionId: string,
  status: 'completed' | 'not_executed', explanation: string): void {
  if (status !== 'completed' && status !== 'not_executed') throw new Error('Invalid recovery decision')
  const journal = new DurableRunJournal(journalFile(workspace, sessionId))
  journal.claim()
  try { journal.resolve(actionId, status, explanation) } finally { journal.close() }
}
export function removeQueuedInput(workspace: string, sessionId: string, id: string): void {
  const journal = new DurableRunJournal(journalFile(workspace, sessionId))
  journal.claim()
  try { journal.remove(id) } finally { journal.close() }
}

/** A user-requested chat reset drops idle queued tasks, not recovery evidence.
 * Hold the journal lease so a worker cannot start while the queue is cleared. */
export function clearIdleAgentInbox(workspace: string, sessionId: string): void {
  const journal = new DurableRunJournal(journalFile(workspace, sessionId))
  journal.claim()
  try {
    if (journal.inspect().active) throw new DurabilityError('Не удалось очистить чат: сначала восстановите прерванный запуск, чтобы сохранить сведения о выполненных действиях.')
    for (const input of journal.pendingInputs()) journal.remove(input.id)
  } finally { journal.close() }
}
