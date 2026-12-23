export interface BackendUpdateResult { previousTag: string | null; tag: string | null; variant?: string | null; updated: boolean }
interface BackendUpdateDependencies {
  hasActiveTasks(): boolean
  isRunning(): boolean
  stop(): Promise<void>
  install(cudaOnly?:boolean): Promise<BackendUpdateResult>
  restart(): Promise<boolean>
}

/** Invoked exclusively by the explicit update IPC. Updating an idle installation
 * must not unexpectedly load a model or allocate GPU memory.
 */
export class ManualBackendUpdater {
  private updating = false
  constructor(private readonly deps: BackendUpdateDependencies) {}
  get busy() { return this.updating }

  async run(cudaOnly = false): Promise<BackendUpdateResult & { restarted: boolean; wasRunning: boolean }> {
    if (this.updating) throw new Error('Обновление llama-server уже выполняется.')
    if (this.deps.hasActiveTasks()) throw new Error('Остановите задачи агента перед обновлением llama-server.')
    this.updating = true
    const wasRunning = this.deps.isRunning()
    try {
      if (wasRunning) await this.deps.stop()
      let result: BackendUpdateResult
      try { result = await this.deps.install(cudaOnly) }
      catch (error) {
        if (wasRunning) { try { await this.deps.restart() } catch {} }
        throw error
      }
      let restarted = false
      if (wasRunning) { try { restarted = await this.deps.restart() } catch {} }
      return { ...result, wasRunning, restarted }
    } finally { this.updating = false }
  }
}
