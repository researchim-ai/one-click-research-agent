import type { ModelVariantInfo } from './electron/types'

export type SelectionMode = 'auto' | 'manual'
export interface ModelSelectionPreferences {
  lastQuant: string
  ctxSize: number | null
  modelSelectionMode?: SelectionMode
  contextSelectionMode?: SelectionMode
}
/** A conservative starting point, not a measured performance optimum. */
export function automaticContext(variant?: ModelVariantInfo): number {
  return Math.min(32768, variant?.maxCtx ?? 4096)
}
export function resolveModelSelection(variants: ModelVariantInfo[], preferences: ModelSelectionPreferences) {
  const modelMode = preferences.modelSelectionMode ?? 'manual'
  const contextMode = preferences.contextSelectionMode ?? (preferences.ctxSize ? 'manual' : 'auto')
  const preferred = variants.find(v => v.quant === preferences.lastQuant)
  // Retain an explicit choice even if resources changed; the UI must explain
  // that it cannot launch, rather than silently downloading another model.
  const variant = modelMode === 'manual' ? preferred
    : variants.find(v => v.recommended && v.fits) ?? variants.find(v => v.fits)
  const context = contextMode === 'manual' && preferences.ctxSize
    ? preferences.ctxSize : automaticContext(variant)
  const contextLimit = variant?.selectableMaxCtx ?? variant?.maxCtx ?? 0
  return { variant, quant: variant?.quant ?? preferences.lastQuant ?? '', context, modelMode, contextMode,
    canLaunch: Boolean(variant?.fits && context >= 4096 && context <= contextLimit) }
}
