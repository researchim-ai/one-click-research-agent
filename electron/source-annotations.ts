import { renderPrompt } from './prompts'
import { reportStage } from './report-progress'

export interface SourceMaterial {
  id: string
  title: string
  year?: number
  abstract: string
  excerpt: string
  sections?: string
  evidence: string[]
}

export function validAnnotation(value: string, title: string, ru: boolean): boolean {
  if (value.length < 24 || value === title || /[\p{Script=Han}]{2,}/u.test(value.replace(title,''))) return false
  // Comparative measurements belong with their conditions and citations in
  // the evidence section. Short blurbs frequently lose qualifiers like "up to".
  if (/\d[\d.,]*\s*(?:%|×|[xх]\b|[-– ]?кратн|раз(?:а)?(?!\p{L})|times\b)/iu.test(value)) return false
  return ru ? /[а-яё]{3}/i.test(value) : /[a-z]{3}/i.test(value)
}

function summaryMap(text: string): Record<string, unknown> {
  const start = text.indexOf('{'), end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return {}
  try { return JSON.parse(text.slice(start,end+1)) } catch { return {} }
}

// One retry only for missing or malformed entries. Never pair by array position
// or let a failed batch replace earlier results. Caller has offline excerpts.
export function generateSourceSummaries(
  materials: SourceMaterial[], ru: boolean, budgetMs: number,
  chat: (system:string, user:string, options:{maxTokens:number; timeoutMs:number}) => string,
): Map<string,string> {
  const deadline = Date.now() + budgetMs
  const summaries = new Map<string,string>()
  const system = renderPrompt(ru ? 'report.source_summary.system.ru' : 'report.source_summary.system.en')
  for (const size of [5, 2]) {
    const pending = materials.filter(item => !summaries.has(item.id))
    for (let i=0; i<pending.length; i+=size) {
      const remaining = deadline - Date.now()
      if (remaining < 1000) return summaries
      const batch = pending.slice(i,i+size)
      const last = i+batch.length
      const range = last===i+1 ? String(last) : `${i+1}–${last}`
      reportStage(size===5 ? 'annotations' : 'retry', range, pending.length)
      const user = renderPrompt(ru ? 'report.source_summary.user.ru' : 'report.source_summary.user.en',
        {payload: JSON.stringify(batch)})
      const retry = size === 5 ? '' : ru
        ? '\nСформулируй заново одним предложением на русском языке. Опиши подход без чисел. Используй кириллицу. Нужен JSON с точными ID.'
        : '\nRewrite in a single English sentence per work without measurements. Return JSON with the exact IDs.'
      const out = chat(system,user + retry,{maxTokens:1500,timeoutMs:Math.min(remaining,120000)})
      if (!out) return summaries
      const map = summaryMap(out)
      for (const {id,title} of batch) {
        const value = map[id]
        if (typeof value !== 'string') continue
        const summary = value.replace(/\s+/g,' ').trim()
        if (validAnnotation(summary,title,ru)) summaries.set(id,summary)
      }
    }
  }
  return summaries
}
