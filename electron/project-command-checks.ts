import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export interface CommandReceipt {
  command: string; cwd: string
  outputs: Record<string, boolean>
  inputs: Record<string, { before: string; after: string }>
}
export function commandDirectory(workspace: string, value?: string): string {
  const root = fs.realpathSync(workspace), actual = fs.realpathSync(path.resolve(root, value || '.')), rel = path.relative(root, actual)
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('Command directory is outside the workspace')
  return rel.replace(/\\/g,'/') || '.'
}
/** Hash explicit input paths, not timestamps. Limits fail explicitly, never mark
 * an incomplete scan as a successful test. No external process or model is used. */
export function fingerprintCommandInputs(workspace: string, inputs: readonly string[]): string {
  const root = fs.realpathSync(workspace), hash = createHash('sha256')
  let files = 0, bytes = 0
  const record = (value: string) => { hash.update(JSON.stringify(value)); hash.update('\n') }
  const visit = (relative: string, depth: number) => {
    if (depth > 40 || ++files > 10000) throw new Error('Command gate input limit reached; narrow inputs')
    const full = path.resolve(root,relative), rel = path.relative(root, full)
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('Command gate input is outside workspace')
    let stat: fs.Stats
    try { stat = fs.lstatSync(full) } catch (error: any) { if (error.code === 'ENOENT') { record('missing:' + relative); return }; throw error }
    if (stat.isSymbolicLink()) throw new Error('Command gate inputs must use real paths, not symbolic links: '+relative)
    if (stat.isDirectory()) {
      record('directory:'+relative)
      for (const entry of fs.readdirSync(full).sort()) {
        if (['.git','node_modules','.research'].includes(entry)) continue
        visit(path.join(relative,entry),depth+1)
      }
    } else if (stat.isFile()) {
      bytes += stat.size
      if (bytes > 32*1024*1024) throw new Error('Command gate inputs exceed 32 MiB; narrow inputs')
      const content = fs.readFileSync(full)
      if (content.length !== stat.size) throw new Error('Command gate input changed during fingerprinting')
      record('file:'+relative+':'+stat.mode+':'+createHash('sha256').update(content).digest('hex'))
    } else throw new Error('Command gate input must be a regular file or directory')
  }
  for (const input of [...new Set(inputs)].sort()) {
    const relative = path.relative(root,path.resolve(root,input))
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Command gate input is outside workspace')
    let ancestor = root
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      ancestor = path.join(ancestor,segment)
      try { if (fs.lstatSync(ancestor).isSymbolicLink()) throw new Error('Command gate inputs must use real paths, not symbolic links: '+input) }
      catch (error: any) { if (error.code === 'ENOENT') break; throw error }
    }
    visit(input,0)
  }
  return hash.digest('hex')
}
