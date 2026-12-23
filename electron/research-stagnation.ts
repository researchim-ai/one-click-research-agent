import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { resolveResearchDir } from '../research-paths'

export class ResearchStagnationGuard {
  private last = ''
  private unchanged = 0
  private inspections = new Set<string>()
  constructor(private readonly limit=6) {}
  noteInspection(workspace: string, outputDir: string, result: string): boolean {
    const file = result.match(/^\[([^\]\n]+)\]/)?.[1]
    if (!file) return false
    const resolved = path.resolve(workspace,file)
    const fulltext = path.join(resolveResearchDir(workspace,outputDir),'fulltext')
    if (!resolved.startsWith(fulltext+path.sep)) return false
    // Overlapping windows must not reset stagnation simply because their
    // boundaries differ. Keep bounded line digests, never full article text.
    let inspected=false
    for (const line of result.split('\n')) {
      const text=line.match(/^\s*\d+\|(.+)$/)?.[1]?.trim()
      if (!text) continue
      inspected=true
      if (this.inspections.size>=32768) break
      this.inspections.add(createHash('sha256').update(resolved).update('\0').update(text).digest('hex'))
    }
    return inspected
  }
  observe(workspace: string, outputDir: string, blockers: string, discovery = ''): boolean {
    if (!blockers) { this.last=''; this.unchanged=0; return false }
    const hash=createHash('sha256').update(blockers).update('\0'+discovery)
    hash.update(String(this.inspections.size))
    const dir=resolveResearchDir(workspace,outputDir)
    for (const file of ['evidence.jsonl','corpus.jsonl']) {
      try {
        const raw=fs.readFileSync(path.join(dir,file),'utf8')
        try {
          const stable=(value:any):any=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value
          const rows=raw.split('\n').filter(line=>line.trim()).map(line=>{
            const row=JSON.parse(line)
            if(!row||typeof row!=='object'||Array.isArray(row))throw new Error('Invalid row')
            const {createdAt,updatedAt,addedAt,readAt,lastReadAt,...substance}=row
            return JSON.stringify(stable(substance))
          }).sort()
          hash.update(JSON.stringify(rows))
        }catch{hash.update(raw)}
      } catch { hash.update('missing:'+file) }
    }
    const fingerprint=hash.digest('hex')
    if (fingerprint===this.last) this.unchanged++
    else { this.last=fingerprint; this.unchanged=0 }
    return this.unchanged>=this.limit
  }
}
