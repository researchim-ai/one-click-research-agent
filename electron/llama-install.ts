import fs from 'node:fs'
import path from 'node:path'

export interface ActiveInstall { binary: string; tag: string; variant: string }
const marker = (root: string) => path.join(root, '.active-install.json')
export function readActiveInstall(root: string): ActiveInstall | null {
  if (!fs.existsSync(marker(root))) return null
  const active = JSON.parse(fs.readFileSync(marker(root), 'utf8'))
  if (typeof active.binary !== 'string' || typeof active.tag !== 'string' || typeof active.variant !== 'string') throw new Error('Invalid active llama.cpp install')
  const relative = path.relative(root, path.resolve(root, active.binary))
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Active binary is outside install root')
  return active
}
export function findExtractedServer(root: string, name: string): string | null {
  if (fs.existsSync(path.join(root, name))) return path.join(root, name)
  if (!fs.existsSync(root)) return null
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      const bin = path.join(root, entry.name, name)
      if (fs.existsSync(bin)) return bin
    }
  }
  return null
}
export function findInstalledServer(root: string, name: string): string | null {
  const active = readActiveInstall(root)
  if (active) {
    const bin = path.resolve(root, active.binary)
    return fs.existsSync(bin) ? bin : null // Never substitute an older binary for this manifest.
  }
  // Migration from old nested archives: prefer the recorded release, not directory order.
  try {
    const tag = fs.readFileSync(path.join(root, '.release-tag'), 'utf8').trim()
    if (/^b\d+$/.test(tag)) {
      const tagged = path.join(root, `llama-${tag}`, name)
      if (fs.existsSync(tagged)) return tagged
    }
  } catch {}
  return findExtractedServer(root, name)
}
export function activateInstall(root: string, active: ActiveInstall) {
  const bin = path.resolve(root, active.binary)
  if (!fs.existsSync(bin)) throw new Error('Cannot activate missing llama-server')
  // Validate path before publishing a single authoritative pointer/tag/backend record.
  const temp = marker(root) + '.tmp'
  fs.writeFileSync(temp, JSON.stringify(active, null, 2))
  const relative = path.relative(root, bin)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    fs.rmSync(temp); throw new Error('Active binary is outside install root')
  }
  fs.renameSync(temp, marker(root))
}
