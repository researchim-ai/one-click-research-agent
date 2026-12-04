import { execSync } from 'child_process'
import os from 'os'
import fs from 'fs'
import path from 'path'
import type { GpuInfo, SystemResources, ServerLaunchArgs, BinarySelection, ModelVariant, ModelVariantInfo, ModelFamily, GpuMode } from './types'
import { readGGUFMetadata, deriveArchInfo, defaultArchInfo, type ModelArchInfo } from './gguf'
import { readQwen4MemoryProfile, type ModelMemoryProfile } from './model-memory'

export function detectGpus(): GpuInfo[] {
  try {
    const out = execSync(
      'nvidia-smi --query-gpu=index,name,memory.total,memory.free --format=csv,noheader,nounits',
      { timeout: 10000, encoding: 'utf-8' },
    )
    return out
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [idx, name, total, free] = line.split(',').map((s) => s.trim())
        return {
          index: parseInt(idx),
          name,
          vramTotalMb: parseInt(total),
          vramFreeMb: parseInt(free),
        }
      })
  } catch {
    return []
  }
}

function detectCudaVersion(): string | null {
  try {
    const out = execSync('nvidia-smi', { timeout: 10000, encoding: 'utf-8' })
    const match = out.match(/CUDA Version:\s*(\d+\.\d+)/)
    return match ? match[1] : null
  } catch {
    return null
  }
}

function detectAmdGpu(): boolean {
  const plat = process.platform
  try {
    if (plat === 'linux') {
      const out = execSync('lspci 2>/dev/null | grep -iE "VGA|3D|Display"', {
        timeout: 5000, encoding: 'utf-8',
      })
      return /amd|radeon|advanced micro/i.test(out)
    }
    if (plat === 'win32') {
      const out = execSync('wmic path win32_videocontroller get name', {
        timeout: 5000, encoding: 'utf-8',
      })
      return /amd|radeon/i.test(out)
    }
  } catch {}
  return false
}

export function detect(): SystemResources {
  const gpus = detectGpus()
  const cpus = os.cpus()
  const totalRam = os.totalmem()
  let freeRam = os.freemem()
  if (process.platform === 'linux') {
    try {
      const available = fs.readFileSync('/proc/meminfo', 'utf-8').match(/^MemAvailable:\s+(\d+) kB/m)
      if (available) freeRam = Number(available[1]) * 1024
    } catch {}
  }

  return {
    gpus,
    cpuModel: cpus[0]?.model ?? 'Unknown',
    cpuCores: new Set(cpus.map((_, i) => Math.floor(i / 2))).size || cpus.length,
    cpuThreads: cpus.length,
    ramTotalMb: Math.round(totalRam / (1024 * 1024)),
    ramAvailableMb: Math.round(freeRam / (1024 * 1024)),
    cudaAvailable: gpus.length > 0,
    cudaVersion: detectCudaVersion(),
    hasAmdGpu: detectAmdGpu(),
    totalVramMb: gpus.reduce((s, g) => s + g.vramTotalMb, 0),
    platform: process.platform,
    arch: process.arch,
  }
}

export function applyGpuPreferences(
  res: SystemResources,
  gpuMode: GpuMode = 'single',
  gpuIndex: number | null = 0,
): SystemResources {
  if (gpuMode !== 'single' || res.gpus.length === 0) return res

  const selected = res.gpus.find((gpu) => gpu.index === gpuIndex) ?? res.gpus[0]
  const gpus = selected ? [selected] : []

  return {
    ...res,
    gpus,
    cudaAvailable: gpus.length > 0,
    totalVramMb: gpus.reduce((sum, gpu) => sum + gpu.vramTotalMb, 0),
  }
}

export function pickBinaryVariant(res: SystemResources): BinarySelection {
  const { platform, arch, cudaVersion, hasAmdGpu, gpus } = res
  const hasNvidia = gpus.length > 0

  if (platform === 'darwin') {
    const variant = arch === 'arm64' ? 'macos-arm64' : 'macos-x64'
    return { primary: variant, fallbacks: [], needsCudart: false }
  }

  if (platform === 'win32') {
    if (hasNvidia) {
      // An NVIDIA GPU was detected via `nvidia-smi --query-gpu`. Do NOT require a parsed
      // "CUDA Version:" here — on some laptop/driver combos the plain `nvidia-smi` header parse
      // fails and cudaVersion comes back null, which previously dropped the whole selection to the
      // CPU build (win-cpu-x64) with no fallback, silently running on CPU. Instead always pick a
      // CUDA build (default to the broadly-compatible major 12 when the version is unknown) and
      // only fall back to the other CUDA major → Vulkan → CPU as a last resort.
      //
      // The tokens carry the CUDA *major* only (e.g. "win-cuda-12-x64"); the installer resolves
      // the actual minor build from the release assets (e.g. "win-cuda-12.4-x64",
      // "win-cuda-13.3-x64"). Hardcoding a minor is brittle — llama.cpp bumps it every few releases
      // (13.1 → 13.3 → …), and a stale minor would silently miss the CUDA build.
      const major = cudaVersion ? parseFloat(cudaVersion) : 0
      const primary = major >= 13 ? 'win-cuda-13-x64' : 'win-cuda-12-x64'
      const cudaFallback = major >= 13 ? 'win-cuda-12-x64' : 'win-cuda-13-x64'
      return {
        primary,
        fallbacks: [cudaFallback, 'win-vulkan-x64', 'win-cpu-x64'],
        needsCudart: true,
      }
    }
    if (hasAmdGpu) {
      return { primary: 'win-vulkan-x64', fallbacks: ['win-cpu-x64'], needsCudart: false }
    }
    const cpuVariant = arch === 'arm64' ? 'win-cpu-arm64' : 'win-cpu-x64'
    return { primary: cpuVariant, fallbacks: [], needsCudart: false }
  }

  // Prefer CUDA on NVIDIA; keep Vulkan and CPU as portable fallbacks.
  if (hasNvidia && arch === 'x64') {
    const major = cudaVersion && parseFloat(cudaVersion) >= 13 ? 13 : 12
    return { primary: `ubuntu-cuda-${major}-x64`, fallbacks: [`ubuntu-cuda-${major === 13 ? 12 : 13}-x64`, 'ubuntu-vulkan-x64', 'ubuntu-x64'], needsCudart: true }
  }
  if (hasNvidia || hasAmdGpu) {
    return { primary: 'ubuntu-vulkan-x64', fallbacks: ['ubuntu-x64'], needsCudart: false }
  }

  return { primary: 'ubuntu-x64', fallbacks: [], needsCudart: false }
}

// ---------------------------------------------------------------------------
// Model architecture — read dynamically from GGUF file, with fallback to
// family-specific defaults when no file is available.
// ---------------------------------------------------------------------------

let cachedArch: ModelArchInfo | null = null
let cachedFamily: string | null = null
let cachedMemory: { quant: string; profile: ModelMemoryProfile } | null = null

export function loadModelArch(modelPath: string): ModelArchInfo {
  cachedMemory = null
  try {
    const meta = readGGUFMetadata(modelPath)
    cachedArch = deriveArchInfo(meta)
    cachedFamily = MODEL_FAMILIES.find((f) => `${meta['general.name'] ?? ''} ${path.basename(modelPath)}`.toLowerCase().includes(f.filenameTag))?.id ?? null
    if (cachedFamily === FAMILY_QWEN4_35B) {
      const basename = path.basename(modelPath).replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, '').toLowerCase()
      const variant = MODEL_VARIANTS.find(v => v.family === cachedFamily && basename.endsWith(`-${v.quant.slice(2)}.gguf`.toLowerCase()))
      if (variant) {
        try { cachedMemory = { quant: variant.quant, profile: readQwen4MemoryProfile(modelPath, cachedArch.blockCount) } }
        catch (error) { console.warn('[resources] Qwen4 tensor sizing unavailable; using conservative fallback:', error) }
      }
    }
    return cachedArch
  } catch {
    cachedArch = null
    cachedFamily = null
    return getArch()
  }
}

export function getArch(family?: string): ModelArchInfo {
  if (cachedArch && (!family || family === cachedFamily)) return cachedArch
  return defaultArchInfo(family)
}

// ---------------------------------------------------------------------------
// Model variant catalog
// ---------------------------------------------------------------------------

const REPO_9B   = 'unsloth/Qwen3.5-9B-GGUF'
const REPO_27B  = 'unsloth/Qwen3.8-27B-GGUF'
const REPO_4_35B = 'unsloth/Qwen4-35B-A3B-GGUF'

export const FAMILY_QWEN35_9B  = 'qwen3.5-9b'
export const FAMILY_QWEN38_27B = 'qwen3.8-27b'
export const FAMILY_QWEN4_35B = 'qwen4-35b-a3b'

export const MODEL_FAMILIES: ModelFamily[] = [
  {
    id: FAMILY_QWEN35_9B,
    label: 'Qwen3.5-9B',
    description: 'Dense 9B — быстрый, помещается в 16 GB VRAM',
    repoId: REPO_9B,
    defaultQuant: '9B-UD-Q3_K_XL',
    filenameTag: '9b',
  },
  {
    id: FAMILY_QWEN4_35B,
    label: 'Qwen4-35B-A3B',
    description: 'MoE 35B (A3B) + n-gram-веса; нужен llama.cpp с qwen4exp. Размер включает все части.',
    repoId: REPO_4_35B,
    defaultQuant: '4-UD-Q3_K_XL',
    filenameTag: 'qwen4-35b-a3b',
  },
  // Keep the measured dense-27B profile as the default. Adding Qwen4 must not
  // silently change the user's model before its inference quality is measured.
  {
    id: FAMILY_QWEN38_27B,
    label: 'Qwen3.8-27B',
    description: 'Dense 27B — рекомендуется по умолчанию для нормальных систем',
    repoId: REPO_27B,
    defaultQuant: '27-UD-Q4_K_XL',
    filenameTag: '3.8-27b',
    recommended: true,
  },
]

export function getModelFamily(id: string): ModelFamily | null {
  return MODEL_FAMILIES.find((f) => f.id === id) ?? null
}

export function getModelFamilyForVariant(variant: ModelVariant): ModelFamily | null {
  return getModelFamily(variant.family)
}

export const MODEL_VARIANTS: ModelVariant[] = [
  // --- Qwen3.5-9B (dense, fast, fits on 16 GB) ---
  { family: FAMILY_QWEN35_9B, quant: '9B-UD-IQ2_XXS',  bits: 2, label: '9B  IQ2_XXS — минимальный', sizeMb: 3266,  quality: 1,  repoId: REPO_9B },
  { family: FAMILY_QWEN35_9B, quant: '9B-UD-IQ2_M',    bits: 2, label: '9B  IQ2_M',                 sizeMb: 3738,  quality: 2,  repoId: REPO_9B },
  { family: FAMILY_QWEN35_9B, quant: '9B-UD-IQ3_XXS',  bits: 3, label: '9B  IQ3_XXS',              sizeMb: 4116,  quality: 3,  repoId: REPO_9B },
  { family: FAMILY_QWEN35_9B, quant: '9B-UD-Q2_K_XL',  bits: 2, label: '9B  Q2_K_XL',              sizeMb: 4219,  quality: 3,  repoId: REPO_9B },
  { family: FAMILY_QWEN35_9B, quant: '9B-UD-Q3_K_XL',  bits: 3, label: '9B  Q3_K_XL — рекоменд.',  sizeMb: 5171,  quality: 5,  repoId: REPO_9B },
  { family: FAMILY_QWEN35_9B, quant: '9B-UD-Q4_K_XL',  bits: 4, label: '9B  Q4_K_XL',              sizeMb: 6113,  quality: 7,  repoId: REPO_9B },
  { family: FAMILY_QWEN35_9B, quant: '9B-UD-Q5_K_XL',  bits: 5, label: '9B  Q5_K_XL',              sizeMb: 6902,  quality: 8,  repoId: REPO_9B },
  { family: FAMILY_QWEN35_9B, quant: '9B-UD-Q6_K_XL',  bits: 6, label: '9B  Q6_K_XL — высокое',    sizeMb: 8971,  quality: 9,  repoId: REPO_9B },
  { family: FAMILY_QWEN35_9B, quant: '9B-UD-Q8_K_XL',  bits: 8, label: '9B  Q8_K_XL — максимум',   sizeMb: 11500, quality: 10, repoId: REPO_9B },

  // Qwen4: exact aggregate shard sizes, HF revision 85a51187d937d87d799be9a10fa30732ee31432c.
  { family: FAMILY_QWEN4_35B, quant: '4-Q8_0', bits: 8, label: '35B A3B Q8_0', sizeMb: 57215, quality: 18, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ1_M', bits: 1, label: '35B A3B IQ1_M', sizeMb: 21311, quality: 11, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ1_S', bits: 1, label: '35B A3B IQ1_S', sizeMb: 20287, quality: 11, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ2_M', bits: 2, label: '35B A3B IQ2_M', sizeMb: 25381, quality: 12, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ2_S', bits: 2, label: '35B A3B IQ2_S', sizeMb: 24358, quality: 12, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ2_XS', bits: 2, label: '35B A3B IQ2_XS', sizeMb: 23341, quality: 12, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ2_XXS', bits: 2, label: '35B A3B IQ2_XXS', sizeMb: 22313, quality: 12, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ3_S', bits: 3, label: '35B A3B IQ3_S', sizeMb: 28429, quality: 13, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ3_XXS', bits: 3, label: '35B A3B IQ3_XXS', sizeMb: 27405, quality: 13, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ4_NL', bits: 4, label: '35B A3B IQ4_NL', sizeMb: 31569, quality: 14, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-IQ4_XS', bits: 4, label: '35B A3B IQ4_XS', sizeMb: 30553, quality: 14, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q2_K_XL', bits: 2, label: '35B A3B Q2_K_XL', sizeMb: 26400, quality: 12, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q3_K_XL', bits: 3, label: '35B A3B Q3_K_XL — базовый', sizeMb: 29451, quality: 13, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q4_K_M', bits: 4, label: '35B A3B Q4_K_M', sizeMb: 33555, quality: 14, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q4_K_S', bits: 4, label: '35B A3B Q4_K_S', sizeMb: 32593, quality: 14, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q4_K_XL', bits: 4, label: '35B A3B Q4_K_XL', sizeMb: 34561, quality: 14, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q5_K_M', bits: 5, label: '35B A3B Q5_K_M', sizeMb: 40415, quality: 15, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q5_K_S', bits: 5, label: '35B A3B Q5_K_S', sizeMb: 39348, quality: 15, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q5_K_XL', bits: 5, label: '35B A3B Q5_K_XL', sizeMb: 41198, quality: 15, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q6_K', bits: 6, label: '35B A3B Q6_K', sizeMb: 48588, quality: 16, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q6_K_XL', bits: 6, label: '35B A3B Q6_K_XL', sizeMb: 49793, quality: 16, repoId: REPO_4_35B },
  { family: FAMILY_QWEN4_35B, quant: '4-UD-Q8_K_XL', bits: 8, label: '35B A3B Q8_K_XL', sizeMb: 59406, quality: 18, repoId: REPO_4_35B },

  // --- Qwen3.8-27B (dense, рекомендуемая по умолчанию для нормальных систем) ---
  // Highest quality tier so the auto-selector defaults capable systems to this family.
  { family: FAMILY_QWEN38_27B, quant: '27-UD-IQ2_XXS',  bits: 2, label: '27B IQ2_XXS — минимальный',    sizeMb: 7444,  quality: 22, repoId: REPO_27B },
  { family: FAMILY_QWEN38_27B, quant: '27-UD-IQ2_S',    bits: 2, label: '27B IQ2_S',                    sizeMb: 8570,  quality: 23, repoId: REPO_27B },
  { family: FAMILY_QWEN38_27B, quant: '27-UD-Q2_K_XL',  bits: 2, label: '27B Q2_K_XL',                  sizeMb: 10182, quality: 24, repoId: REPO_27B },
  { family: FAMILY_QWEN38_27B, quant: '27-UD-IQ3_XXS',  bits: 3, label: '27B IQ3_XXS',                  sizeMb: 11362, quality: 25, repoId: REPO_27B },
  { family: FAMILY_QWEN38_27B, quant: '27-UD-Q3_K_XL',  bits: 3, label: '27B Q3_K_XL',                  sizeMb: 12818, quality: 26, repoId: REPO_27B },
  { family: FAMILY_QWEN38_27B, quant: '27-UD-Q4_K_XL',  bits: 4, label: '27B Q4_K_XL — рекоменд.',      sizeMb: 17093, quality: 27, repoId: REPO_27B },
  { family: FAMILY_QWEN38_27B, quant: '27-UD-Q5_K_XL',  bits: 5, label: '27B Q5_K_XL — высокое',        sizeMb: 19282, quality: 28, repoId: REPO_27B },
  { family: FAMILY_QWEN38_27B, quant: '27-UD-Q6_K_XL',  bits: 6, label: '27B Q6_K_XL',                  sizeMb: 24723, quality: 29, repoId: REPO_27B },
  { family: FAMILY_QWEN38_27B, quant: '27-UD-Q8_K_XL',  bits: 8, label: '27B Q8_K_XL — максимум',       sizeMb: 30001, quality: 30, repoId: REPO_27B },
]

// Approximate weight memory before allocator measurements are available.
function modelMemoryMb(variant: ModelVariant): number {
  return cachedMemory?.quant === variant.quant ? cachedMemory.profile.totalMb : Math.round(variant.sizeMb * 1.03)
}

function gpuMemoryMb(variant: ModelVariant): number {
  return cachedMemory?.quant === variant.quant ? cachedMemory.profile.gpuMb : modelMemoryMb(variant)
}

function layerVramMb(variant: ModelVariant): number {
  if (cachedMemory?.quant === variant.quant) return cachedMemory.profile.perLayerMb
  // Approximation until per-tensor allocation is read from the GGUF: keep 10%
  // for non-block weights rather than assuming a stale 48-layer 27B layout.
  return Math.ceil(modelMemoryMb(variant) * 0.9 / getArch(variant.family).blockCount)
}

export function evaluateVariants(res: SystemResources): ModelVariantInfo[] {
  const freeVram = Math.max(0, res.gpus.reduce((s, g) => s + g.vramFreeMb, 0) - Math.max(0, res.gpus.length - 1) * 2000)
  const isLaptop = res.gpus.some((g) => /laptop|mobile/i.test(g.name))
  const totalMem = Math.min(res.ramAvailableMb, res.ramTotalMb) + freeVram
  const kvType = { cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' }

  let bestFittingIdx = -1

  const results = MODEL_VARIANTS.map((v) => {
    const arch = getArch(v.family)
    const memMb = modelMemoryMb(v)
    const gpuMb = gpuMemoryMb(v)
    const layerMb = layerVramMb(v)

    // Budget all weights for sustained serving, rather than assuming a fixed
    // fraction can be evicted without affecting speed. Lazy PLE can use less.
    const minRequired = memMb + RAM_OVERHEAD_MB
    const fits = totalMem >= minRequired

    let mode: 'cpu' | 'hybrid' | 'full_gpu' = 'cpu'
    let maxCtx = 4096
    let selectableMaxCtx = 4096
    let fullGpuMaxCtx = 0

    if (fits) {
      fullGpuMaxCtx = selectFullGpuPreset(freeVram, gpuMb, arch, kvType, SAFE_CALC_OPTIONS)?.ctxSize ?? 0
      const preset = selectPresetForSize(Math.min(res.ramAvailableMb, res.ramTotalMb), freeVram, isLaptop, memMb, gpuMb, layerMb, SAFE_CALC_OPTIONS, arch)
      const selectablePreset = selectPresetForTargetCtx(
        Math.min(res.ramAvailableMb, res.ramTotalMb),
        freeVram,
        isLaptop,
        memMb,
        gpuMb,
        layerMb,
        arch.contextLength,
        SELECTABLE_CALC_OPTIONS,
        arch,
      )
      maxCtx = preset.ctxSize
      selectableMaxCtx = Math.max(maxCtx, selectablePreset.ctxSize)
      if (fullGpuMaxCtx > 0 && maxCtx <= fullGpuMaxCtx) mode = 'full_gpu'
      else if (freeVram >= 500) mode = 'hybrid'
    }

    return { ...v, fits, maxCtx, selectableMaxCtx, fullGpuMaxCtx, mode, recommended: false }
  })

  // On small systems (RAM ≤ 16 GB and VRAM < 16 GB), prefer 9B-UD-Q3_K_XL
  const smallSystem = res.ramTotalMb <= 17408 && freeVram < 16384
  if (smallSystem) {
    const idx9b = results.findIndex((r) => r.quant === '9B-UD-Q3_K_XL' && r.fits)
    if (idx9b >= 0) { bestFittingIdx = idx9b }
  }

  // Capable ("normal") systems default to Qwen3.8-27B — the recommended model.
  // Prefer a 4+ bit 27B that remains fully on GPU with at least 32K context.
  if (bestFittingIdx === -1) {
    for (let i = results.length - 1; i >= 0; i--) {
      if (results[i].family === FAMILY_QWEN38_27B && results[i].bits >= 4 && results[i].mode === 'full_gpu' && results[i].maxCtx >= 32768) {
        bestFittingIdx = i
        break
      }
    }
  }

  // Otherwise pick the highest quality that gives >= 16K context
  if (bestFittingIdx === -1) {
    for (let i = results.length - 1; i >= 0; i--) {
      if (results[i].fits && results[i].maxCtx >= 16384) {
        bestFittingIdx = i
        break
      }
    }
  }
  // Fallback: any fitting variant
  if (bestFittingIdx === -1) {
    for (let i = results.length - 1; i >= 0; i--) {
      if (results[i].fits) { bestFittingIdx = i; break }
    }
  }
  if (bestFittingIdx >= 0) results[bestFittingIdx].recommended = true

  return results
}

// ---------------------------------------------------------------------------
// Preset calculation — parameterized by model size and architecture info
// (read from GGUF or fallback defaults)
// ---------------------------------------------------------------------------

const RAM_OVERHEAD_MB = 3000
const KV_SAFETY_FACTOR = 0.80

interface CalcOptions {
  gpuReserveMb: number
  kvSafetyFactor: number
}

const SAFE_CALC_OPTIONS: CalcOptions = {
  gpuReserveMb: 2000,
  kvSafetyFactor: 0.80,
}

const SELECTABLE_CALC_OPTIONS: CalcOptions = {
  gpuReserveMb: 768,
  kvSafetyFactor: 0.92,
}

const CTX_SNAP_TARGETS = [1048576, 524288, 262144, 131072, 65536, 32768, 24576, 16384, 12288, 8192, 6144, 4096]

function kvLayersSplit(gpuLayersCapped: number, arch: ModelArchInfo): { kvOnGpu: number; kvOnCpu: number } {
  const kvOnGpu = Math.ceil(arch.kvLayers * Math.min(gpuLayersCapped, arch.blockCount) / arch.blockCount)
  return { kvOnGpu, kvOnCpu: arch.kvLayers - kvOnGpu }
}

function calcContextFromMemory(
  vramForKvMb: number,
  kvOnGpu: number,
  ramForKvMb: number,
  kvOnCpu: number,
  kvQuantized: boolean,
  arch: ModelArchInfo,
  kvSafetyFactor: number,
): number {
  const bytesPerLayer = kvQuantized
    ? arch.kvBytesPerLayerQ8 + arch.indexerKvBytesPerLayerQ8
    : arch.kvBytesPerLayerF16 + arch.indexerKvBytesPerLayerF16
  let maxTokens = Infinity

  if (kvOnGpu > 0) {
    if (vramForKvMb <= 0) return 4096
    const vramBytes = vramForKvMb * 1024 * 1024 * kvSafetyFactor
    maxTokens = Math.min(maxTokens, Math.floor(vramBytes / (kvOnGpu * bytesPerLayer)))
  }

  if (kvOnCpu > 0) {
    if (ramForKvMb <= 0) return 4096
    const ramBytes = ramForKvMb * 1024 * 1024 * kvSafetyFactor
    maxTokens = Math.min(maxTokens, Math.floor(ramBytes / (kvOnCpu * bytesPerLayer)))
  }

  maxTokens = Math.min(maxTokens, arch.contextLength)

  for (const s of CTX_SNAP_TARGETS) {
    if (maxTokens >= s) return s
  }
  return 4096
}

interface Preset {
  nGpuLayers: number
  ctxSize: number
  flashAttn: boolean
  cacheTypeK: string
  cacheTypeV: string
}

function selectFullGpuPreset(
  freeVramMb: number,
  modelVramMb: number,
  arch: ModelArchInfo,
  kvType: { cacheTypeK: string; cacheTypeV: string },
  options: CalcOptions = SAFE_CALC_OPTIONS,
): Preset | null {
  const fullGpuThreshold = modelVramMb + options.gpuReserveMb
  if (freeVramMb < fullGpuThreshold) return null

  const vramForKv = freeVramMb - modelVramMb - options.gpuReserveMb
  const ctx = calcContextFromMemory(vramForKv, arch.kvLayers, 0, 0, true, arch, options.kvSafetyFactor)
  return { nGpuLayers: 999, ctxSize: ctx, flashAttn: true, ...kvType }
}

function selectPresetForSize(
  ramTotalMb: number,
  freeVramMb: number,
  isLaptop: boolean,
  modelRamMb: number,
  modelVramMb: number,
  perLayerVramMb: number,
  options: CalcOptions = SAFE_CALC_OPTIONS,
  arch: ModelArchInfo = getArch(),
): Preset {
  // q8_0 KV cache: good balance of memory vs speed; recommended for long context (less VRAM/RAM for cache, still accurate)
  const kvType = { cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' }
  // mmap avoids eager copies; it does not make hot CPU weights smaller. Reserve
  // their full storage so sustained serving does not depend on paging experts.
  const perLayerCpuMb = perLayerVramMb
  // Per-layer estimates intentionally exclude non-block tensors (embeddings,
  // output head, backend buffers). Hybrid planning must reserve that static
  // GPU overhead whenever any layers are offloaded; otherwise "all layers on
  // GPU + huge KV" is overestimated and llama-server can run out of VRAM.
  const staticGpuOverheadMb = Math.max(0, modelVramMb - perLayerVramMb * arch.blockCount)

  // CPU-only (model loaded via mmap)
  if (freeVramMb < 500) {
    const mmapModelMb = modelRamMb
    const ramForModel = ramTotalMb - RAM_OVERHEAD_MB
    if (ramForModel < mmapModelMb) {
      return { nGpuLayers: 0, ctxSize: 4096, flashAttn: false, ...kvType }
    }
    const ramForKv = ramForModel - mmapModelMb
    const ctx = calcContextFromMemory(0, 0, ramForKv, arch.kvLayers, true, arch, options.kvSafetyFactor)
    return { nGpuLayers: 0, ctxSize: ctx, flashAttn: false, ...kvType }
  }

  const fullGpuPreset = selectFullGpuPreset(freeVramMb, modelVramMb, arch, kvType, options)
  if (fullGpuPreset) return fullGpuPreset

  // Hybrid: search for optimal GPU layer count that maximizes context.
  let maxLayersOnGpu = Math.min(arch.blockCount, Math.max(0, Math.floor((freeVramMb - options.gpuReserveMb) / perLayerVramMb)))

  if (isLaptop) {
    maxLayersOnGpu = Math.min(maxLayersOnGpu, Math.max(0, Math.floor((freeVramMb - (options.gpuReserveMb + 1500)) / (perLayerVramMb * 1.2))))
  }

  const layerStep = Math.max(1, Math.floor(arch.blockCount / arch.kvLayers))
  let bestCtx = 0
  let bestNGpu = 0

  for (let nGpu = maxLayersOnGpu; nGpu >= 0; nGpu -= layerStep) {
    const gpuCapped = Math.min(nGpu, arch.blockCount)
    const cpuL = arch.blockCount - gpuCapped
    const { kvOnGpu, kvOnCpu } = kvLayersSplit(gpuCapped, arch)

    const cpuModelRam = Math.max(0, modelRamMb - modelVramMb) + cpuL * perLayerCpuMb
    const ramKv = ramTotalMb - RAM_OVERHEAD_MB - cpuModelRam
    const gpuModelMb = gpuCapped * perLayerVramMb + (gpuCapped > 0 ? staticGpuOverheadMb : 0)
    const vramKv = freeVramMb - gpuModelMb - options.gpuReserveMb

    const ctx = calcContextFromMemory(
      Math.max(0, vramKv), kvOnGpu,
      Math.max(0, ramKv), kvOnCpu,
      true, arch, options.kvSafetyFactor,
    )

    // Keep decode on as many GPU layers as possible once a useful context fits.
    // Explicit larger-context requests use selectPresetForTargetCtx instead.
    const useful = ctx >= 32768
    const bestUseful = bestCtx >= 32768
    if ((useful && !bestUseful)
      || (useful === bestUseful && (useful
        ? nGpu > bestNGpu || (nGpu === bestNGpu && ctx > bestCtx)
        : ctx > bestCtx || (ctx === bestCtx && nGpu > bestNGpu)))) {
      bestCtx = ctx
      bestNGpu = nGpu
    }
  }

  return {
    nGpuLayers: bestNGpu,
    ctxSize: bestCtx,
    flashAttn: bestNGpu > 0,
    ...kvType,
  }
}

function selectPresetForTargetCtx(
  ramTotalMb: number,
  freeVramMb: number,
  isLaptop: boolean,
  modelRamMb: number,
  modelVramMb: number,
  perLayerVramMb: number,
  targetCtx: number,
  options: CalcOptions = SELECTABLE_CALC_OPTIONS,
  arch: ModelArchInfo = getArch(),
): Preset {
  const kvType = { cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' }
  const clampedTarget = Math.min(targetCtx, arch.contextLength)
  const fallback = selectPresetForSize(ramTotalMb, freeVramMb, isLaptop, modelRamMb, modelVramMb, perLayerVramMb, options, arch)

  const fullGpuPreset = selectFullGpuPreset(freeVramMb, modelVramMb, arch, kvType, options)
  if (fullGpuPreset && fullGpuPreset.ctxSize >= clampedTarget) return fullGpuPreset

  const perLayerCpuMb = perLayerVramMb
  const staticGpuOverheadMb = Math.max(0, modelVramMb - perLayerVramMb * arch.blockCount)
  let maxLayersOnGpu = Math.min(arch.blockCount, Math.max(0, Math.floor((freeVramMb - options.gpuReserveMb) / perLayerVramMb)))
  if (isLaptop) {
    maxLayersOnGpu = Math.min(maxLayersOnGpu, Math.max(0, Math.floor((freeVramMb - (options.gpuReserveMb + 1500)) / (perLayerVramMb * 1.2))))
  }

  const layerStep = Math.max(1, Math.floor(arch.blockCount / arch.kvLayers))
  for (let nGpu = maxLayersOnGpu; nGpu >= 0; nGpu -= layerStep) {
    const gpuCapped = Math.min(nGpu, arch.blockCount)
    const cpuL = arch.blockCount - gpuCapped
    const { kvOnGpu, kvOnCpu } = kvLayersSplit(gpuCapped, arch)

    const cpuModelRam = Math.max(0, modelRamMb - modelVramMb) + cpuL * perLayerCpuMb
    const ramKv = ramTotalMb - RAM_OVERHEAD_MB - cpuModelRam
    const gpuModelMb = gpuCapped * perLayerVramMb + (gpuCapped > 0 ? staticGpuOverheadMb : 0)
    const vramKv = freeVramMb - gpuModelMb - options.gpuReserveMb

    const ctx = calcContextFromMemory(
      Math.max(0, vramKv), kvOnGpu,
      Math.max(0, ramKv), kvOnCpu,
      true, arch, options.kvSafetyFactor,
    )

    if (ctx >= clampedTarget) {
      return {
        nGpuLayers: gpuCapped,
        ctxSize: clampedTarget,
        flashAttn: gpuCapped > 0,
        ...kvType,
      }
    }
  }

  return fallback
}

function selectPreset(ramTotalMb: number, freeVramMb: number, isLaptop: boolean): Preset {
  const defaultVariant =
    MODEL_VARIANTS.find((v) => v.family === FAMILY_QWEN38_27B && v.quant === '27-UD-Q4_K_XL')
    ?? MODEL_VARIANTS.find((v) => v.family === FAMILY_QWEN4_35B && v.quant === '4-UD-Q3_K_XL')
    ?? MODEL_VARIANTS[0]
  const memMb = modelMemoryMb(defaultVariant)
  const layMb = layerVramMb(defaultVariant)
  return selectPresetForSize(ramTotalMb, freeVramMb, isLaptop, memMb, gpuMemoryMb(defaultVariant), layMb, SAFE_CALC_OPTIONS, getArch(defaultVariant.family))
}

export function computeOptimalArgs(
  res: SystemResources,
  quant?: string,
  userCtxSize?: number | null,
): ServerLaunchArgs {
  const threads = Math.max(1, Math.floor(res.cpuThreads / 2))
  const freeVram = Math.max(0, res.gpus.reduce((s, g) => s + g.vramFreeMb, 0) - Math.max(0, res.gpus.length - 1) * 2000)
  const isLaptop = res.gpus.some((g) => /laptop|mobile/i.test(g.name))

  let tensorSplit: string | null = null
  if (res.gpus.length > 1) {
    const total = res.gpus.reduce((s, g) => s + g.vramFreeMb, 0)
    if (total > 0) {
      tensorSplit = res.gpus.map((g) => (g.vramFreeMb / total).toFixed(2)).join(',')
    }
  }

  let preset: Preset
  if (quant) {
    const variant = MODEL_VARIANTS.find((v) => v.quant === quant)
    if (variant) {
      const memMb = modelMemoryMb(variant)
      const layMb = layerVramMb(variant)
      preset = (userCtxSize && userCtxSize > 0)
        ? selectPresetForTargetCtx(Math.min(res.ramAvailableMb, res.ramTotalMb), freeVram, isLaptop, memMb, gpuMemoryMb(variant), layMb, userCtxSize, SELECTABLE_CALC_OPTIONS, getArch(variant.family))
        : selectPresetForSize(Math.min(res.ramAvailableMb, res.ramTotalMb), freeVram, isLaptop, memMb, gpuMemoryMb(variant), layMb, SAFE_CALC_OPTIONS, getArch(variant.family))
    } else {
      preset = selectPreset(Math.min(res.ramAvailableMb, res.ramTotalMb), freeVram, isLaptop)
    }
  } else {
    preset = selectPreset(Math.min(res.ramAvailableMb, res.ramTotalMb), freeVram, isLaptop)
  }

  // Respect user's explicit choice when we can fit it by offloading more to CPU/RAM.
  // If the server still can't handle it, queryActualCtxSize() will detect the real n_ctx.
  const ctxSize = (userCtxSize && userCtxSize > 0)
    ? Math.min(userCtxSize, preset.ctxSize)
    : preset.ctxSize

  return {
    nGpuLayers: preset.nGpuLayers,
    ctxSize,
    threads,
    tensorSplit,
    flashAttn: preset.flashAttn,
    cacheTypeK: preset.cacheTypeK,
    cacheTypeV: preset.cacheTypeV,
  }
}
