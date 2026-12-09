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
    const body = result.split('\n').filter(line => /^\s*\d+\|.*\S/.test(line)).map(line => line.replace(/^\s*\d+\|/,'')).join('\n')
    if (!body.trim()) return false
    // The observation ID/header changes on every call; only new source content
    // counts. Re-reading the same range cannot keep a broken run alive forever.
    if(this.inspections.size<512)this.inspections.add(resolved+'\0'+createHash('sha256').update(body).digest('hex'))
    return true
  }
  observe(workspace: string, outputDir: string, blockers: string, discovery = ''): boolean {
    if (!blockers) { this.last=''; this.unchanged=0; return false }
    const hash=createHash('sha256').update(blockers).update('\0'+discovery)
    hash.update(JSON.stringify([...this.inspections].sort()))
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
