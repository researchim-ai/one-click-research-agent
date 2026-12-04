import { canonicalWorkspaceIdentity } from './workspace-identity'

export interface RunTarget { workspace: string; sessionId: string }
export function runTargetKey(target: RunTarget): string { return `${canonicalWorkspaceIdentity(target.workspace)}\0${target.sessionId}` }
/** Reservation precedes any async preparation. One writer per project; separate
 * projects may run together. Inference slots remain owned by the shared backend. */
export class ProjectRuns<T> {
  private entries = new Map<string, { target: RunTarget; value: T }>()
  constructor(private readonly limit = 4) {}
  get size() { return this.entries.size }
  has(target: RunTarget) { return this.entries.has(runTargetKey(target)) }
  get(target: RunTarget) { return this.entries.get(runTargetKey(target))?.value }
  workspaceBusy(workspace: string): boolean { return [...this.entries.values()].some(e => canonicalWorkspaceIdentity(e.target.workspace) === canonicalWorkspaceIdentity(workspace)) }
  reserve(target: RunTarget, value: T): void {
    const workspace = canonicalWorkspaceIdentity(target.workspace)
    if (this.workspaceBusy(workspace)) throw new Error('В этом проекте уже выполняется задача. Дождитесь завершения или используйте другой проект.')
    if (this.entries.size >= this.limit) throw new Error(`Одновременно разрешено до ${this.limit} проектов. Дождитесь завершения одной задачи.`)
    this.entries.set(runTargetKey(target), { target: { ...target }, value })
  }
  release(target: RunTarget, value: T): void { if (this.get(target) === value) this.entries.delete(runTargetKey(target)) }
  values() { return [...this.entries.values()] }
}
