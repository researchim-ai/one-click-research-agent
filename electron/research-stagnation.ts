import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export class ResearchStagnationGuard {
  private last = ''
  private unchanged = 0
  constructor(private readonly limit=6) {}
  observe(workspace: string, outputDir: string, blockers: string): boolean {
    if (!blockers) { this.last=''; this.unchanged=0; return false }
    const hash=createHash('sha256').update(blockers)
    for (const file of ['evidence.jsonl','corpus.jsonl']) {
      try { hash.update(fs.readFileSync(path.join(workspace,outputDir,file))) } catch { hash.update('missing:'+file) }
    }
    const fingerprint=hash.digest('hex')
    if (fingerprint===this.last) this.unchanged++
    else { this.last=fingerprint; this.unchanged=0 }
    return this.unchanged>=this.limit
  }
}
