import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

/** Windows sharing violations can be transient (indexers/antivirus). Never unlink
 * the destination or fall back to copying: a failed replacement must keep old data.
 */
export function replaceFileSync(source: string, destination: string, platform: NodeJS.Platform = process.platform): void {
  withSharingRetry(() => fs.renameSync(source, destination), platform)
}

/** Only for staging files or leases whose ownership has already been established. */
export function removeOwnedFileSync(file: string, platform: NodeJS.Platform = process.platform): void {
  withSharingRetry(() => {
    try { fs.unlinkSync(file) } catch (error: any) { if (error?.code !== 'ENOENT') throw error }
  }, platform)
}

function withSharingRetry(operation: () => void, platform: NodeJS.Platform): void {
  for (let attempt = 0; ; attempt++) {
    try { operation(); return }
    catch (error: any) {
      if (platform !== 'win32' || attempt >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt)
    }
  }
}

/** Same-directory replace: readers see the old or the complete new file, never half JSON.
 * fsync covers the payload; directory fsync is best effort on platforms that support it.
 * This is a single-file commit, not a transaction across research artifacts.
 */
export function writeFileAtomic(file: string, contents: string): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const temporary = path.join(dir, `.${path.basename(file)}.${randomUUID()}.tmp`)
  let descriptor: number | undefined
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600)
    fs.writeFileSync(descriptor, contents, 'utf8')
    fs.fsyncSync(descriptor)
    fs.closeSync(descriptor)
    descriptor = undefined
    replaceFileSync(temporary, file)
    let directory: number | undefined
    try { directory = fs.openSync(dir, 'r'); fs.fsyncSync(directory) } catch {
      // Windows and some network filesystems do not support syncing a directory.
    } finally { if (directory !== undefined) fs.closeSync(directory) }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor)
    removeOwnedFileSync(temporary)
  }
}
