import type { GpuInfo, ModelVariantInfo, SystemResources } from './electron/types'

export const DEFAULT_QUANT = '4-UD-Q3_K_XL'
export const AUTOMATIC_CONTEXT_TARGET = 131072

/** Resolve the first device consistently in setup, settings and the launcher.
 * An explicit index wins even if a different device has more free memory. */
export function initialGpuIndex(gpus: readonly GpuInfo[], requested?: number | null): number {
  if (gpus.some(g => g.index === requested)) return requested!
  const available = (g: GpuInfo) => Math.min(g.vramFreeMb, g.vramTotalMb)
  return [...gpus].sort((a,b) => Number(!!a.sharedMemory)-Number(!!b.sharedMemory)
    || available(b)-available(a) || a.index-b.index)[0]?.index ?? 0
}

// Use installed capacities for the catalog. Browser tabs and other transient
// allocations may change the context estimate, but must not switch models.
export function usesCompactCudaProfile(res: SystemResources): boolean {
  const gpu = res.gpus[0]
  return res.gpus.length === 1 && res.cudaAvailable && !gpu.sharedMemory &&
    gpu.memoryType !== 'unknown' && (!gpu.backend || gpu.backend === 'cuda') &&
    res.ramTotalMb >= 14 * 1024 && res.ramTotalMb <= 16 * 1024 &&
    gpu.vramTotalMb >= 7800 && gpu.vramTotalMb <= 12 * 1024
}

// Hardware ranking is still useful for finding resident alternatives. In the
// desktop catalog highlight the preferred agent model when it has a viable plan.
export function desktopCatalog(res: SystemResources, variants: ModelVariantInfo[], cudaBackend = true) {
  const q3 = variants.find(v => v.quant === DEFAULT_QUANT)
  if (!q3) return variants
  if (cudaBackend && usesCompactCudaProfile(res)) return [{...q3, compactCuda: true, recommended: true}]
  if (!q3.fits && !(cudaBackend && q3.diskContext)) return variants
  return variants.map(v => ({...v, recommended: v === q3}))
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
  const variant = variants.find(v=>v.compactCuda) ?? (modelMode === 'manual' ? preferred
    : variants.find(v => v.quant === DEFAULT_QUANT) ?? variants.find(v => v.recommended && v.fits) ?? variants.find(v => v.fits)
      ?? [...variants].sort((a,b)=>a.sizeMb-b.sizeMb)[0])
  const context = contextMode === 'manual' && preferences.ctxSize
    ? preferences.ctxSize : automaticContext(variant)
  const contextLimit = variant?.selectableMaxCtx ?? variant?.maxCtx ?? 0
  return { variant, quant: variant?.quant ?? preferences.lastQuant ?? '', context, modelMode, contextMode,
    // Prediction for labels/recommendations, never a launch permission check.
    canLaunch: Boolean(variant && context >= 4096 && context <= (variant.diskContext ?? (variant.fits ? variant.maxCtx : 0))),
    canAttemptLaunch: Boolean(variant && context >= 4096 && context <= contextLimit) }
}

/** Recommendation happens in the selector. Once accepted/downloaded, keep that
 * quant through Start even if free memory changes during setup. */
export function resolveModelLaunchSelection(variants:ModelVariantInfo[],preferences:ModelSelectionPreferences){
  // Never substitute a different download after the user has accepted a model.
  const accepted = variants.filter(v=>v.quant===preferences.lastQuant)
  return resolveModelSelection(accepted,{...preferences,modelSelectionMode:'manual'})
}

/** An old preference is not a launch requirement on a different backend. */
export function effectiveVramSaving(variant: ModelVariantInfo | undefined, requested: boolean): boolean {
  if (variant?.family !== 'qwen4-35b-a3b') return requested
  return requested && !variant.compactCuda && variant.pagingStatus === 'ready'
}
