import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export function workspaceFile(workspace: string, name: string): string {
  if (typeof name !== 'string' || !name || name.includes('\0')) throw new Error('Invalid workspace path')
  const root = path.resolve(workspace), target = path.resolve(root, name)
  const inside = (a: string, b: string) => { const rel = path.relative(a, b); return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) }
  let parent = target
  while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent)
  if (!inside(root, target) || !inside(fs.realpathSync(root), fs.realpathSync(parent))) throw new Error('Path is outside workspace: ' + name)
  // Broken links must not become write destinations outside the root.
  try { if (fs.lstatSync(target).isSymbolicLink()) throw new Error('Direct symlink targets are not supported: ' + name) } catch (e: any) { if (e.code !== 'ENOENT') throw e }
  return target
}
export function fingerprint(file: string): { sha256: string; bytes: number } {
  const fd = fs.openSync(file, 'r'), hash = createHash('sha256'), buffer = Buffer.alloc(65536)
  try {
    const before = fs.fstatSync(fd)
    if (!before.isFile()) throw new Error('Expected a regular file')
    let size = 0, count: number
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) { hash.update(buffer.subarray(0, count)); size += count }
    const after = fs.fstatSync(fd)
    if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error('File changed while fingerprinting')
    return { sha256: hash.digest('hex'), bytes: size }
  } finally { fs.closeSync(fd) }
}
export const textHash = (text: string) => createHash('sha256').update(text).digest('hex')
