import fs from 'node:fs/promises'
import path from 'node:path'

export interface ChatAttachment {
  path: string
  size: number
  modifiedAt: number
  reader: 'read_file' | 'parse_document'
}
export interface ChatAttachmentResult {
  requestedPath: string
  attachment?: ChatAttachment
  error?: 'outside_workspace' | 'not_file' | 'unsupported' | 'too_large' | 'unavailable'
}

const binaryExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif', '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.mov', '.zip', '.gz', '.7z', '.rar', '.tar', '.exe', '.dll', '.so', '.dylib', '.wasm', '.bin', '.gguf', '.safetensors', '.db', '.sqlite', '.xls', '.xlsx', '.ppt', '.pptx', '.doc', '.odt', '.ods', '.odp', '.woff', '.woff2', '.ttf'])
const inside = (root: string, target: string) => {
  const relative = path.relative(root, target)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

/** Prepare references, never copy file contents into the conversation or renderer. */
export async function prepareChatAttachments(workspace: string, paths: string[]): Promise<ChatAttachmentResult[]> {
  if (typeof workspace !== 'string' || !workspace || !Array.isArray(paths) || paths.length > 32 || paths.some(p => typeof p !== 'string' || !p || p.length > 4096)) {
    throw new Error('Invalid attachment request')
  }
  const root = await fs.realpath(workspace)
  return Promise.all(paths.map(async requestedPath => {
    try {
      const target = await fs.realpath(path.resolve(workspace, requestedPath))
      if (!inside(root, target)) return { requestedPath, error: 'outside_workspace' as const }
      const stat = await fs.stat(target)
      if (!stat.isFile()) return { requestedPath, error: 'not_file' as const }
      if (stat.size > 32 * 1024 * 1024) return { requestedPath, error: 'too_large' as const }
      const ext = path.extname(target).toLowerCase()
      const reader = ext === '.pdf' || ext === '.docx' ? 'parse_document' : binaryExtensions.has(ext) ? null : 'read_file'
      if (!reader) return { requestedPath, error: 'unsupported' as const }
      // Check access and a bounded encoding sample. Tools recheck at use time.
      const handle = await fs.open(target, 'r')
      try {
        if (reader === 'read_file') {
          const sample = Buffer.alloc(4096)
          const { bytesRead } = await handle.read(sample, 0, sample.length, 0)
          const bytes = sample.subarray(0, bytesRead)
          if (bytes.includes(0)) return { requestedPath, error: 'unsupported' as const }
          try { new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: stat.size > bytesRead }) }
          catch { return { requestedPath, error: 'unsupported' as const } }
        }
      } finally { await handle.close() }
      return { requestedPath, attachment: { path: path.relative(root, target).split(path.sep).join('/'), size: stat.size, modifiedAt: stat.mtimeMs, reader } }
    } catch { return { requestedPath, error: 'unavailable' as const } }
  }))
}
