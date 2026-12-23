import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { deriveArchInfo, defaultArchInfo, readGGUFMetadata } from '../electron/gguf'
import { applyGpuPreferences, computeOptimalArgs, evaluateVariants, pickBinaryVariant } from '../electron/resources'
import { diskMicrobatch, inferenceFlags, physicalBatchSize, validateDflashMetadata } from '../electron/inference-options'
import { hasBinaryAssets, resolveAsset } from '../electron/llama-release'
import { makeKey } from '../electron/search-cache'
import type { SystemResources } from '../electron/types'

const dual: SystemResources = {
  gpus: [0, 1].map((index) => ({ index, name: 'RTX 3090', vramTotalMb: 24576, vramFreeMb: 23552 })),
  cpuModel: 'test', cpuCores: 8, cpuThreads: 16,
  ramTotalMb: 65536, ramAvailableMb: 48000, cudaAvailable: true, cudaVersion: '12.8',
  hasAmdGpu: false, totalVramMb: 49152, platform: 'linux', arch: 'x64',
}

describe('GGUF architecture and tokenizer metadata', () => {
  it('consumes a 248K tokenizer array before reading following architecture keys', () => {
    const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
    const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
    const str = (v: string) => Buffer.concat([u64(Buffer.byteLength(v)), Buffer.from(v)])
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-regression-'))
    try {
      const file = path.join(dir, 'model.gguf')
      fs.writeFileSync(file, Buffer.concat([
        u32(0x46554747), u32(3), u64(0), u64(2),
        str('tokenizer.ggml.token_type'), u32(9), u32(5), u64(248320), Buffer.alloc(248320 * 4),
        str('qwen35.block_count'), u32(4), u32(64),
      ]))
      expect(readGGUFMetadata(file)['qwen35.block_count']).toBe(64)
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it('does not classify standard Qwen3 architectures as hybrid', () => {
    for (const architecture of ['qwen3', 'qwen3moe']) {
      const arch = deriveArchInfo({ 'general.architecture': architecture, [`${architecture}.block_count`]: 32 })
      expect(arch.kvLayers).toBe(32)
    }
    expect(defaultArchInfo().blockCount).toBe(64)
    expect(defaultArchInfo().kvLayers).toBe(16)
    expect(defaultArchInfo('qwen3.5-9b').kvLayers).toBe(8)
  })
  it('excludes the auxiliary MTP block found in the real Qwen3.8 GGUF from target KV', () => {
    const arch = deriveArchInfo({ 'general.architecture': 'qwen35', 'qwen35.block_count': 65,
      'qwen35.nextn_predict_layers': 1, 'qwen35.full_attention_interval': 4 })
    expect(arch.blockCount).toBe(64)
    expect(arch.nextnPredictLayers).toBe(1)
    expect(arch.kvLayers).toBe(16)
  })
})

describe('portable inference planning', () => {
  it('selects CUDA on NVIDIA Linux and keeps portable fallbacks', () => {
    expect(pickBinaryVariant(dual).primary).toBe('ubuntu-cuda-12-x64')
    expect(pickBinaryVariant(dual).fallbacks).toContain('ubuntu-vulkan-x64')
    expect(pickBinaryVariant({ ...dual, platform: 'win32' }).primary).toBe('win-cuda-12-x64')
    expect(pickBinaryVariant({ ...dual, platform: 'darwin', arch: 'arm64', gpus: [] }).primary).toBe('macos-arm64')
    expect(pickBinaryVariant({ ...dual, gpus: [], hasAmdGpu: true }).primary).toBe('ubuntu-vulkan-x64')
    expect(pickBinaryVariant({ ...dual, gpus: [] }).primary).toBe('ubuntu-x64')
  })

  it('keeps Q4 on both 3090s with native context and respects single GPU preference', () => {
    const split = computeOptimalArgs(dual, '27-UD-Q4_K_XL', 262144)
    expect(split.nGpuLayers).toBe(999)
    expect(split.ctxSize).toBe(262144)
    expect(split.tensorSplit).toBe('0.50,0.50')
    const single = computeOptimalArgs(applyGpuPreferences(dual, 'single', 1), '27-UD-Q4_K_XL')
    expect(single.nGpuLayers).toBeGreaterThan(0)
    expect(single.nGpuLayers).toBeLessThan(999)
    expect(single.ctxSize).toBe(131072)
    expect(single.ctxSize).toBeLessThan(split.ctxSize)
    expect(single.tensorSplit).toBeNull()
  })

  it('does not sacrifice all GPU offload just to maximize automatic context', () => {
    const constrained = { ...dual, gpus: [{ ...dual.gpus[0], vramFreeMb: 12000 }] }
    const auto = computeOptimalArgs(constrained, '27-UD-Q4_K_XL')
    expect(auto.nGpuLayers).toBeGreaterThan(0)
    expect(auto.ctxSize).toBeGreaterThanOrEqual(32768)
  })

  it('does not recommend a CPU-spilled Q8 over a GPU-resident 4+ bit model', () => {
    const variants = evaluateVariants(applyGpuPreferences(dual, 'single', 0))
    const recommended = variants.find((v) => v.recommended)!
    expect(recommended.family).toBe('qwen3.8-27b')
    expect(recommended.fullGpuMaxCtx).toBeGreaterThanOrEqual(16384)
    expect(recommended.bits).toBeGreaterThanOrEqual(4)
  })

  it('bounds context when most installed RAM is occupied', () => {
    const cpu = { ...dual, gpus: [], ramAvailableMb: 22000 }
    expect(computeOptimalArgs(cpu, '27-UD-Q4_K_XL').ctxSize).toBeLessThanOrEqual(32768)
    expect(computeOptimalArgs(cpu, '27-UD-Q4_K_XL',262144).ctxSize)
      .toBeLessThan(computeOptimalArgs({ ...cpu, ramAvailableMb: 60000 }, '27-UD-Q4_K_XL',262144).ctxSize)
  })
})

describe('optional MTP and release compatibility', () => {
  it('keeps backend defaults and rejects invalid physical batch sizes', () => {
    expect(physicalBatchSize('vulkan')).toBe(128)
    expect(physicalBatchSize('cuda')).toBe(512)
    expect(physicalBatchSize('cuda',null,8192)).toBe(128)
    expect(physicalBatchSize('cuda',null,12288)).toBe(128)
    expect(physicalBatchSize('cuda',null,24576)).toBe(512)
    expect(physicalBatchSize('cuda',512,8192)).toBe(512)
    expect(physicalBatchSize('cuda', 128)).toBe(128)
    expect(() => physicalBatchSize('cuda', 0)).toThrow('128')
    expect(() => physicalBatchSize('cuda', NaN)).toThrow('128')
  })
  it('distinguishes real DFlash2 metadata from target and first-generation draft files', () => {
    const meta = { 'general.architecture': 'dflash', 'general.basename': 'Qwen3.8-27B',
      'dflash.block_size': 8, 'dflash.selector_rank': 256, 'dflash.selector_top_k': 16, 'dflash.conv_kernel_size': 2 }
    expect(() => validateDflashMetadata(meta)).not.toThrow()
    expect(() => validateDflashMetadata({ ...meta, 'general.architecture': 'qwen35' })).toThrow()
    expect(() => validateDflashMetadata({ ...meta, 'dflash.selector_rank': 0 })).toThrow()
    expect(() => validateDflashMetadata({ ...meta, 'general.basename': 'Qwen3.5-27B' })).toThrow()
  })
  const cfg = { speculativeDecoding: 'mtp' as const, speculativeDraftTokens: 2, reasoningEffort: 'medium' as const }
  const help = '--chat-template-kwargs --spec-draft-n-max draft-mtp'
  it('requires explicit draft buffer capabilities and emits target-independent draft cache flags', () => {
    const tuned = { ...cfg, speculativeDraftUbatch: 128, speculativeDraftCache: 'q8_0' as const }
    expect(() => inferenceFlags(tuned, help, 'qwen3.8-27b')).toThrow('draft-кэша')
    const supported = help + ' --cache-type-k-draft --cache-type-v-draft --spec-draft-n-ubatch'
    const flags = inferenceFlags(tuned, supported, 'qwen3.8-27b')
    expect(flags.slice(-6)).toEqual(['--cache-type-k-draft', 'q8_0', '--cache-type-v-draft', 'q8_0', '--spec-draft-n-ubatch', '128'])
    expect(flags).not.toContain('--cache-type-k')
    expect(() => inferenceFlags({ ...tuned, speculativeDraftUbatch: 1024 }, supported, 'qwen3.8-27b')).toThrow('512')
  })
  it('rejects unsupported MTP builds and other model families explicitly', () => {
    expect(() => inferenceFlags(cfg, '', 'qwen3.8-27b')).toThrow()
    expect(() => inferenceFlags(cfg, help, 'qwen3.5-9b')).toThrow()
    expect(inferenceFlags(cfg, help, 'qwen3.8-27b')).toContain('draft-mtp')
  })
  it('leaves default inference compatible with existing builds', () => {
    expect(inferenceFlags({ ...cfg, speculativeDecoding: 'off', reasoningEffort: 'default' }, '', null)).toEqual([])
  })
  it('does not confuse generic DFlash support with explicit DFlash2 support', () => {
    const dflash = { ...cfg, reasoningEffort: 'default' as const, speculativeDecoding: 'dflash2' as const, speculativeDraftModelPath: '/models/draft.gguf', dflashDraftTokens: 7 }
    const oldHelp = '--spec-type draft-dflash --spec-draft-n-max --model-draft'
    expect(() => inferenceFlags(dflash, oldHelp, 'qwen3.8-27b')).toThrow('draft-dflash2')
    const flags = inferenceFlags(dflash, oldHelp + ' draft-dflash2', 'qwen3.8-27b')
    expect(flags).toEqual(['--spec-type', 'draft-dflash2', '--model-draft', '/models/draft.gguf', '--spec-draft-n-max', '7'])
  })
  it('requires a target-specific draft and bounds its trained block size', () => {
    const dflash = { ...cfg, reasoningEffort: 'default' as const, speculativeDecoding: 'dflash2' as const, speculativeDraftModelPath: '/models/draft.gguf', dflashDraftTokens: 7 }
    const help = '--spec-type draft-dflash2 --spec-draft-n-max --model-draft'
    expect(() => inferenceFlags(dflash, help, 'qwen3.5-9b')).toThrow('Qwen3.8-27B')
    expect(() => inferenceFlags({ ...dflash, speculativeDraftModelPath: null }, help, 'qwen3.8-27b')).toThrow('GGUF')
    expect(() => inferenceFlags({ ...dflash, dflashDraftTokens: 8 }, help, 'qwen3.8-27b')).toThrow('1..7')
    expect(() => inferenceFlags({ ...dflash, dflashDraftTokens: NaN }, help, 'qwen3.8-27b')).toThrow('1..7')
  })
  it('enables bounded model-free speculation without a Qwen-specific restriction', () => {
    const ngram = { ...cfg, reasoningEffort: 'default' as const, speculativeDecoding: 'ngram' as const }
    const help = '--spec-type ngram-mod --spec-ngram-mod-n-max --spec-ngram-mod-n-min'
    expect(inferenceFlags(ngram, help, null)).toEqual(['--spec-type', 'ngram-mod', '--spec-ngram-mod-n-min', '1', '--spec-ngram-mod-n-max', '8'])
    expect(() => inferenceFlags(ngram, '', null)).toThrow('ngram-mod')
  })
  it('recognizes marker-only releases and resolves CUDA minor revisions', () => {
    expect(hasBinaryAssets({ assets: [{ name: 'nightly-tag.txt' }] })).toBe(false)
    const assets = ['12.4', '12.8'].map((v) => ({ name: `llama-b1-bin-ubuntu-cuda-${v}-x64.tar.gz`, browser_download_url: 'https://example.invalid', size: 1 }))
    expect(hasBinaryAssets({ assets })).toBe(true)
    expect(resolveAsset(assets, 'ubuntu-cuda-12-x64')?.variant).toBe('ubuntu-cuda-12.8-x64')
  })
  it('keeps case-sensitive URLs distinct in the search cache', () => {
    expect(makeKey('fetch_url', { url: 'https://example.com/Model?key=A' }))
      .not.toBe(makeKey('fetch_url', { url: 'https://example.com/model?key=a' }))
  })
})

describe('server and CUDA runtime asset isolation',()=>{
  const assets=['cudart-llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz','llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz'].map(name=>({name,browser_download_url:'https://example.invalid/'+name,size:1}))
  it('does not install the runtime archive as the CUDA server when GitHub lists it first',()=>{
    expect(resolveAsset(assets,'ubuntu-cuda-12-x64')?.asset.name).toBe(assets[1].name)
    expect(resolveAsset(assets,'ubuntu-cuda-12.8-x64')?.asset.name).toBe(assets[1].name)
    expect(resolveAsset(assets,'ubuntu-cuda-12.8-x64','cudart')?.asset.name).toBe(assets[0].name)
    expect(hasBinaryAssets({assets:assets.slice(0,1)})).toBe(false)
  })
  it('does not let a newer runtime-only minor release mask an available server',()=>{
    const newer={name:'cudart-llama-b1-bin-ubuntu-cuda-12.9-x64.tar.gz',browser_download_url:'https://example.invalid/runtime',size:1}
    expect(resolveAsset([newer,...assets],'ubuntu-cuda-12-x64')?.variant).toBe('ubuntu-cuda-12.8-x64')
  })
})

describe('SSD Q3 microbatch under host memory pressure', () => {
  it.each([16384,32768,65536,131072])('keeps the full requested %i window and permits explicit overrides', ctx => {
    const automatic = diskMicrobatch(true, 11136, 4608, ctx)
    expect(automatic).toBe(1024)
    expect(physicalBatchSize('cuda', 128, 11136)).toBe(128)
  })
  it('does not extend the measured settings to smaller GPUs, longer contexts or other models', () => {
    expect(diskMicrobatch(true, 11135, 4608, 131072)).toBe(256)
    expect(diskMicrobatch(true, 11264, 4608, 262144)).toBe(256)
    expect(diskMicrobatch(false, 11264, 4608, 131072)).toBe(256)
    expect(diskMicrobatch(true, 11264, 4095, 131072)).toBe(256)
  })
})
