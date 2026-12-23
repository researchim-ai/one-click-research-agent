import { useLayoutEffect, useRef, useState } from 'react'

export function observeChatScroll(view: HTMLElement, list: HTMLElement, onPause: (paused: boolean) => void) {
  let following = true
  let lastTop = view.scrollTop
  function follow(value: boolean) {
    if (following === value) return
    following = value
    onPause(!value)
  }
  function scroll() {
    const top = view.scrollTop
    if (view.scrollHeight - top - view.clientHeight <= 2) follow(true)
    // A scroll event from our own write may arrive after more tokens have landed.
    else if (top < lastTop) follow(false)
    lastTop = top
  }
  function resize() {
    if (!view.clientHeight) return
    if (view.scrollHeight <= view.clientHeight) follow(true)
    if (following) view.scrollTop = view.scrollHeight
    lastTop = view.scrollTop
  }
  const observer = new ResizeObserver(resize)
  observer.observe(view)
  observer.observe(list)
  view.addEventListener('scroll', scroll)
  resize()
  return {
    resume() { follow(true); resize() },
    disconnect() { observer.disconnect(); view.removeEventListener('scroll', scroll) },
  }
}

export function useChatScroll() {
  const viewRef = useRef<HTMLDivElement>(null)
  const messageListRef = useRef<HTMLDivElement>(null)
  const [paused, setPaused] = useState(false)
  const control = useRef<ReturnType<typeof observeChatScroll> | null>(null)
  useLayoutEffect(() => {
    const observer = observeChatScroll(viewRef.current!, messageListRef.current!, setPaused)
    control.current = observer
    return () => observer.disconnect()
  }, [])
  return { viewRef, messageListRef, paused, resume: () => control.current?.resume() }
}
