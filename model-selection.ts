import type { GpuInfo, ModelVariantInfo } from './electron/types'

export const AUTOMATIC_CONTEXT_TARGET = 131072

/** Resolve the first device consistently in setup, settings and the launcher.
 * An explicit index wins even if a different device has more free memory. */
export function initialGpuIndex(gpus: readonly GpuInfo[], requested?: number | null): number {
  if (gpus.some(g => g.index === requested)) return requested!
  const available = (g: GpuInfo) => Math.min(g.vramFreeMb, g.vramTotalMb)
  return [...gpus].sort((a,b) => Number(!!a.sharedMemory)-Number(!!b.sharedMemory)
    || available(b)-available(a) || a.index-b.index)[0]?.index ?? 0
}

export type SelectionMode = 'auto' | 'manual'
export interface ModelSelectionPreferences {
  lastQuant: string
  ctxSize: number | null
  modelSelectionMode?: SelectionMode
  contextSelectionMode?: SelectionMode
}
/** Prefer 128K; smaller machines use their largest safe context. */
export function automaticContext(variant?: ModelVariantInfo): number {
  if (variant?.diskContext) return variant.diskContext
  if(variant && variant.maxCtx<4096)return Math.min(16384,variant.selectableMaxCtx || 16384)
  return Math.min(AUTOMATIC_CONTEXT_TARGET, variant?.maxCtx ?? 4096)
}
export function resolveModelSelection(variants: ModelVariantInfo[], preferences: ModelSelectionPreferences) {
  const modelMode = preferences.modelSelectionMode ?? 'manual'
  const contextMode = preferences.contextSelectionMode ?? (preferences.ctxSize ? 'manual' : 'auto')
  const preferred = variants.find(v => v.quant === preferences.lastQuant)
  // Retain an explicit choice even if resources changed; the UI must explain
  // that it cannot launch, rather than silently downloading another model.
  const variant = modelMode === 'manual' ? preferred
    : variants.find(v => v.recommended && v.fits) ?? variants.find(v => v.fits)
      ?? [...variants].sort((a,b)=>a.sizeMb-b.sizeMb)[0]
  const context = contextMode === 'manual' && preferences.ctxSize
    ? preferences.ctxSize : automaticContext(variant)
  const contextLimit = variant?.selectableMaxCtx ?? variant?.maxCtx ?? 0
  return { variant, quant: variant?.quant ?? preferences.lastQuant ?? '', context, modelMode, contextMode,
    // Prediction for labels/recommendations, never a launch permission check.
    canLaunch: Boolean(variant?.fits && context >= 4096 && context <= variant.maxCtx),
    canAttemptLaunch: Boolean(variant && context >= 4096 && context <= contextLimit) }
}

/** Recommendation happens in the selector. Once accepted/downloaded, keep that
 * quant through Start even if free memory changes during setup. */
export function resolveModelLaunchSelection(variants:ModelVariantInfo[],preferences:ModelSelectionPreferences){
  return resolveModelSelection(variants,{...preferences,modelSelectionMode:'manual'})
}
