import type { AppConfig } from './config'
import type { GGUFMetadata } from './gguf'

export type ReasoningEffort = 'default' | 'low' | 'medium' | 'xhigh'

/** Host-side prefix snapshots are additional to the live GPU KV cache. Recent
 * servers default to 8 GiB here, which can exhaust a 16 GiB laptop over turns. */
export function hostPromptCacheMb(availableRamMb:number, context=0):number {
  if(!Number.isFinite(availableRamMb)||availableRamMb<=0)return 0
  // Long hybrid snapshots can exceed 1 GiB. Keep the 5% ceiling on all hosts.
  const ceiling = context >= 262144 ? 4096 : context >= 131072 ? 2560 : 1024
  return Math.min(ceiling,Math.floor(availableRamMb*0.05/128)*128)
}

/** Larger microbatches amortize repeated expert reads when the OS cannot
 * retain the working set. Limit this to the measured Q3 CUDA laptop profile.
 * The native fitter receives the batch size and still reserves display VRAM. */
export function diskMicrobatch(compact: boolean, freeGpuMb: number, availableRamMb: number, context: number) {
  if (context > 131072) return 256
  if (compact && freeGpuMb >= 9600 + 1536 && availableRamMb >= 4096 && availableRamMb < 8192) return 1024
  if (compact && freeGpuMb >= 10240 && availableRamMb >= 8192) return 512
  return freeGpuMb >= 7936 && availableRamMb >= 12288 ? 512 : 256
}

export function physicalBatchSize(backend: string, override?: number | null, vramBudgetMb?:number): number {
  // Prefill scratch buffers matter on laptop GPUs, independently of GGUF size.
  // Preserve explicit tuning; use smaller microbatches on 8–12 GiB devices.
  const smallGpu=typeof vramBudgetMb==='number' && Number.isFinite(vramBudgetMb) && vramBudgetMb>0 && vramBudgetMb<=12288
  if (override == null) return backend === 'vulkan' || smallGpu ? 128 : 512
  if (![128, 256, 512, 1024].includes(override)) throw new Error('Для рабочего буфера укажите 128, 256, 512 или 1024.')
  return override
}

/** These fields distinguish the actual selector draft from an ordinary target GGUF. */
export function validateDflashMetadata(meta: GGUFMetadata): void {
  const name = String(meta['general.basename'] ?? meta['general.name'] ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase()
  if (meta['general.architecture'] !== 'dflash' || !name.includes('qwen3827b')
    || Number(meta['dflash.block_size']) !== 8 || !(Number(meta['dflash.selector_rank']) > 0)
    || !(Number(meta['dflash.selector_top_k']) > 0) || !(Number(meta['dflash.conv_kernel_size']) > 0)) {
    throw new Error('Файл не содержит ожидаемый DFlash 2 selector draft для Qwen3.8-27B.')
  }
}

/** Fail explicitly for requested features instead of silently claiming acceleration. */
export function inferenceFlags(
  cfg: Pick<AppConfig, 'speculativeDecoding' | 'speculativeDraftTokens' | 'reasoningEffort'> & Partial<Pick<AppConfig, 'dflashDraftTokens' | 'speculativeDraftModelPath' | 'speculativeDraftUbatch' | 'speculativeDraftCache'>>,
  help: string,
  modelFamily: string | null,
): string[] {
  const flags: string[] = []
  if (!['off', 'mtp', 'dflash2', 'ngram'].includes(cfg.speculativeDecoding)) throw new Error('Неизвестный метод speculative decoding.')
  // Match complete method names: draft-dflash is not proof of draft-dflash2.
  const methods = new Set(help.match(/[a-z][a-z0-9]*(?:-[a-z0-9]+)+/g) ?? [])
  if (cfg.reasoningEffort !== 'default') {
    if (!help.includes('--chat-template-kwargs')) throw new Error('Обновите llama.cpp: сборка не поддерживает настройки reasoning.')
    flags.push('--chat-template-kwargs', JSON.stringify({ reasoning_effort: cfg.reasoningEffort }))
  }
  if (cfg.speculativeDecoding === 'mtp') {
    if (modelFamily !== 'qwen3.8-27b') throw new Error('MTP в этом приложении пока поддерживается только для Qwen3.8-27B с MTP-весами в GGUF.')
    if (!methods.has('draft-mtp') || !help.includes('--spec-draft-n-max')) {
      throw new Error('Обновите llama.cpp: сборка не поддерживает draft-mtp.')
    }
    const tokens = Number(cfg.speculativeDraftTokens ?? 2)
    if (!Number.isInteger(tokens) || tokens < 1 || tokens > 6) throw new Error('Для MTP укажите 1..6 draft-токенов.')
    flags.push('--spec-type', 'draft-mtp', '--spec-draft-n-max', String(tokens))
  }
  if (cfg.speculativeDecoding === 'dflash2') {
    if (modelFamily !== 'qwen3.8-27b') throw new Error('DFlash 2 требует draft GGUF именно для Qwen3.8-27B.')
    if (!methods.has('draft-dflash2') || !help.includes('--spec-draft-n-max') || !help.includes('--model-draft')) {
      throw new Error('Обновите llama.cpp: нужен явный режим draft-dflash2. Один draft-dflash не подтверждает совместимость этой сборки.')
    }
    const draftPath = cfg.speculativeDraftModelPath?.trim()
    if (!draftPath || !/\.gguf$/i.test(draftPath)) throw new Error('Укажите локальный DFlash 2 draft GGUF для Qwen3.8-27B.')
    const tokens = Number(cfg.dflashDraftTokens ?? 7)
    if (!Number.isInteger(tokens) || tokens < 1 || tokens > 7) throw new Error('DFlash 2 для этого checkpoint поддерживает 1..7 draft-токенов.')
    flags.push('--spec-type', 'draft-dflash2', '--model-draft', draftPath, '--spec-draft-n-max', String(tokens))
  }
  if (cfg.speculativeDecoding === 'ngram') {
    if (!methods.has('ngram-mod') || !help.includes('--spec-ngram-mod-n-max') || !help.includes('--spec-ngram-mod-n-min')) {
      throw new Error('Эта сборка llama.cpp не поддерживает ngram-mod.')
    }
    flags.push('--spec-type', 'ngram-mod', '--spec-ngram-mod-n-min', '1', '--spec-ngram-mod-n-max', '8')
  }
  if (cfg.speculativeDecoding === 'mtp' || cfg.speculativeDecoding === 'dflash2') {
    if (cfg.speculativeDraftCache != null && !['f16', 'q8_0'].includes(cfg.speculativeDraftCache)) throw new Error('Для draft-кэша укажите f16 или q8_0.')
    if (cfg.speculativeDraftCache === 'q8_0') {
      if (!help.includes('--cache-type-k-draft') || !help.includes('--cache-type-v-draft')) throw new Error('Сборка не поддерживает настройку draft-кэша.')
      flags.push('--cache-type-k-draft', 'q8_0', '--cache-type-v-draft', 'q8_0')
    }
    if (cfg.speculativeDraftUbatch != null) {
      if (!help.includes('--spec-draft-n-ubatch')) throw new Error('Сборка не поддерживает отдельный рабочий буфер draft.')
      if (![128, 256, 512].includes(cfg.speculativeDraftUbatch)) throw new Error('Для draft-буфера укажите 128, 256 или 512.')
      flags.push('--spec-draft-n-ubatch', String(cfg.speculativeDraftUbatch))
    }
  }
  return flags
}
