import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { MEMORY_PRESSURE_BLOCKED, MEMORY_RECOVERY_NOT_READY } from '../gpu-launch-errors'

// 'thermal' and 'telemetry' also recognize historical monitoring profile locks.
export type ServerFault = 'memory_pressure' | 'out_of_memory' | 'device_lost' | 'backend_error' | 'process_exit' | 'thermal' | 'telemetry'

export function isMemoryPressureFailure(failure: { kind: ServerFault; reason: string }): boolean {
  // Older versions incorrectly persisted a telemetry threshold as an actual OOM.
  return failure.kind === 'memory_pressure' || (failure.kind === 'out_of_memory'
    && /^GPU \d+: free VRAM \d+(?:\.\d+)? MiB < 256 MiB$/.test(failure.reason))
}

/** The observed NVIDIA/Vulkan 256K device-loss configuration is not an allowed default. */
export function assertStableGpuLaunch(backend: string, nvidia: boolean, ctx: number, gpuLayers: number) {
  if (gpuLayers > 0 && backend === 'vulkan' && nvidia && ctx > 131072) {
    throw new Error('Контекст >131072 на NVIDIA/Vulkan заблокирован после зафиксированного ErrorDeviceLost. Уменьшите контекст или установите CUDA backend. Большое окно требует отдельной проверки стабильности.')
  }
}

export function classifyGpuFault(line: string): ServerFault | null {
  if (/ErrorOutOf(?:Device|Host)Memory|VK_ERROR_OUT_OF_(?:DEVICE|HOST)_MEMORY|out of (?:device )?memory|CUDA_ERROR_OUT_OF_MEMORY|cudaMalloc.*failed|failed to allocate.*(?:Vulkan|CUDA|kv cache)/i.test(line)) return 'out_of_memory'
  if (/ErrorDeviceLost|VK_ERROR_DEVICE_LOST|device (?:is )?lost|illegal memory access|CUDA_ERROR_ILLEGAL_ADDRESS|GPU has fallen off/i.test(line)) return 'device_lost'
  if (/CUDA error|CUBLAS_STATUS_|VK_ERROR_|vk::.*(?:Error|failed)/i.test(line)) return 'backend_error'
  return null
}

export function launchFingerprint(binary: string, args: string[], devices: string): string {
  return createHash('sha256').update(JSON.stringify({ binary, args, devices })).digest('hex')
}

/** Prevent automatic retry loops. A human can retry memory failures after a
 * fresh health check; device-loss and other hardware failures remain latched. */
export class FailedLaunches {
  private failures: Record<string, { kind: ServerFault; reason: string; at: string }>
  constructor(private file: string) {
    this.failures = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
    // Older builds killed otherwise running servers at a hardcoded 85 C and
    // permanently blocked that launch. Temperature is telemetry, not a fault.
    const obsolete = Object.keys(this.failures).filter(key => ['thermal','telemetry'].includes(this.failures[key].kind))
    if (obsolete.length) {
      for (const key of obsolete) delete this.failures[key]
      this.persist()
    }
  }
  assertAllowed(key: string, recovery?: { indices: number[]; samples: GpuSample[] }): boolean {
    const failure = this.failures[key]
    if (failure && (isMemoryPressureFailure(failure) || failure.kind==='out_of_memory')) {
      if (!recovery) throw new Error(`${MEMORY_PRESSURE_BLOCKED} ${failure.reason}; recorded ${failure.at}. Автоматический повтор запрещён; повторите запуск вручную.`)
      if (!recovery.indices.length && isMemoryPressureFailure(failure)) throw new Error(`${MEMORY_RECOVERY_NOT_READY} No selected NVIDIA GPU`)
      for (const index of recovery.indices) {
        const gpu = recovery.samples.find(g => g.index === index)
        if (!gpu || !Number.isFinite(gpu.freeMiB)) throw new Error(`${MEMORY_RECOVERY_NOT_READY} GPU ${index}: telemetry unavailable`)
        if (gpu.freeMiB < 0) throw new Error(`${MEMORY_RECOVERY_NOT_READY} GPU ${index}: invalid free VRAM`)
      }
      delete this.failures[key]
      try { this.persist() } catch (error) { this.failures[key] = failure; throw error }
      return true
    }
    if (failure) throw new Error(`Этот профиль запуска заблокирован после ${failure.kind}: ${failure.reason}. Уменьшите контекст/нагрузку или смените backend/GPU. Автоматический повтор запрещён.`)
    return false
  }
  record(key: string, kind: ServerFault, reason: string) {
    if (kind === 'thermal' || kind === 'telemetry') return
    this.failures[key] = { kind, reason: reason.slice(0, 1000), at: new Date().toISOString() }
    this.persist()
  }
  private persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.failures, null, 2))
    fs.renameSync(this.file + '.tmp', this.file)
  }
}

export interface GpuSample {
  index: number; uuid: string; temperature: number; powerW: number | null
  powerLimitW: number | null; freeMiB: number; usedMiB: number; utilization: number | null
}
export function appendGpuTelemetry(file: string, sample: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (fs.existsSync(file) && fs.statSync(file).size >= 8 * 1024 * 1024) {
    fs.rmSync(file + '.previous', { force: true })
    fs.renameSync(file, file + '.previous')
  }
  fs.appendFileSync(file, JSON.stringify(sample) + '\n')
}
const numberOrNull = (v: string) => v.trim() && Number.isFinite(Number(v)) ? Number(v) : null
export function parseGpuSamples(csv: string): GpuSample[] {
  return csv.trim().split('\n').filter(Boolean).map(line => {
    const c = line.split(',').map(s => s.trim())
    const [index, temperature, freeMiB, usedMiB] = [c[0], c[2], c[5], c[6]].map(v => numberOrNull(v ?? ''))
    if (c.length !== 8 || index === null || !c[1].startsWith('GPU-') || temperature === null || freeMiB === null || usedMiB === null) throw new Error('Invalid NVIDIA telemetry: ' + line)
    return { index, uuid: c[1], temperature, powerW: numberOrNull(c[3]), powerLimitW: numberOrNull(c[4]), freeMiB, usedMiB, utilization: numberOrNull(c[7]) }
  })
}

export async function readGpuSamples(): Promise<GpuSample[]> {
  const csv = await new Promise<string>((resolve, reject) => execFile('nvidia-smi', [
    '--query-gpu=index,uuid,temperature.gpu,power.draw,power.limit,memory.free,memory.used,utilization.gpu',
    '--format=csv,noheader,nounits',
  ], { encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024 }, (err, stdout) => err ? reject(err) : resolve(stdout)))
  return parseGpuSamples(csv)
}

/** Polls during model loading too. Never resets a GPU or changes power/clock settings. */
export function watchGpuSafety(options: {
  indices: number[]; onSample: (sample: { at: string; gpus: GpuSample[] }) => void
  onFault: (kind: ServerFault, reason: string) => void
  read?: () => Promise<GpuSample[]>; intervalMs?: number
  /** Benchmarks can reserve headroom. Normal serving relies on actual backend
   * OOM diagnostics, not a free-memory threshold that may be healthy on WDDM. */
  stopOnMemoryPressure?: boolean
  /** Monitoring failures are diagnostic during desktop serving. A missing or
   * transiently failing nvidia-smi must not kill a working model process. */
  stopOnTelemetryError?: boolean
  onTelemetryError?: (reason: string) => void
}) {
  let stopped = false, busy = false
  let lastTelemetryReport = -Infinity
  const uuids = new Map<number, string>()
  const poll = async () => {
    if (stopped || busy) return
    busy = true
    try {
      const rows = await (options.read ?? readGpuSamples)()
      if (stopped) return
      options.onSample({ at: new Date().toISOString(), gpus: rows })
      for (const index of options.indices) {
        const gpu = rows.find(g => g.index === index)
        if (!gpu || (uuids.has(index) && uuids.get(index) !== gpu.uuid)) throw new Error(`GPU ${index} disappeared or changed identity`)
        uuids.set(index, gpu.uuid)
        if (options.stopOnMemoryPressure!==false && gpu.freeMiB < 256) { fail('memory_pressure', `GPU ${index}: free VRAM ${gpu.freeMiB} MiB < 256 MiB`); return }
      }
    } catch (e) {
      if (!stopped) {
        if (options.stopOnTelemetryError !== false) fail('telemetry', String(e))
        else if (Date.now() - lastTelemetryReport >= 60000) {
          lastTelemetryReport = Date.now()
          try { options.onTelemetryError?.(String(e)) } catch {}
        }
      }
    }
    finally { busy = false }
  }
  const timer = setInterval(() => { void poll() }, options.intervalMs ?? 1000)
  const stop = () => { stopped = true; clearInterval(timer) }
  const fail = (kind: ServerFault, reason: string) => { stop(); options.onFault(kind, reason) }
  void poll()
  return stop
}
