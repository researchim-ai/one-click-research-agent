import { terminateCommandTree } from './command-runner'
import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { releaseExitedWorkerJournals } from './durable-run'
import type { RunTarget } from './project-runs'
import type { AgentEvent } from './types'
import type { Session } from './agent'
const AGENT_INACTIVITY_TIMEOUT_MS = 8 * 60 * 1000
export interface DesktopRun { activity?: AgentEvent['activity']; commandPids?: Set<number>; stop?: () => Promise<void>; runId?: string; startedAt?: number; pendingApprovalEvents?: Map<string, AgentEvent>; worker: Worker | null; resolve: (value: string) => void; timer?: NodeJS.Timeout; approvals: Set<(...args: any[]) => void>; cancelRequested: boolean }
export const pendingQueueRequests = new Map<string, { worker: Worker; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
export interface DesktopWorkerHooks {
  workerPath: string
  emit(event: AgentEvent): void
  addApproval(handler: (...args: any[]) => void): void
  removeApproval(handler: (...args: any[]) => void): void
  saveSession(session: Session, immediate?: boolean): void
  notifyWorkspaceChanged(): void
  ensureWebSearch?(progress: (label: string) => void): Promise<import('./types').WebSearchStatus>
  browserAction?(args: Record<string, any>): Promise<string>
  queryCtxSize(): Promise<number>
  release(): void
}

export function startDesktopAgentWorker(target: RunTarget, run: DesktopRun, payload: Record<string, unknown>, hooks: DesktopWorkerHooks): void {
  run.runId ??= randomUUID(); run.startedAt ??= Date.now(); run.pendingApprovalEvents ??= new Map(); run.commandPids ??= new Set()
  const worker = new Worker(hooks.workerPath, { stdout: true, stderr: true })
  const threadId = worker.threadId
  run.worker = worker
  let settled = false, finalResult = ''
  let exited = false
  let resolveExit!: () => void
  const exitDone = new Promise<void>(resolve => { resolveExit = resolve })
  run.stop = async () => {
    run.cancelRequested = true
    if (!exited) { worker.postMessage({ type: 'cancel' }); await worker.terminate() }
    await exitDone
  }
  const emit = (event: AgentEvent) => { if (event.type === 'agent_activity') run.activity = event.activity; hooks.emit({ ...event, ...target, runId: run.runId }) }
  const cleanup = () => {
    if (run.timer) clearTimeout(run.timer)
    for (const handler of run.approvals) hooks.removeApproval(handler)
    run.approvals.clear(); run.pendingApprovalEvents?.clear()
    for (const [id, request] of pendingQueueRequests) {
      if (request.worker !== worker) continue
      clearTimeout(request.timer); request.reject(new Error('Agent worker exited')); pendingQueueRequests.delete(id)
    }
  }
  const finish = (result: string) => {
    if (settled) return
    settled = true; cleanup()
    finalResult = result
    // Release only after worker exit: cancellation must not permit a second writer.
    void worker.terminate()
  }
  const arm = () => {
    if (run.timer) clearTimeout(run.timer)
    run.timer = setTimeout(() => {
      if (run.approvals.size) { arm(); return }
      worker.postMessage({ type: 'cancel' })
      finish('Error: Агент не присылал прогресс более 8 минут. Проверьте сервер и продолжите задачу из сохранённого состояния.')
    }, AGENT_INACTIVITY_TIMEOUT_MS)
  }
  worker.stdout?.on('data', chunk => console.log(`[agent-worker ${target.sessionId}] ${String(chunk).trimEnd()}`))
  worker.stderr?.on('data', chunk => console.error(`[agent-worker ${target.sessionId}] ${String(chunk).trimEnd()}`))
  worker.on('message', (msg: any) => {
    if (msg.type === 'command-process' && Number.isSafeInteger(msg.pid) && msg.pid > 1 && msg.pid !== process.pid) {
      if (msg.state === 'started') run.commandPids!.add(msg.pid)
      else if (msg.state === 'stopped') run.commandPids!.delete(msg.pid)
      return
    }
    if (settled) return
    arm()
    if (msg.type === 'queue-ack') {
      const request = pendingQueueRequests.get(msg.requestId)
      if (request?.worker === worker) {
        clearTimeout(request.timer); pendingQueueRequests.delete(msg.requestId)
        if (msg.error) request.reject(new Error(msg.error)); else request.resolve()
      }
    } else if (msg.type === 'search-request') {
      void (hooks.ensureWebSearch ? hooks.ensureWebSearch(label => { if (!settled) worker.postMessage({ type: 'search-progress', id: msg.id, label }) }) : Promise.reject(new Error('Search backend adapter unavailable'))).then(status => { if (!settled) worker.postMessage({ type: 'search-result', id: msg.id, status }) }).catch(error => { if (!settled) worker.postMessage({ type: 'search-result', id: msg.id, error: String(error.message ?? error) }) })
    } else if (msg.type === 'browser-request') {
      void (hooks.browserAction ? hooks.browserAction(msg.args) : Promise.reject(new Error('Browser adapter unavailable'))).then(result => { if (!settled) worker.postMessage({ type: 'browser-result', id: msg.id, result }) }).catch(error => { if (!settled) worker.postMessage({ type: 'browser-result', id: msg.id, error: String(error.message ?? error) }) })
    } else if (msg.type === 'emit') emit(msg.event)
    else if (msg.type === 'approval') {
      const handler = (_: any, id: string, approved: boolean) => {
        if (id !== msg.approvalId) return
        hooks.removeApproval(handler); run.approvals.delete(handler); run.pendingApprovalEvents?.delete(id)
        if (!settled) worker.postMessage({ type: 'approval-result', approvalId: id, approved: approved === true })
      }
      run.approvals.add(handler); hooks.addApproval(handler)
      const event: AgentEvent = { type: 'command_approval', name: msg.name, args: msg.args, approvalId: msg.approvalId, ...target, runId: run.runId }
      run.pendingApprovalEvents!.set(msg.approvalId, structuredClone(event))
      emit(event)
    } else if (msg.type === 'workspace-changed') hooks.notifyWorkspaceChanged()
    else if (msg.type === 'session-update') {
      try { hooks.saveSession(msg.session) } catch (error: any) { worker.postMessage({ type: 'cancel' }); finish(`Error: session save failed: ${error.message}`) }
    } else if (msg.type === 'query-ctx') {
      void hooks.queryCtxSize().then(ctxSize => {
        if (!settled) worker.postMessage({ type: 'query-ctx-result', id: msg.id, ctxSize })
      }).catch(error => finish(`Error: Context query failed: ${error.message}`))
    } else if (msg.type === 'done') {
      try { if (msg.session) hooks.saveSession(msg.session, true) }
      catch (error: any) { msg.result = `Error: session save failed: ${error.message}` }
      finish(msg.result ?? '')
    }
  })
  worker.on('error', error => finish(`Error: Agent worker failed: ${error.message}`))
  worker.on('exit', async code => {
    exited = true
    if (!settled) finish(`Error: Agent worker exited unexpectedly (code ${code}).`)
    const cleanupResults = await Promise.allSettled([...run.commandPids!].map(pid => terminateCommandTree(pid)))
    const failure = cleanupResults.find(r => r.status === 'rejected')
    if (failure?.status === 'rejected') finalResult = 'Error: Command cleanup requires review: ' + String(failure.reason)
    else run.commandPids!.clear()
    // Cleanup failures must be visible, but must not leave the caller/shutdown
    // waiting forever for an exit that already happened.
    for (const action of [() => releaseExitedWorkerJournals(threadId), cleanup, hooks.release]) {
      try { action() } catch (error: any) { finalResult = 'Error: Run cleanup requires review: ' + String(error.message ?? error) }
    }
    try { emit({ type: 'run_finished', content: finalResult }) }
    finally { run.resolve(finalResult); resolveExit() }
  })
  arm()
  worker.postMessage({ type: 'run', payload })
  if (run.cancelRequested) worker.postMessage({ type: 'cancel' })
}


/** Live approvals can be rendered again after a UI reload; no new approval is granted. */
export function desktopRunSnapshot(target: RunTarget, run: DesktopRun) {
  return { ...target, runId: run.runId, startedAt: run.startedAt, activity: run.activity ? structuredClone(run.activity) : undefined,
    pendingApprovals: structuredClone([...(run.pendingApprovalEvents?.values() ?? [])]) }
}
