import { it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { configureDesktopLifecycle } from '../electron/app-lifecycle'

function fixture(primary = true, platform: NodeJS.Platform = 'win32') {
  const app = Object.assign(new EventEmitter(), { isPackaged: true, requestSingleInstanceLock: vi.fn(() => primary), quit: vi.fn() })
  let exited = false
  app.quit.mockImplementation(() => {
    const event = { preventDefault: vi.fn() }; app.emit('before-quit', event)
    if (!event.preventDefault.mock.calls.length) exited = true
  })
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  const stopResources = vi.fn(() => done), reportError = vi.fn()
  const window = { isDestroyed: () => false, isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn() }
  const accepted = configureDesktopLifecycle(app as any, { getWindow: () => window, stopResources, reportError, platform })
  return { app, accepted, stopResources, reportError, window, release, exited: () => exited }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

it('waits for the owned server before allowing Windows quit, including overlapping close events', async () => {
  const f = fixture()
  f.app.emit('window-all-closed'); f.app.quit(); await settle()
  expect(f.accepted).toBe(true); expect(f.exited()).toBe(false); expect(f.stopResources).toHaveBeenCalledTimes(1)
  f.release(); await settle()
  expect(f.exited()).toBe(true)
})
it('rejects a second packaged instance without starting cleanup and focuses the first window', () => {
  const secondary = fixture(false)
  expect(secondary.accepted).toBe(false); expect(secondary.exited()).toBe(true)
  expect(secondary.stopResources).not.toHaveBeenCalled()
  const primary = fixture()
  primary.app.emit('second-instance')
  expect(primary.window.restore).toHaveBeenCalledOnce(); expect(primary.window.focus).toHaveBeenCalledOnce()
})
it('keeps macOS reopen usable and cleans up again when a new window is later closed', async () => {
  const f = fixture(true, 'darwin')
  f.app.emit('window-all-closed'); f.release(); await settle()
  expect(f.exited()).toBe(false)
  f.app.emit('window-all-closed'); await settle()
  expect(f.stopResources).toHaveBeenCalledTimes(2)
  f.app.quit(); await settle(); expect(f.exited()).toBe(true)
})
