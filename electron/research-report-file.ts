import fs from 'node:fs'
import path from 'node:path'

// Read-only presentation for the library and dashboard. Only the engine's
// isResearchReportReady can authorize task completion.
export function researchReportFile(dir: string) {
  function artifact(name: string) {
    const file = path.join(dir,name)
    try {
      const stat = fs.lstatSync(file)
      if (stat.isFile() && stat.size > 0) return {reportPath:file,reportSize:stat.size,reportMtime:stat.mtimeMs}
    } catch {}
  }
  const final = artifact('report.md')
  const partial = artifact('partial-report.md')
  const search = artifact('search-report.md')
  let blockers = 0, checked = false
  try {
    const {results} = JSON.parse(fs.readFileSync(path.join(dir,'quality-gates.json'),'utf8'))
    if (Array.isArray(results) && results.length) {
      blockers = results.filter(r => r?.passed !== true).length
      checked = blockers === 0
    }
  } catch {}
  const verifiedAt = artifact('quality-gates.json')?.reportMtime ?? 0
  const reportReady = !!final && checked && (!partial || final.reportMtime >= partial.reportMtime)
    && [final,artifact('corpus.jsonl'),artifact('plan.md'),artifact('evidence.jsonl')].every(f=>!f || f.reportMtime <= verifiedAt)
  // Bibliography-only recovery is useful even without reviewed findings.
  // Never present it as a checked report or displace a reviewed draft.
  const file = reportReady ? final : partial ?? search ?? final
  return {
    reportPath:file?.reportPath ?? path.join(dir,'report.md'),
    reportSize:file?.reportSize ?? 0, reportMtime:file?.reportMtime ?? 0,
    hasReport:!!file, reportReady, partialReport:!!file && !reportReady, blockers,
  }
}
