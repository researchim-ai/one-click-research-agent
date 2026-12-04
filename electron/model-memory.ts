import fs from 'node:fs'
import path from 'node:path'
import { readGGUFHeader } from './gguf'

export interface ModelMemoryProfile {
  totalMb: number
  gpuMb: number
  cpuPinnedMb: number
  perLayerMb: number
}

/** Resident-weight budget: PLE lookup stays on the host, all compute blocks may
 * remain on GPU. Do not divide a giant host-only lookup table into GPU layers.
 * Count the full host table even with lazy mmap, to avoid relying on SSD faults.
 */
export function readQwen4MemoryProfile(firstPath: string, blockCount: number): ModelMemoryProfile {
  const part = path.basename(firstPath).match(/^(.*)-00001-of-(\d{5})\.gguf$/i)
  const count = part ? Number(part[2]) : 1
  if (count < 1 || count > 1000 || blockCount < 1) throw new Error('Invalid GGUF shard set')
  let total = 0, cpuPinned = 0, layers = 0
  const names = new Set<string>()
  for (let i = 1; i <= count; i++) {
    const file = part ? path.join(path.dirname(firstPath), `${part[1]}-${String(i).padStart(5, '0')}-of-${part[2]}.gguf`) : firstPath
    const { metadata, tensors } = readGGUFHeader(file)
    // llama-gguf-split writes architecture/tokenizer metadata only to shard 0.
    const architecture = metadata['general.architecture']
    if ((i === 1 || architecture !== undefined) && architecture !== 'qwen4exp') throw new Error('Inconsistent Qwen4 shard architecture')
    if (count > 1 && (Number(metadata['split.count']) !== count || Number(metadata['split.no']) !== i - 1)) throw new Error('Inconsistent GGUF shard numbering')
    total += fs.statSync(file).size
    for (const tensor of tensors) {
      if (names.has(tensor.name)) throw new Error('Duplicate GGUF tensor: ' + tensor.name)
      names.add(tensor.name)
      if (/(?:^|\.)per_layer_token_embd(?:\.|$)/.test(tensor.name)) cpuPinned += tensor.bytes
      else if (/^blk\.\d+\./.test(tensor.name)) layers += tensor.bytes
    }
  }
  if (!cpuPinned || !layers || cpuPinned >= total) throw new Error('Qwen4 PLE/block tensor layout missing')
  const mb = (n: number) => Math.ceil(n / 1048576 * 1.03)
  return { totalMb: mb(total), gpuMb: mb(total - cpuPinned), cpuPinnedMb: mb(cpuPinned), perLayerMb: Math.ceil(mb(layers) / blockCount) }
}
