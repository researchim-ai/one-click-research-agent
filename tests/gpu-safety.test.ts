import { afterEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertStableGpuLaunch, classifyGpuFault, FailedLaunches, launchFingerprint, parseGpuSamples, watchGpuSafety } from '../electron/gpu-safety'

afterEach(() => vi.useRealTimers())
const sample = { index: 0, uuid: 'GPU-test', temperature: 60, powerW: 200, powerLimitW: 350, freeMiB: 3000, usedMiB: 21000, utilization: 100 }

it('blocks the observed NVIDIA/Vulkan 256K configuration while allowing CUDA and CPU', () => {
  expect(() => assertStableGpuLaunch('vulkan', true, 262144, 999)).toThrow('ErrorDeviceLost')
  expect(() => assertStableGpuLaunch('vulkan', true, 131072, 999)).not.toThrow()
  expect(() => assertStableGpuLaunch('cuda', true, 262144, 999)).not.toThrow()
  expect(() => assertStableGpuLaunch('vulkan', true, 262144, 0)).not.toThrow()
})

it('distinguishes device loss, allocation failures and unrelated log warnings', () => {
  expect(classifyGpuFault('decode() failed: vk::Queue::submit: ErrorDeviceLost')).toBe('device_lost')
  expect(classifyGpuFault('CUDA error: an illegal memory access was encountered')).toBe('device_lost')
  for (const line of ['vk::Device::allocateMemory: ErrorOutOfDeviceMemory', 'CUDA error: out of memory', 'failed to allocate buffer for kv cache']) {
    expect(classifyGpuFault(line)).toBe('out_of_memory')
  }
  expect(classifyGpuFault('warning: failed to mlock: Cannot allocate memory')).toBeNull()
  expect(classifyGpuFault('exit code=null signal=SIGKILL')).toBeNull()
})

it('blocks a failed launch across restarts but allows a different context/backend', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-circuit-'))
  try {
    const file = path.join(dir, 'failed.json')
    const key = launchFingerprint('vulkan', ['--ctx-size', '262144'], 'GPU1')
    new FailedLaunches(file).record(key, 'device_lost', 'ErrorDeviceLost')
    const restarted = new FailedLaunches(file)
    expect(() => restarted.assertAllowed(key)).toThrow('Автоматический повтор запрещён')
    expect(() => restarted.assertAllowed(launchFingerprint('cuda', ['--ctx-size', '131072'], 'GPU1'))).not.toThrow()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

it('does not silently clear corrupted safety state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-circuit-'))
  try {
    const file = path.join(dir, 'failed.json'); fs.writeFileSync(file, '{invalid')
    expect(() => new FailedLaunches(file)).toThrow()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

it('parses recorded telemetry without treating unsupported power readings as zero', () => {
  const rows = parseGpuSamples('0, GPU-test, 60, [N/A], 350, 3000, 21000, 100\n')
  expect(rows[0]).toEqual({ ...sample, powerW: null })
  expect(() => parseGpuSamples('GPU is lost')).toThrow()
})

it.each([
  ['overheating', [{ ...sample, temperature: 85 }], 'thermal'],
  ['VRAM exhaustion', [{ ...sample, freeMiB: 255 }], 'out_of_memory'],
  ['missing GPU', [], 'telemetry'],
] as const)('stops polling once on %s and records the last sample first', async (_name, rows, kind) => {
  vi.useFakeTimers()
  const calls: string[] = [], read = vi.fn(async () => [...rows])
  watchGpuSafety({ indices: [0], read, onSample: () => calls.push('sample'), onFault: k => calls.push(k) })
  await vi.advanceTimersByTimeAsync(5000)
  expect(calls).toEqual(['sample', kind]); expect(read).toHaveBeenCalledTimes(1)
})

it('fails closed if a GPU index points to another UUID after a reset', async () => {
  vi.useFakeTimers()
  const read = vi.fn().mockResolvedValueOnce([sample]).mockResolvedValue([{ ...sample, uuid: 'GPU-other' }])
  const onFault = vi.fn()
  watchGpuSafety({ indices: [0], read, onSample() {}, onFault })
  await vi.advanceTimersByTimeAsync(5000)
  expect(onFault).toHaveBeenCalledExactlyOnceWith('telemetry', expect.stringContaining('changed identity'))
})

it('stops on monitoring failure and ignores a pending read after explicit cancellation', async () => {
  vi.useFakeTimers()
  const onFault = vi.fn()
  watchGpuSafety({ indices: [0], read: async () => { throw new Error('driver unavailable') }, onSample() {}, onFault })
  await vi.advanceTimersByTimeAsync(5000)
  expect(onFault).toHaveBeenCalledExactlyOnceWith('telemetry', expect.stringContaining('driver unavailable'))
  let resolve!: (rows: typeof sample[]) => void
  const onSample = vi.fn(), lateFault = vi.fn()
  const stop = watchGpuSafety({ indices: [0], read: () => new Promise(r => { resolve = r }), onSample, onFault: lateFault })
  stop(); resolve([{ ...sample, temperature: 100 }]); await vi.advanceTimersByTimeAsync(5000)
  expect(onSample).not.toHaveBeenCalled(); expect(lateFault).not.toHaveBeenCalled()
})
