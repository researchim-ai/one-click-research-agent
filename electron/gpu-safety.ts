import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'

export type ServerFault = 'out_of_memory' | 'device_lost' | 'backend_error' | 'process_exit' | 'thermal' | 'telemetry'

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

/** Fail closed for a failed launch profile, including across application restarts. */
export class FailedLaunches {
  private failures: Record<string, { kind: ServerFault; reason: string; at: string }>
  constructor(private file: string) {
    this.failures = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  }
  assertAllowed(key: string) {
    const failure = this.failures[key]
    if (failure) throw new Error(`Этот профиль запуска заблокирован после ${failure.kind}: ${failure.reason}. Уменьшите контекст/нагрузку или смените backend/GPU. Автоматический повтор запрещён.`)
  }
  record(key: string, kind: ServerFault, reason: string) {
    this.failures[key] = { kind, reason: reason.slice(0, 1000), at: new Date().toISOString() }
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
}) {
  let stopped = false, busy = false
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
        if (gpu.temperature >= 85) { fail('thermal', `GPU ${index}: ${gpu.temperature} C >= 85 C`); return }
        if (gpu.freeMiB < 256) { fail('out_of_memory', `GPU ${index}: free VRAM ${gpu.freeMiB} MiB < 256 MiB`); return }
      }
    } catch (e) { if (!stopped) fail('telemetry', String(e)) }
    finally { busy = false }
  }
  const timer = setInterval(() => { void poll() }, options.intervalMs ?? 1000)
  const stop = () => { stopped = true; clearInterval(timer) }
  const fail = (kind: ServerFault, reason: string) => { stop(); options.onFault(kind, reason) }
  void poll()
  return stop
}
