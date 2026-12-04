import fs from 'fs'

// ---------------------------------------------------------------------------
// GGUF metadata reader — parses the header of .gguf files to extract
// model architecture parameters (context length, layers, KV config, etc.)
// without loading the full model into memory.
//
// Spec: https://github.com/ggml-org/ggml/blob/master/docs/gguf.md
// ---------------------------------------------------------------------------

const GGUF_MAGIC = 0x46554747 // "GGUF" in little-endian

enum GGUFValueType {
  UINT8   = 0,
  INT8    = 1,
  UINT16  = 2,
  INT16   = 3,
  UINT32  = 4,
  INT32   = 5,
  FLOAT32 = 6,
  BOOL    = 7,
  STRING  = 8,
  ARRAY   = 9,
  UINT64  = 10,
  INT64   = 11,
  FLOAT64 = 12,
}

export interface GGUFMetadata {
  [key: string]: string | number | boolean | (string | number | boolean)[]
}

export interface ModelArchInfo {
  architecture: string
  name: string
  contextLength: number
  blockCount: number
  nextnPredictLayers: number
  embeddingLength: number
  headCount: number
  headCountKv: number
  headDimKv: number
  expertCount: number
  expertUsedCount: number
  kvLayers: number
  kvBytesPerLayerF16: number
  kvBytesPerLayerQ8: number
  indexerKvBytesPerLayerF16: number
  indexerKvBytesPerLayerQ8: number
}

class BufferReader {
  private buf: Buffer
  private pos = 0
  private fd: number
  private fileSize: number
  private loaded: number

  get offset(): number { return this.pos }

  constructor(fd: number, initialSize = 1024 * 1024) {
    this.fd = fd
    this.fileSize = fs.fstatSync(fd).size
    const readSize = Math.min(initialSize, this.fileSize)
    this.buf = Buffer.alloc(readSize)
    fs.readSync(fd, this.buf, 0, readSize, 0)
    this.loaded = readSize
  }

  private ensure(bytes: number) {
    if (this.pos + bytes <= this.loaded) return
    const needed = this.pos + bytes
    if (needed > this.fileSize) throw new Error('GGUF: unexpected end of file')
    const newSize = Math.min(Math.max(needed, this.loaded * 2), this.fileSize)
    const newBuf = Buffer.alloc(newSize)
    this.buf.copy(newBuf, 0, 0, this.loaded)
    const toRead = newSize - this.loaded
    fs.readSync(this.fd, newBuf, this.loaded, toRead, this.loaded)
    this.buf = newBuf
    this.loaded = newSize
  }

  u8(): number   { this.ensure(1); const v = this.buf.readUInt8(this.pos); this.pos += 1; return v }
  i8(): number   { this.ensure(1); const v = this.buf.readInt8(this.pos); this.pos += 1; return v }
  u16(): number  { this.ensure(2); const v = this.buf.readUInt16LE(this.pos); this.pos += 2; return v }
  i16(): number  { this.ensure(2); const v = this.buf.readInt16LE(this.pos); this.pos += 2; return v }
  u32(): number  { this.ensure(4); const v = this.buf.readUInt32LE(this.pos); this.pos += 4; return v }
  i32(): number  { this.ensure(4); const v = this.buf.readInt32LE(this.pos); this.pos += 4; return v }
  f32(): number  { this.ensure(4); const v = this.buf.readFloatLE(this.pos); this.pos += 4; return v }
  f64(): number  { this.ensure(8); const v = this.buf.readDoubleLE(this.pos); this.pos += 8; return v }

  u64(): number {
    this.ensure(8)
    const lo = this.buf.readUInt32LE(this.pos)
    const hi = this.buf.readUInt32LE(this.pos + 4)
    this.pos += 8
    return hi * 0x100000000 + lo
  }

  i64(): number {
    this.ensure(8)
    const lo = this.buf.readUInt32LE(this.pos)
    const hi = this.buf.readInt32LE(this.pos + 4)
    this.pos += 8
    return hi * 0x100000000 + lo
  }

  bool(): boolean { return this.u8() !== 0 }

  string(): string {
    const len = this.u64()
    if (len > 10_000_000) throw new Error('GGUF: string too long')
    this.ensure(len)
    const s = this.buf.toString('utf-8', this.pos, this.pos + len)
    this.pos += len
    return s
  }

  readValue(type: GGUFValueType): string | number | boolean {
    switch (type) {
      case GGUFValueType.UINT8:   return this.u8()
      case GGUFValueType.INT8:    return this.i8()
      case GGUFValueType.UINT16:  return this.u16()
      case GGUFValueType.INT16:   return this.i16()
      case GGUFValueType.UINT32:  return this.u32()
      case GGUFValueType.INT32:   return this.i32()
      case GGUFValueType.FLOAT32: return this.f32()
      case GGUFValueType.BOOL:    return this.bool()
      case GGUFValueType.STRING:  return this.string()
      case GGUFValueType.UINT64:  return this.u64()
      case GGUFValueType.INT64:   return this.i64()
      case GGUFValueType.FLOAT64: return this.f64()
      default: throw new Error(`GGUF: unknown value type ${type}`)
    }
  }

  readKV(): [string, string | number | boolean | (string | number | boolean)[]] {
    const key = this.string()
    const valType = this.u32() as GGUFValueType
    if (valType === GGUFValueType.ARRAY) {
      const elemType = this.u32() as GGUFValueType
      const count = this.u64()
      if (!Number.isSafeInteger(count) || count > 10_000_000) throw new Error('GGUF: invalid array length')
      const arr: (string | number | boolean)[] = []
      for (let i = 0; i < count; i++) {
        // Qwen tokenizers exceed 100K entries. Always consume the entire array,
        // even when retaining only a bounded prefix, or the next KV is misaligned.
        const value = this.readValue(elemType)
        if (i < 100000) arr.push(value)
      }
      return [key, arr]
    }
    return [key, this.readValue(valType)]
  }
}

export function readGGUFMetadata(filePath: string): GGUFMetadata {
  return readGGUFHeader(filePath, false).metadata
}

export interface GGUFTensorInfo { name: string; dimensions: number[]; type: number; offset: number; bytes: number }

/** Tensor offsets give exact storage spans even for new quantization types.
 * Reads only the header, never the multi-GB tensor payload. Padding is included.
 */
export function readGGUFHeader(filePath: string, tensors = true): { metadata: GGUFMetadata; tensors: GGUFTensorInfo[] } {
  const fd = fs.openSync(filePath, 'r')
  try {
    const reader = new BufferReader(fd)
    const magic = reader.u32()
    if (magic !== GGUF_MAGIC) throw new Error('Not a GGUF file')
    const version = reader.u32()
    if (version < 2 || version > 3) throw new Error(`Unsupported GGUF version: ${version}`)

    const tensorCount = reader.u64()
    const kvCount = reader.u64()
    if (!Number.isSafeInteger(tensorCount) || tensorCount > 1_000_000 || !Number.isSafeInteger(kvCount) || kvCount > 1_000_000) throw new Error('GGUF: invalid header counts')

    const metadata: GGUFMetadata = {}
    for (let i = 0; i < kvCount; i++) {
      const [key, value] = reader.readKV()
      metadata[key] = value
    }
    if (!tensors) return { metadata, tensors: [] }
    const infos: GGUFTensorInfo[] = []
    for (let i = 0; i < tensorCount; i++) {
      const name = reader.string(), nDims = reader.u32()
      if (nDims < 1 || nDims > 4) throw new Error('GGUF: invalid tensor dimensions')
      const dimensions = Array.from({ length: nDims }, () => reader.u64())
      const type = reader.u32(), offset = reader.u64()
      if (!Number.isSafeInteger(offset) || dimensions.some(n => !Number.isSafeInteger(n) || n <= 0)) throw new Error('GGUF: invalid tensor descriptor')
      infos.push({ name, dimensions, type, offset, bytes: 0 })
    }
    const alignment = Number(metadata['general.alignment'] ?? 32)
    if (!Number.isSafeInteger(alignment) || alignment < 1 || alignment > 1048576) throw new Error('GGUF: invalid alignment')
    const dataStart = Math.ceil(reader.offset / alignment) * alignment
    const dataBytes = fs.fstatSync(fd).size - dataStart
    const sorted = [...infos].sort((a, b) => a.offset - b.offset)
    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i], end = sorted[i + 1]?.offset ?? dataBytes
      if (item.offset < 0 || end <= item.offset || end > dataBytes) throw new Error('GGUF: invalid tensor offsets or incomplete file')
      item.bytes = end - item.offset
    }
    return { metadata, tensors: infos }
  } finally {
    fs.closeSync(fd)
  }
}

// ---------------------------------------------------------------------------
// Architecture detection — derives model architecture parameters from GGUF
// metadata, with special handling for known hybrid architectures.
// ---------------------------------------------------------------------------

// Registry of known architectures that have non-standard KV cache behavior.
// For standard transformers, ALL layers have KV cache. These overrides
// specify how many layers actually have attention (and thus KV cache).
interface ArchOverride {
  kvLayersFraction: number // fraction of block_count that has KV cache
  headDimKvOverride?: number
}

const KNOWN_ARCH_OVERRIDES: Record<string, ArchOverride> = {
  // Qwen3.5-35B-A3B: 40 layers, layout 10 × (3×DeltaNet + 1×Attention)
  // → 10 of 40 layers have attention KV cache, KV head_dim = 256
  'qwen35': { kvLayersFraction: 0.25, headDimKvOverride: 256 },
  'qwen35moe': { kvLayersFraction: 0.25, headDimKvOverride: 256 },
  'qwen4exp': { kvLayersFraction: 0.25, headDimKvOverride: 256 },
}

function getNum(meta: GGUFMetadata, ...keys: string[]): number {
  for (const k of keys) {
    if (typeof meta[k] === 'number') return meta[k] as number
  }
  return 0
}

function getStr(meta: GGUFMetadata, ...keys: string[]): string {
  for (const k of keys) {
    if (typeof meta[k] === 'string') return meta[k] as string
  }
  return ''
}

export function deriveArchInfo(meta: GGUFMetadata): ModelArchInfo {
  const arch = getStr(meta, 'general.architecture')
  const name = getStr(meta, 'general.name')

  const contextLength = getNum(meta, `${arch}.context_length`, 'llama.context_length') || 4096
  const storedBlockCount = getNum(meta, `${arch}.block_count`, 'llama.block_count') || 1
  const nextnPredictLayers = getNum(meta, `${arch}.nextn_predict_layers`)
  // GGUF includes auxiliary MTP blocks in block_count. The target's KV/layer
  // plan must count the main network; draft memory is reserved separately.
  const blockCount = storedBlockCount - Math.max(0, Math.min(storedBlockCount - 1, nextnPredictLayers))
  const embeddingLength = getNum(meta, `${arch}.embedding_length`, 'llama.embedding_length') || 4096
  const headCount = getNum(meta, `${arch}.attention.head_count`, 'llama.attention.head_count') || 32
  const headCountKv = getNum(meta, `${arch}.attention.head_count_kv`, 'llama.attention.head_count_kv') || headCount
  const expertCount = getNum(meta, `${arch}.expert_count`, 'llama.expert_count')
  const expertUsedCount = getNum(meta, `${arch}.expert_used_count`, 'llama.expert_used_count')

  // head dimension for KV: try explicit key_length, then derive from embedding/head_count
  let headDimKv = getNum(meta, `${arch}.attention.key_length`, `${arch}.attention.value_length`)
  if (!headDimKv) headDimKv = Math.floor(embeddingLength / headCount)

  // Check for known architecture overrides
  const override = KNOWN_ARCH_OVERRIDES[arch]
  const fullAttentionInterval = getNum(meta, `${arch}.full_attention_interval`, 'llama.full_attention_interval')
  let kvLayers = blockCount
  if (fullAttentionInterval > 0) {
    // Some hybrid/MoE architectures expose the exact spacing between
    // full-attention blocks. Those are the only layers that need KV cache.
    kvLayers = Math.ceil(blockCount / fullAttentionInterval)
  } else if (override) {
    kvLayers = Math.round(blockCount * override.kvLayersFraction)
  }
  if (override?.headDimKvOverride && !getNum(meta, `${arch}.attention.key_length`, `${arch}.attention.value_length`)) headDimKv = override.headDimKvOverride

  // KV bytes per attention layer per token:
  // K + V = 2 * headCountKv * headDimKv values
  const kvValuesPerLayer = 2 * headCountKv * headDimKv
  const kvBytesPerLayerF16 = kvValuesPerLayer * 2        // 2 bytes per f16
  const kvBytesPerLayerQ8 = Math.round(kvValuesPerLayer * 1.0625)  // q8_0
  // Qwen4 QSA stores both raw and pooled indexer keys, with no V cache.
  // Measured on b12977: 256 key values/layer/token add 340 MiB at 131072.
  const indexerValues = arch === 'qwen4exp' ? 2 * getNum(meta, `${arch}.attention.indexer.key_length`) : 0

  return {
    architecture: arch,
    name,
    contextLength,
    blockCount,
    nextnPredictLayers,
    embeddingLength,
    headCount,
    headCountKv,
    headDimKv,
    expertCount,
    expertUsedCount,
    kvLayers,
    kvBytesPerLayerF16,
    kvBytesPerLayerQ8,
    indexerKvBytesPerLayerF16: indexerValues * 2,
    indexerKvBytesPerLayerQ8: Math.round(indexerValues * 1.0625),
  }
}

// Conservative defaults for when no model file is available
export function defaultArchInfo(family = 'qwen3.8-27b'): ModelArchInfo {
  // Family-specific fallback only; on launch the actual GGUF metadata wins.
  const dense27 = family === 'qwen3.8-27b'
  const dense9 = family === 'qwen3.5-9b'
  const qwen4 = family === 'qwen4-35b-a3b'
  const arch = qwen4 ? 'qwen4exp' : dense27 || dense9 ? 'qwen35' : 'qwen35moe'
  return deriveArchInfo({
    'general.architecture': arch,
    'general.name': qwen4 ? 'Qwen4-35B-A3B' : dense27 ? 'Qwen3.8-27B' : dense9 ? 'Qwen3.5-9B' : 'Legacy Qwen MoE',
    [`${arch}.context_length`]: qwen4 ? 1048576 : 262144,
    [`${arch}.block_count`]: dense27 ? 64 : dense9 ? 32 : 40,
    [`${arch}.embedding_length`]: dense27 ? 5120 : dense9 ? 4096 : 2048,
    [`${arch}.attention.head_count`]: dense27 ? 24 : 16,
    [`${arch}.attention.head_count_kv`]: dense27 || dense9 ? 4 : 2,
    [`${arch}.attention.key_length`]: 256,
    [`${arch}.full_attention_interval`]: 4,
    [`${arch}.expert_count`]: dense27 || dense9 ? 0 : 256,
    [`${arch}.expert_used_count`]: dense27 || dense9 ? 0 : 8,
    ...(qwen4 ? { [`${arch}.attention.indexer.key_length`]: 128 } : {}),
  })
}
