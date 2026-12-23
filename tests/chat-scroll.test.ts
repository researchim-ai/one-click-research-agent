import { expect, it, vi } from 'vitest'
import { observeChatScroll } from '../src/hooks/useChatScroll'

it('follows growing messages and viewport changes until the reader scrolls up', () => {
  let resize!: () => void
  const disconnect = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe() {}
    disconnect = disconnect
  })
  try {
    let top = 0
    const view = Object.assign(new EventTarget(), { scrollHeight: 600, clientHeight: 400 })
    Object.defineProperty(view, 'scrollTop', { get: () => top, set: y => { top = Math.min(y, view.scrollHeight - view.clientHeight) } })
    const pause = vi.fn()
    const control = observeChatScroll(view as HTMLElement, view as HTMLElement, pause)
    expect(top).toBe(200)
    view.scrollHeight += 180
    view.dispatchEvent(new Event('scroll'))
    resize()
    expect(top).toBe(380)
    top = 100
    view.dispatchEvent(new Event('scroll'))
    view.scrollHeight += 400
    resize()
    expect(top).toBe(100)
    expect(pause).toHaveBeenLastCalledWith(true)
    top = 780
    view.dispatchEvent(new Event('scroll'))
    view.clientHeight -= 35
    resize()
    expect(top).toBe(815)
    top = 0
    view.dispatchEvent(new Event('scroll'))
    control.resume()
    expect(top).toBe(815)
    expect(pause).toHaveBeenLastCalledWith(false)
    control.disconnect()
    expect(disconnect).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals() }
})
