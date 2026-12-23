import { DEFAULT_QUANT, AUTOMATIC_CONTEXT_TARGET, initialGpuIndex, usesCompactCudaProfile } from '../model-selection'
import { execFile, execFileSync } from 'child_process'
import os from 'os'
import fs from 'fs'
import path from 'path'
import type { GpuInfo, SystemResources, ServerLaunchArgs, BinarySelection, ModelVariant, ModelVariantInfo, ModelFamily, GpuMode } from './types'
import { readGGUFMetadata, deriveArchInfo, defaultArchInfo, type ModelArchInfo } from './gguf'
import { readQwen4MemoryProfile, type ModelMemoryProfile } from './model-memory'

type Probe = [file: string, args: string[], timeout: number]
const gpuProbe: Probe = ['nvidia-smi', ['--query-gpu=index,name,memory.total,memory.free', '--format=csv,noheader,nounits'], 10000]
const cudaProbe: Probe = ['nvidia-smi', [], 10000]
const macMemoryProbe: Probe = ['vm_stat', [], 5000]
const graphicsProbe: Probe | null = process.platform === 'win32'
  ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_VideoController -ErrorAction Stop | Select-Object -ExpandProperty Name'], 5000]
  : process.platform === 'linux' ? ['lspci', [], 5000] : null

function probeSync([file, args, timeout]: Probe): string {
  try { return execFileSync(file, args, { timeout, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) }
  catch { return '' }
}
function probeAsync([file, args, timeout]: Probe): Promise<string> {
  return new Promise(resolve => {
    execFile(file, args, { timeout, encoding: 'utf8', windowsHide: true }, (error, output) => resolve(error ? '' : output))
  })
}
function parseNvidiaDevices(output: string): GpuInfo[] {
  return output.trim().split('\n').filter(Boolean).map(line => {
    const [index, name, total, free] = line.split(',').map(part => part.trim())
    return { index: parseInt(index), name, vramTotalMb: parseInt(total), vramFreeMb: parseInt(free) }
  }).filter(gpu => Number.isFinite(gpu.index) && gpu.vramTotalMb > 0 && Number.isFinite(gpu.vramFreeMb) && gpu.vramFreeMb >= 0)
}
export function detectGpus(): GpuInfo[] { return parseNvidiaDevices(probeSync(gpuProbe)) }

/** Device memory reported by the selected llama.cpp backend, not a WMI 32-bit
 * AdapterRAM value or an assumption that shared graphics memory is dedicated. */
export function parseBackendDevices(output: string, sharedMemory?: boolean): GpuInfo[] {
  return output.split('\n').flatMap(line => {
    const m = line.match(/^\s*(CUDA|Vulkan|Metal)(\d*)\s*:\s*(.*?)\s*\((\d+) MiB,\s*(\d+) MiB free\)/i)
    if (!m) return []
    const total = Number(m[4]), free = Math.min(total,Number(m[5]))
    if (total <= 0) return []
    const dedicated=sharedMemory===false || m[1].toLowerCase()==='cuda'
      || /GeForce|Quadro|Tesla|RTX|Radeon\s+(?:RX|PRO\s+(?:W\w*|Vega|\d{4}M))|Arc.*\b[AB]\d{3}/i.test(m[3])
    const unified=sharedMemory===true || /Apple\s+M\d|Adreno|Intel.*(?:UHD|Iris|HD\s+Graphics)|Radeon\s+(?:\d{3}M|\d{4}S|Graphics)\b/i.test(m[3])
    const memoryType=unified?'unified':dedicated?'dedicated':'unknown'
    return [{index:Number(m[2]||0),name:m[3],vramTotalMb:total,vramFreeMb:free,
      backend:m[1].toLowerCase() as 'cuda'|'vulkan'|'metal',
      sharedMemory:memoryType!=='dedicated',memoryType}]
  })
}

/** Credit only memory attributed by NVIDIA to this application's server PID.
 * Other processes' allocations remain unavailable. Unsupported probes add zero. */
export async function reclaimOwnedGpuMemory(res: SystemResources, pid: number | null): Promise<SystemResources> {
  if (!pid || !res.cudaAvailable) return res
  const [devices, processes] = await Promise.all([
    probeAsync(['nvidia-smi', ['--query-gpu=index,uuid', '--format=csv,noheader,nounits'], 5000]),
    probeAsync(['nvidia-smi', ['--query-compute-apps=pid,gpu_uuid,used_gpu_memory', '--format=csv,noheader,nounits'], 5000]),
  ])
  return creditOwnedGpuMemory(res, pid, devices, processes)
}
export function creditOwnedGpuMemory(res:SystemResources,pid:number,devices:string,processes:string):SystemResources {
  const indices=new Map(devices.trim().split('\n').map(l=>{const [i,id]=l.split(',').map(s=>s.trim());return[id,Number(i)]}))
  const owned=new Map<number,number>()
  for(const line of processes.trim().split('\n')){
    const [p,id,m]=line.split(',').map(s=>s.trim()),index=indices.get(id),mb=Number(m)
    if(Number(p)===pid&&index!==undefined&&Number.isFinite(mb)&&mb>0)owned.set(index,Math.max(owned.get(index)??0,mb))
  }
  return {...res,gpus:res.gpus.map(g=>({...g,vramFreeMb:Math.min(g.vramTotalMb,g.vramFreeMb+(owned.get(g.index)??0))}))}
}

const unifiedMemory = process.platform === 'darwin' && process.arch === 'arm64'
const backendDevicesProbe = (binary: string): Probe => [binary, ['--list-devices'], 10000]

export function detect(serverBinary?: string | null): SystemResources {
  let gpus = detectGpus()
  const cuda = gpus.length ? probeSync(cudaProbe) : ''
  const graphics = graphicsProbe ? probeSync(graphicsProbe) : ''
  if (!gpus.length && serverBinary) gpus = parseBackendDevices(probeSync(backendDevicesProbe(serverBinary)), unifiedMemory || undefined)
  return assembleResources(gpus, cuda, graphics, process.platform === 'darwin' ? probeSync(macMemoryProbe) : '')
}

/** Keep OS/driver probes off Electron's main thread. Independent probes run together. */
export async function detectAsync(serverBinary?: string | null): Promise<SystemResources> {
  const gpuInfo = probeAsync(gpuProbe).then(async output => {
    let gpus = parseNvidiaDevices(output)
    const cuda = gpus.length ? await probeAsync(cudaProbe) : ''
    if (!gpus.length && serverBinary) gpus = parseBackendDevices(await probeAsync(backendDevicesProbe(serverBinary)), unifiedMemory || undefined)
    return { gpus, cuda }
  })
  const [{ gpus, cuda }, graphics, memory] = await Promise.all([
    gpuInfo, graphicsProbe ? probeAsync(graphicsProbe) : '', process.platform === 'darwin' ? probeAsync(macMemoryProbe) : '',
  ])
  return assembleResources(gpus, cuda, graphics, memory)
}

function assembleResources(gpus: GpuInfo[], cuda: string, graphics: string, memory: string): SystemResources {
  const cpus = os.cpus()
  const totalRam = os.totalmem()
  let freeRam = os.freemem()
  if (process.platform === 'linux') {
    try {
      const available = fs.readFileSync('/proc/meminfo', 'utf-8').match(/^MemAvailable:\s+(\d+) kB/m)
      if (available) freeRam = Number(available[1]) * 1024
    } catch {}
  }
  if (process.platform === 'darwin') {
    try {
      const stats=memory
      const pageSize=Number(stats.match(/page size of (\d+) bytes/)?.[1])
      const free=Number(stats.match(/Pages free:\s*(\d+)/)?.[1])
      const inactive=Number(stats.match(/Pages inactive:\s*(\d+)/)?.[1])
      if(pageSize>0&&Number.isFinite(free)&&Number.isFinite(inactive))freeRam=Math.min(totalRam,(free+inactive)*pageSize)
    }catch{}
  }
  const unified = unifiedMemory
  const graphicsNames = process.platform === 'linux' ? graphics.split('\n').filter(line => /VGA|3D|Display/i.test(line)).join('\n') : graphics
  if (!gpus.length && unified) {
    // Apple Silicon has one shared pool. The backend will confirm allocations
    // at launch; never add this value to RAM when estimating model capacity.
    gpus = [{index:0,name:cpus[0]?.model ?? 'Apple Silicon',backend:'metal',sharedMemory:true,memoryType:'unified',
      vramTotalMb:Math.floor(totalRam/1048576),vramFreeMb:Math.floor(freeRam/1048576)}]
  }

  return {
    gpus,
    cpuModel: cpus[0]?.model ?? 'Unknown',
    cpuCores: new Set(cpus.map((_, i) => Math.floor(i / 2))).size || cpus.length,
    cpuThreads: cpus.length,
    ramTotalMb: Math.round(totalRam / (1024 * 1024)),
    ramAvailableMb: Math.round(freeRam / (1024 * 1024)),
    cudaAvailable: gpus.some(g => g.backend === 'cuda' || /nvidia|geforce|quadro|tesla|rtx/i.test(g.name)),
    cudaVersion: cuda.match(/CUDA Version:\s*(\d+\.\d+)/)?.[1] ?? null,
    hasAmdGpu: /amd|radeon|advanced micro/i.test(graphicsNames),
    hasNvidiaGpu: /nvidia|geforce|quadro|tesla|\brtx\b/i.test(graphicsNames),
    hasVulkanGpu: /amd|radeon|intel|nvidia|geforce|adreno|qualcomm/i.test(graphicsNames),
    totalVramMb: gpus.reduce((s, g) => s + g.vramTotalMb, 0),
    platform: process.platform,
    arch: process.arch,
  }
}

export function applyGpuPreferences(
  res: SystemResources,
  gpuMode: GpuMode = 'single',
  gpuIndex: number | null = null,
): SystemResources {
  if (gpuMode !== 'single' || res.gpus.length === 0) return res

  const index = initialGpuIndex(res.gpus,gpuIndex)
  const selected = res.gpus.find(gpu => gpu.index === index)
  const gpus = selected ? [selected] : []

  return {
    ...res,
    gpus,
    cudaAvailable: res.cudaAvailable && gpus.some(g=>g.backend==='cuda'||/nvidia|geforce|quadro|tesla|rtx/i.test(g.name)),
    totalVramMb: gpus.reduce((sum, gpu) => sum + gpu.vramTotalMb, 0),
  }
}

export function pickBinaryVariant(res: SystemResources, cudaOnly = false): BinarySelection {
  const { platform, arch, cudaVersion, hasAmdGpu, gpus } = res
  const hasNvidia = cudaOnly || res.hasNvidiaGpu || gpus.some(g => g.backend === 'cuda' || /nvidia|geforce|quadro|tesla|rtx/i.test(g.name))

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
      const primary = major >= 13 ? `win-cuda-13-${arch}` : `win-cuda-12-${arch}`
      const cudaFallback = major >= 13 ? `win-cuda-12-${arch}` : `win-cuda-13-${arch}`
      return {
        primary,
        fallbacks: cudaOnly ? [cudaFallback] : [cudaFallback, `win-vulkan-${arch}`, `win-cpu-${arch}`],
        needsCudart: true,
      }
    }
    if (hasAmdGpu || res.hasVulkanGpu || gpus.some(g => g.backend === 'vulkan')) {
      return { primary: `win-vulkan-${arch}`, fallbacks: [`win-cpu-${arch}`], needsCudart: false }
    }
    const cpuVariant = arch === 'arm64' ? 'win-cpu-arm64' : 'win-cpu-x64'
    return { primary: cpuVariant, fallbacks: [], needsCudart: false }
  }

  // Prefer CUDA on NVIDIA; keep Vulkan and CPU as portable fallbacks.
  if (hasNvidia) {
    const major = cudaVersion && parseFloat(cudaVersion) >= 13 ? 13 : 12
    return { primary: `ubuntu-cuda-${major}-${arch}`, fallbacks: [`ubuntu-cuda-${major === 13 ? 12 : 13}-${arch}`, `ubuntu-vulkan-${arch}`, `ubuntu-${arch}`], needsCudart: true }
  }
  if (hasAmdGpu || res.hasVulkanGpu || gpus.some(g=>g.backend==='vulkan')) {
    return { primary: `ubuntu-vulkan-${arch}`, fallbacks: [`ubuntu-${arch}`], needsCudart: false }
  }

  return { primary: `ubuntu-${arch}`, fallbacks: [], needsCudart: false }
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

const REPO_27B  = 'unsloth/Qwen3.8-27B-GGUF'
const REPO_4_35B = 'unsloth/Qwen4-35B-A3B-GGUF'

export const FAMILY_QWEN38_27B = 'qwen3.8-27b'
export const FAMILY_QWEN4_35B = 'qwen4-35b-a3b'

export const MODEL_FAMILIES: ModelFamily[] = [
  {
    id: FAMILY_QWEN4_35B,
    label: 'Qwen4-35B-A3B',
    description: 'MoE 35B (A3B) + n-gram-веса; нужен llama.cpp с qwen4exp. Размер включает все части.',
    repoId: REPO_4_35B,
    defaultQuant: DEFAULT_QUANT,
    recommended: true,
    filenameTag: 'qwen4-35b-a3b',
  },
  {
    id: FAMILY_QWEN38_27B,
    label: 'Qwen3.8-27B',
    description: 'Dense 27B — больше памяти; выбор зависит от доступной RAM/VRAM',
    repoId: REPO_27B,
    defaultQuant: '27-UD-Q4_K_XL',
    filenameTag: '3.8-27b',
  },
]

export function getModelFamily(id: string): ModelFamily | null {
  return MODEL_FAMILIES.find((f) => f.id === id) ?? null
}

export function getModelFamilyForVariant(variant: ModelVariant): ModelFamily | null {
  return getModelFamily(variant.family)
}

export const MODEL_VARIANTS: ModelVariant[] = [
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
  { family: FAMILY_QWEN38_27B, quant: '27-UD-Q4_K_XL',  bits: 4, label: '27B Q4_K_XL',      sizeMb: 17093, quality: 27, repoId: REPO_27B },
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

export function memoryBudgets(res: SystemResources) {
  const ram = Math.max(0, Math.min(res.ramAvailableMb, res.ramTotalMb))
  const shared = res.gpus.some(g => g.sharedMemory)
  if (shared) return { shared, ramMb: RAM_OVERHEAD_MB, gpuMb: Math.max(0,Math.min(res.gpus.filter(g=>g.sharedMemory).reduce((sum,g)=>sum+Math.max(0,g.vramFreeMb),0),ram-Math.max(0,RAM_OVERHEAD_MB-SAFE_CALC_OPTIONS.gpuReserveMb))), capacityMb: ram }
  const gpu = Math.max(0,res.gpus.reduce((sum,g) => sum + Math.max(0,Math.min(g.vramFreeMb,g.vramTotalMb)),0)-Math.max(0,res.gpus.length-1)*2000)
  return { shared, ramMb: ram, gpuMb: gpu, capacityMb: ram+gpu }
}

// Only the tested Q3 layout: ~11 GiB of lazy token embeddings and ~18 GiB
// of other tensors. Page faults remain possible. Never count SSD as resident
// capacity for model recommendations or strict memory checks.
function diskContextFor(res: SystemResources, quant: string | undefined, budget: ReturnType<typeof memoryBudgets>) {
  if (quant !== '4-UD-Q3_K_XL' || budget.shared || res.gpus.length !== 1 ||
      !res.cudaAvailable || res.gpus[0].backend === 'vulkan' ||
      budget.gpuMb < 6144) return undefined
  // Larger dedicated cards can absorb some of the host working set.
  // Keep the combined 128K threshold and a separate floor for the OS.
  const canShift = usesCompactCudaProfile(res) && budget.gpuMb >= 10240 && budget.capacityMb >= 20224
  if (budget.ramMb < (canShift ? 8192 : 10240)) return undefined
  // Approximate the measured 12 GiB host + 6400 MiB GPU working set,
  // keeping 1536 MiB of free device memory for display and overhead.
  const target = budget.capacityMb >= 12288 + 6400 + 1536 ? AUTOMATIC_CONTEXT_TARGET : 32768
  return Math.min(target, getArch(FAMILY_QWEN4_35B).contextLength)
}

export function evaluateVariants(res: SystemResources): ModelVariantInfo[] {
  const budget = memoryBudgets(res)
  const freeVram = budget.gpuMb
  const isLaptop = res.gpus.some((g) => /laptop|mobile/i.test(g.name))
  const totalMem = budget.capacityMb
  const kvType = { cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' }

  const results: ModelVariantInfo[] = MODEL_VARIANTS.map((v) => {
    const arch = getArch(v.family)
    const memMb = modelMemoryMb(v)
    const gpuMb = gpuMemoryMb(v)
    const gpuBudgetMb = Math.max(0,freeVram-(budget.shared ? Math.max(0,memMb-gpuMb) : 0))
    const layerMb = layerVramMb(v)

    // Budget all weights for sustained serving, rather than assuming a fixed
    // fraction can be evicted without affecting speed. Lazy PLE can use less.
    const minRequired = memMb + RAM_OVERHEAD_MB
    let fits = totalMem >= minRequired && (budget.shared || budget.ramMb >= Math.max(0,memMb-gpuMb)+RAM_OVERHEAD_MB)

    let mode: 'cpu' | 'hybrid' | 'full_gpu' = 'cpu'
    let maxCtx = 0
    const selectableMaxCtx = arch.contextLength
    let fullGpuMaxCtx = 0

    if (fits) {
      fullGpuMaxCtx = selectFullGpuPreset(gpuBudgetMb, gpuMb, arch, kvType, SAFE_CALC_OPTIONS)?.ctxSize ?? 0
      let preset = selectMaximumContextPreset(budget.ramMb, gpuBudgetMb, isLaptop, memMb, gpuMb, layerMb, SAFE_CALC_OPTIONS, arch)
      if(budget.shared && preset.ctxSize<4096) preset=selectMaximumContextPreset(Math.min(res.ramAvailableMb,res.ramTotalMb),0,isLaptop,memMb,gpuMb,layerMb,SAFE_CALC_OPTIONS,arch)
      maxCtx = preset.ctxSize
      fits = preset.ctxSize >= 4096
      if (fullGpuMaxCtx > 0 && maxCtx <= fullGpuMaxCtx) mode = 'full_gpu'
      else if (preset.nGpuLayers > 0) mode = 'hybrid'
    }

    const diskContext = fits ? undefined : diskContextFor(res, v.quant, budget)
    return { ...v, fits, diskContext, maxCtx, selectableMaxCtx, fullGpuMaxCtx, mode, recommended: false }
  })

  // Compare models at the requested working context. A 16K GPU fit alone
  // says little about placement when the agent will actually start at 128K.
  const resident = results.filter(v => v.fits && v.bits >= 2)
  const target = Math.min(AUTOMATIC_CONTEXT_TARGET, Math.max(0,...resident.map(v => v.maxCtx)))
  const candidates = resident.filter(v => v.maxCtx >= target)
  const quality = (a:ModelVariantInfo,b:ModelVariantInfo) => b.quality-a.quality || a.sizeMb-b.sizeMb
  const accelerated = candidates.filter(v => v.bits >= 3 && v.fullGpuMaxCtx >= 16384)
  const choice = accelerated.filter(v => v.bits >= 4 && v.fullGpuMaxCtx >= target).sort(quality)[0]
    ?? accelerated.sort(quality)[0]
    ?? candidates.filter(v => v.bits >= 3).sort((a,b) => a.sizeMb-b.sizeMb)[0]
    ?? candidates.filter(v => v.fullGpuMaxCtx >= target).sort(quality)[0]
    ?? candidates.sort(quality)[0]
    ?? results.filter(v => v.fits).sort((a,b) => a.sizeMb-b.sizeMb)[0]
  if (choice) choice.recommended = true

  return results.sort((a,b) => Number(b.quant === DEFAULT_QUANT) - Number(a.quant === DEFAULT_QUANT))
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
    if (vramForKvMb <= 0) return 0
    const vramBytes = vramForKvMb * 1024 * 1024 * kvSafetyFactor
    maxTokens = Math.min(maxTokens, Math.floor(vramBytes / (kvOnGpu * bytesPerLayer)))
  }

  if (kvOnCpu > 0) {
    if (ramForKvMb <= 0) return 0
    const ramBytes = ramForKvMb * 1024 * 1024 * kvSafetyFactor
    maxTokens = Math.min(maxTokens, Math.floor(ramBytes / (kvOnCpu * bytesPerLayer)))
  }

  maxTokens = Math.min(maxTokens, arch.contextLength)

  for (const s of CTX_SNAP_TARGETS) {
    if (maxTokens >= s) return s
  }
  return 0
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
  if (ctx < 4096) return null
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
  const kvType = freeVramMb < 500 ? {cacheTypeK:'f16',cacheTypeV:'f16'} : { cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' }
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
      return { nGpuLayers: 0, ctxSize: 0, flashAttn: false, ...kvType }
    }
    const ramForKv = ramForModel - mmapModelMb
    const ctx = calcContextFromMemory(0, 0, ramForKv, arch.kvLayers, false, arch, options.kvSafetyFactor)
    return { nGpuLayers: 0, ctxSize: ctx, flashAttn: false, ...kvType }
  }

  const fullGpuPreset = selectFullGpuPreset(freeVramMb, modelVramMb, arch, kvType, options)
  if (fullGpuPreset) return fullGpuPreset

  // Hybrid: search for optimal GPU layer count that maximizes context.
  const maxLayersOnGpu = Math.min(arch.blockCount, Math.max(0, Math.floor((freeVramMb - options.gpuReserveMb) / perLayerVramMb)))


  let bestCtx = 0
  let bestNGpu = 0

  for (let nGpu = maxLayersOnGpu; nGpu >= 0; nGpu--) {
    const gpuCapped = Math.min(nGpu, arch.blockCount)
    const cpuL = arch.blockCount - gpuCapped
    const { kvOnGpu, kvOnCpu } = kvLayersSplit(gpuCapped, arch)

    const cpuModelRam = Math.max(0, modelRamMb - modelVramMb) + cpuL * perLayerCpuMb + (gpuCapped === 0 ? staticGpuOverheadMb : 0)
    const ramKv = ramTotalMb - RAM_OVERHEAD_MB - cpuModelRam
    const gpuModelMb = gpuCapped * perLayerVramMb + (gpuCapped > 0 ? staticGpuOverheadMb : 0)
    const vramKv = freeVramMb - gpuModelMb - options.gpuReserveMb
    if (ramKv < 0 || (gpuCapped > 0 && vramKv < 0)) continue

    const ctx = calcContextFromMemory(
      Math.max(0, vramKv), kvOnGpu,
      Math.max(0, ramKv), kvOnCpu,
      gpuCapped > 0, arch, options.kvSafetyFactor,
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
    ...(bestNGpu>0?kvType:{cacheTypeK:'f16',cacheTypeV:'f16'}),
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
  options: CalcOptions = SAFE_CALC_OPTIONS,
  arch: ModelArchInfo = getArch(),
): Preset {
  const kvType = { cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' }
  const clampedTarget = Math.min(targetCtx, arch.contextLength)
  const fallback = selectPresetForSize(ramTotalMb, freeVramMb, isLaptop, modelRamMb, modelVramMb, perLayerVramMb, options, arch)

  const fullGpuPreset = selectFullGpuPreset(freeVramMb, modelVramMb, arch, kvType, options)
  if (fullGpuPreset && fullGpuPreset.ctxSize >= clampedTarget) return fullGpuPreset

  const perLayerCpuMb = perLayerVramMb
  const staticGpuOverheadMb = Math.max(0, modelVramMb - perLayerVramMb * arch.blockCount)
  const maxLayersOnGpu = Math.min(arch.blockCount, Math.max(0, Math.floor((freeVramMb - options.gpuReserveMb) / perLayerVramMb)))

  for (let nGpu = maxLayersOnGpu; nGpu >= 0; nGpu--) {
    const gpuCapped = Math.min(nGpu, arch.blockCount)
    const cpuL = arch.blockCount - gpuCapped
    const { kvOnGpu, kvOnCpu } = kvLayersSplit(gpuCapped, arch)

    const cpuModelRam = Math.max(0, modelRamMb - modelVramMb) + cpuL * perLayerCpuMb + (gpuCapped === 0 ? staticGpuOverheadMb : 0)
    const ramKv = ramTotalMb - RAM_OVERHEAD_MB - cpuModelRam
    const gpuModelMb = gpuCapped * perLayerVramMb + (gpuCapped > 0 ? staticGpuOverheadMb : 0)
    const vramKv = freeVramMb - gpuModelMb - options.gpuReserveMb
    if (ramKv < 0 || (gpuCapped > 0 && vramKv < 0)) continue

    const ctx = calcContextFromMemory(
      Math.max(0, vramKv), kvOnGpu,
      Math.max(0, ramKv), kvOnCpu,
      gpuCapped > 0, arch, options.kvSafetyFactor,
    )

    if (ctx >= clampedTarget) {
      return {
        nGpuLayers: gpuCapped,
        ctxSize: clampedTarget,
        flashAttn: gpuCapped > 0,
        ...(gpuCapped>0?kvType:{cacheTypeK:'f16',cacheTypeV:'f16'}),
      }
    }
  }

  return fallback
}

/** Maximize context across GPU/RAM placements, retaining the most GPU layers
 * that fit that context. Use the same reserves for both the UI and launch args.
 * Trying descending context presets avoids falling back to the speed-first
 * placement when the model's native context cannot fit this machine.
 */
function selectMaximumContextPreset(
  ramMb: number, gpuMb: number, isLaptop: boolean,
  modelRamMb: number, modelVramMb: number, layerMb: number,
  options: CalcOptions, arch: ModelArchInfo, targetLimit = arch.contextLength,
): Preset {
  const limit = Math.min(targetLimit, arch.contextLength)
  for (const target of CTX_SNAP_TARGETS.filter(ctx => ctx <= limit)) {
    const preset = selectPresetForTargetCtx(ramMb,gpuMb,isLaptop,modelRamMb,modelVramMb,layerMb,target,options,arch)
    if(preset.ctxSize >= target)return {...preset,ctxSize:Math.min(preset.ctxSize,limit)}
  }
  return {nGpuLayers:0,ctxSize:0,flashAttn:false,cacheTypeK:'f16',cacheTypeV:'f16'}
}

function selectPreset(ramTotalMb: number, freeVramMb: number, isLaptop: boolean): Preset {
  const defaultVariant =
    MODEL_VARIANTS.find(v => v.quant === DEFAULT_QUANT)
    ?? MODEL_VARIANTS[0]
  const memMb = modelMemoryMb(defaultVariant)
  const layMb = layerVramMb(defaultVariant)
  return selectMaximumContextPreset(ramTotalMb, freeVramMb, isLaptop, memMb, gpuMemoryMb(defaultVariant), layMb, SAFE_CALC_OPTIONS, getArch(defaultVariant.family),AUTOMATIC_CONTEXT_TARGET)
}

export function computeOptimalArgs(
  res: SystemResources,
  quant?: string,
  userCtxSize?: number | null,
  allowAttempt = false,
): ServerLaunchArgs {
  const arch=getArch(MODEL_VARIANTS.find(v=>v.quant===quant)?.family)
  if(userCtxSize!=null && (!Number.isInteger(userCtxSize)||userCtxSize<4096||userCtxSize>arch.contextLength))throw new Error('Invalid context size for this model')
  const threads = Math.max(1, Math.floor(res.cpuThreads / 2))
  const budget = memoryBudgets(res)
  let freeVram = budget.gpuMb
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
      if (budget.shared) freeVram = Math.max(0,freeVram-Math.max(0,memMb-gpuMemoryMb(variant)))
      const layMb = layerVramMb(variant)
      preset = (userCtxSize && userCtxSize > 0)
        ? selectPresetForTargetCtx(budget.ramMb, freeVram, isLaptop, memMb, gpuMemoryMb(variant), layMb, userCtxSize, SAFE_CALC_OPTIONS, getArch(variant.family))
        : selectMaximumContextPreset(budget.ramMb, freeVram, isLaptop, memMb, gpuMemoryMb(variant), layMb, SAFE_CALC_OPTIONS, getArch(variant.family),AUTOMATIC_CONTEXT_TARGET)
    } else {
      preset = selectPreset(budget.ramMb, freeVram, isLaptop)
    }
  } else {
    preset = selectPreset(budget.ramMb, freeVram, isLaptop)
  }

  // Respect user's explicit choice when we can fit it by offloading more to CPU/RAM.
  // If the server still can't handle it, queryActualCtxSize() will detect the real n_ctx.
  if(budget.shared && preset.ctxSize<4096 && quant){
    const variant=MODEL_VARIANTS.find(v=>v.quant===quant)
    if(variant){
      const ram=Math.min(res.ramAvailableMb,res.ramTotalMb),arch=getArch(variant.family)
      preset=userCtxSize && userCtxSize>0
        ? selectPresetForTargetCtx(ram,0,false,modelMemoryMb(variant),gpuMemoryMb(variant),layerVramMb(variant),userCtxSize,SAFE_CALC_OPTIONS,arch)
        : selectMaximumContextPreset(ram,0,false,modelMemoryMb(variant),gpuMemoryMb(variant),layerVramMb(variant),SAFE_CALC_OPTIONS,arch,AUTOMATIC_CONTEXT_TARGET)
    }
  }
  const diskContext = preset.ctxSize < 4096 && allowAttempt ? diskContextFor(res, quant, budget) : undefined
  if (preset.ctxSize < 4096) {
    if(!allowAttempt)throw new Error('Insufficient available memory for this model and a 4K context')
    const variant=MODEL_VARIANTS.find(v=>v.quant===quant)
    const layer=variant?layerVramMb(variant):Infinity
    const overhead=variant?Math.max(0,gpuMemoryMb(variant)-layer*arch.blockCount):0
    const layers=Math.min(arch.blockCount,Math.max(0,Math.floor((freeVram-SAFE_CALC_OPTIONS.gpuReserveMb-overhead)/layer)))
    preset={nGpuLayers:layers,ctxSize:Math.min(16384,arch.contextLength),flashAttn:layers>0,cacheTypeK:layers>0?'q8_0':'f16',cacheTypeV:layers>0?'q8_0':'f16'}
  }
  const ctxSize = (userCtxSize && userCtxSize > 0)
    ? allowAttempt ? userCtxSize : Math.min(userCtxSize, preset.ctxSize)
    : diskContext ?? preset.ctxSize

  return {
    ...(diskContext && { diskBacked: true }),
    nGpuLayers: preset.nGpuLayers,
    ctxSize,
    threads,
    tensorSplit,
    flashAttn: preset.flashAttn,
    cacheTypeK: preset.cacheTypeK,
    cacheTypeV: preset.cacheTypeV,
  }
}
