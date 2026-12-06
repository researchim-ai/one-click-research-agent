import { useEffect, useRef, type RefObject } from 'react'

/** Keyboard containment and focus restoration for transient workspace panels. */
export function usePanelFocus(open: boolean, ref: RefObject<HTMLElement | null>, onClose: () => void, modal = true) {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    if (!open || !ref.current) return
    const previous = document.activeElement as HTMLElement | null
    const panel = ref.current
    if (modal) panel.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && (modal || panel.contains(document.activeElement))) {
        event.preventDefault(); event.stopPropagation(); close.current(); return
      }
      if (!modal || event.key !== 'Tab') return
      const controls = [...panel.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]')].filter(el => el.getClientRects().length > 0)
      const first = controls[0], last = controls[controls.length-1]
      if (!first) { event.preventDefault(); return }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel)) { event.preventDefault(); first.focus() }
    }
    // Capture prevents an Escape from closing a lower panel at the same time.
    panel.addEventListener('keydown', onKey, true)
    return () => { panel.removeEventListener('keydown', onKey, true); if (modal && previous?.isConnected) previous.focus() }
  }, [open, modal, ref])
}
