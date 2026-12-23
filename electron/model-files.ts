export interface ModelFile { rfilename: string; size?: number; lfs?: { sha256?: string } }
const normalized = (s: string) => s.toLowerCase().replace(/-/g, '_')
export function rawQuantSegment(quant: string): string {
  return quant.replace(/^(?:9B|27|36|4)-/, '')
}
function safePath(value: string) {
  return typeof value === 'string' && value && !value.startsWith('/') && !/[\\\0]/.test(value) && !value.split('/').some(s => s === '..' || s === '.' || !s)
}

/** Resolve a complete GGUF shard set, never MTP/mmproj/another quant or family. */
export function resolveModelFiles(files: readonly ModelFile[], quant: string, familyTag: string): ModelFile[] {
  const raw = normalized(rawQuantSegment(quant))
  const matches = files.filter(f => {
    if (!safePath(f.rfilename) || /(?:^|\/)(?:MTP|Engram|mmproj)(?:\/|[-_])/i.test(f.rfilename)) return false
    const base = f.rfilename.split('/').pop()!
    if (!normalized(base).includes(normalized(familyTag)) || /(?:mmproj|mtp|engram)/i.test(base)) return false
    const stem = base.replace(/(?:-\d{5}-of-\d{5})?\.gguf$/i, '')
    return /\.gguf$/i.test(base) && normalized(stem).endsWith('_' + raw)
  })
  const single = matches.find(f => !/-\d{5}-of-\d{5}\.gguf$/i.test(f.rfilename))
  if (single) return [single]
  if (!matches.length) return []
  const first = matches[0].rfilename.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i)!
  const total = Number(first[3])
  if (total < 1 || total > 1000) return []
  const group = matches.filter(f => f.rfilename.startsWith(first[1] + '-'))
    .sort((a,b) => a.rfilename.localeCompare(b.rfilename))
  if (group.length !== total || group.some((f,i) => !f.rfilename.endsWith(`-${String(i+1).padStart(5,'0')}-of-${String(total).padStart(5,'0')}.gguf`))) return []
  return group
}
