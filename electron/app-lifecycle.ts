import type { App, BrowserWindow } from 'electron'

/** Hold the Electron parent until its owned server/workers have stopped. */
export function configureDesktopLifecycle(app: Pick<App, 'isPackaged' | 'requestSingleInstanceLock' | 'quit' | 'on'>, options: {
  getWindow(): Pick<BrowserWindow, 'isDestroyed' | 'isMinimized' | 'restore' | 'show' | 'focus'> | null
  stopResources(): Promise<void>
  reportError(error: unknown): void
  platform?: NodeJS.Platform
}): boolean {
  const primary = !app.isPackaged || app.requestSingleInstanceLock()
  if (!primary) { app.quit(); return false }
  let exiting = false, pending: Promise<void> | null = null
  const stop = () => pending ??= Promise.resolve().then(options.stopResources)
    .catch(error => { options.reportError(error) }).finally(() => { pending = null })
  app.on('second-instance', () => {
    const window = options.getWindow()
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show(); window.focus()
  })
  app.on('window-all-closed', () => {
    if ((options.platform ?? process.platform) === 'darwin') void stop()
    else app.quit() // before-quit owns the one cleanup/quit sequence.
  })
  app.on('before-quit', event => {
    if (exiting) return
    event.preventDefault()
    void stop().then(() => { exiting = true; app.quit() })
  })
  return true
}
