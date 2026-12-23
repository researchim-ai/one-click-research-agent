import type { TaskPatch, TaskObservation } from './task-state'

/** Detect obvious prose in the wrong language, while preserving paths, identifiers and technical names.
 * This is a conservative guard, not a general language classifier or a translator. */
export function needsRussianPresentation(text: string): boolean {
  if (/[\u0400-\u04ff]/u.test(text)) return false
  const prose = text.replace(/`[^`]*`/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\b[\w/\\.-]+\.[a-zA-Z0-9]{1,12}\b/g, '')
    .replace(/\b[a-zA-Z]+_[a-zA-Z_]+\b/g, '')
    .replace(/\b(?:JSON|CSV|PDF|DOCX|SHA-?256|GPU|CPU|VRAM|RAM|LLM|API|CLI|UI|SQL|HTML|CSS|JS|TS|Python|Windows|Linux|macOS|Qwen|DFlash|BM25|RAG|MCP|HTTP|HTTPS)\b/gi, '')
  return /[a-zA-Z]{2,}/.test(prose)
}
export function experimentLanguageIssue(args: Record<string,unknown>, language: 'ru'|'en') {
  if (language !== 'ru') return null
  const invalid = ['hypothesis','method','success_criterion','conclusion'].filter(key=>{
    const value=args[key]
    if (typeof value !== 'string') return false
    // A numeric threshold or comparison of two metric identifiers is code.
    if (key==='success_criterion') {
      const comparison=/^[a-z_]\w*(?:\.\w+)*\s*(?:>=?|<=?|={1,3}|!=|≥|≤)\s*(?:[a-z_]\w*(?:\.\w+)*|-?\d+(?:[.,]\d+)?%?)$/i
      const parts=value.trim().match(/^([^()]+?)(?:\s*\(([^()]+)\))?$/)
      if (parts && parts.slice(1).every(part=>!part || comparison.test(part.trim()))) return false
    }
    return needsRussianPresentation(value)
  })
  return invalid.length ? 'Запишите по-русски поля эксперимента '+invalid.join(', ')+'. Сохраните формулы и идентификаторы.' : null
}

export function validateTaskLanguage(patch: TaskPatch, language: 'ru' | 'en'): string | null {
  if (language !== 'ru') return null
  const fields: Array<[string, string | undefined]> = [ ['title', patch.title], ['reason', patch.reason],
    ...(patch.steps ?? []).map((s, i): [string, string] => [`steps[${i}].title`, s.title]),
    ...(patch.criteria ?? []).map((c, i): [string, string] => [`criteria[${i}].title`, c.title]),
  ]
  const invalid = fields.filter(([, value]) => value && needsRussianPresentation(value)).map(([key]) => key)
  return invalid.length ? `Выбран русский язык. Перепишите пользовательские поля ${invalid.join(', ')} по-русски. Имена файлов, идентификаторы, код и точные проверяемые значения сохраняйте без изменений.` : null
}

// A valid JSON response is a machine-readable payload, including true/false/null.
function structuredAnswer(text: string) {
  if (!/^\s*[\[{]/.test(text)) return false
  try { JSON.parse(text); return true } catch { return false }
}

/** Localize known status labels in prose without rewriting code, quotations,
 * links or required literal payloads. This is not a general translation pass. */
export function localizeTaskStatusWords(text: string, language: 'ru' | 'en', literals: readonly string[] = []): string {
  if (language !== 'ru' || structuredAnswer(text)) return text
  const statusPattern = /\b(?:watched inputs unchanged|verification complete|task complete|exit code|exit status|passed|failed|completed|successfully|successful|pending)\b/gi
  const protectedPattern = /```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\([^\)\n]*\)|https?:\/\/[^\s)]+|"[^"\n]*"|'[^'\n]*'|«[^»]*»|^[ \t]*>.*$/gm
  // Translating a few labels must not make an otherwise English answer appear Russian.
  if (taskAnswerLanguageIssue(text.replace(protectedPattern,'').replace(statusPattern,''), language, literals)) return text
  const protectedRanges = [...text.matchAll(protectedPattern)].map(m => [m.index!,m.index!+m[0].length])
  for (const literal of literals.filter(Boolean)) {
    let index = text.indexOf(literal)
    while (index >= 0) { protectedRanges.push([index,index+literal.length]); index=text.indexOf(literal,index+literal.length) }
  }
  const labels: Record<string,string> = {passed:'пройдено',failed:'не пройдено',completed:'завершено',successfully:'успешно',successful:'успешный',pending:'ожидает выполнения','verification complete':'проверка завершена','task complete':'задача завершена','exit code':'код завершения','exit status':'код завершения','watched inputs unchanged':'входные файлы не изменились'}
  return text.replace(statusPattern,(word,offset:number) =>
    protectedRanges.some(([start,end]) => offset < end && offset+word.length > start) ? word : labels[word.toLowerCase()])
}

/** Fix capitalization of required answer literals only where the model already
 * wrote the same text in prose. Never change code, source quotes or URLs. */
export function alignRequiredAnswerCase(text: string, literals: readonly string[]): string {
  if (structuredAnswer(text)) return text
  for (const literal of literals.filter(Boolean)) {
    if (text.includes(literal)) continue
    const ranges=[...text.matchAll(/```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\([^\)\n]*\)|https?:\/\/[^\s)]+|"[^"\n]*"|'[^'\n]*'|«[^»]*»|^[ \t]*>.*$/gm)].map(m=>[m.index!,m.index!+m[0].length])
    const escaped=literal.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
    text=text.replace(new RegExp(escaped,'gi'),(match,offset:number)=>ranges.some(([start,end])=>offset<end&&offset+match.length>start)?match:literal)
  }
  return text
}

// A bibliography can contain English sentences. Only protect standalone list
// entries actually present in the selected corpus, including shortened titles.
export function citedTitleLiterals(text: string, titles: readonly string[]): string[] {
  if (!titles.length) return []
  const found = new Set<string>()
  for (const line of text.split('\n')) {
    const item = line.trim().match(/^(?:[-*+]|\d+[.)])\s+(.+)$/)?.[1]?.replace(/^\*\*(.+)\*\*$/, '$1')
    if (!item || item.length < 12) continue
    if (titles.some(title => title === item || title.startsWith(item+' ') || title.startsWith(item+':'))) found.add(item)
  }
  return [...found]
}

/** Inspect presentation prose only; exact literals, code, paths and quoted source text remain untouched. */
export function taskAnswerLanguageIssue(text: string, language: 'ru' | 'en', literals: readonly string[] = [], identifiers: readonly string[] = []): boolean {
  if (language !== 'ru' || structuredAnswer(text)) return false
  // A standalone identifier is data. Rewriting it can corrupt exact tool results.
  if (/^(?=.*[a-zA-Z])(?=.*[0-9])[a-zA-Z0-9_-]+$/.test(text.trim())) return false
  let prose = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '').replace(/^\s*>.*$/gm, '')
    .replace(/\[[^\]]+\]\([^)]+\)/g, '')
    .replace(/"[^"\n]*"|'[^'\n]*'|«[^»]*»/g, '')
  for (const literal of literals.filter(Boolean).sort((a,b) => b.length-a.length)) prose = prose.split(literal).join('')
  for (const identifier of identifiers) {
    const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // Exempt an observed JSON key only in label position, never ordinary prose.
    prose = prose.replace(new RegExp('(^|\\n)\\s*(?:[-*+]\\s+|\\d+\\.\\s+)?(?:\\*\\*)?' + escaped + '(?:\\*\\*)?\\s*[:=]', 'g'), '$1')
  }
  if (/\b(?:passed|failed|completed|successfully|successful|pending|verification complete|task complete)\b/i.test(prose)) return true
  if (!/[\u0400-\u04ff]/u.test(prose)) return needsRussianPresentation(prose)
  // In otherwise Russian text, Latin-only headings, model names, metrics and
  // table labels are not enough evidence of a wrong-language answer. Look for
  // actual English clauses instead of rejecting any line with Latin letters.
  return prose.split('\n').some(line => {
    if (!line.trim() || /[\u0400-\u04ff]/u.test(line) || /^\s*#{1,6}\s/.test(line) || !needsRussianPresentation(line)) return false
    const words = line.match(/[a-zA-Z]+/g) ?? []
    const functionWords = line.match(/\b(?:the|this|that|these|those|is|are|was|were|has|have|had|will|would|should|could|can|must|with|without|from|into|and|but|your|you|we|our|it|its|not|for|to|of|all|here|please)\b/gi) ?? []
    const predicate = /\b(?:is|are|was|were|will|would|should|could|must|has|have)\b/i.test(line)
    return words.length >= 4 && functionWords.length >= 2 || words.length >= 3 && functionWords.length >= 1 && (predicate || /[.!?]\s*$/.test(line))
  })
}

/** Identifiers are collected only from successful file reads, not model assertions. */
export function observedJsonFieldNames(observations: readonly TaskObservation[]): string[] {
  const names = new Set<string>()
  for (const observation of observations) {
    if (!observation.ok || observation.tool !== 'read_file') continue
    for (const match of observation.excerpt.matchAll(/"((?:\\.|[^"\\]){1,100})"\s*:/g)) {
      try { names.add(JSON.parse('"' + match[1] + '"')) } catch {}
      if (names.size >= 128) return [...names]
    }
  }
  return [...names]
}

/** Localization must not change exact payloads or measured numbers. Conservative:
 * if a rewrite cannot retain these, keep the original answer instead. */
export function preservesAnswerPayload(original: string, candidate: string, literals: readonly string[] = []): boolean {
  const payloads = [...original.matchAll(/```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\([^\)\n]*\)|https?:\/\/[^\s)]+|"[^"\n]*"|'[^'\n]*'|«[^»]*»/g)].map(match=>match[0])
  for (const match of original.matchAll(/\b[A-Za-z][\w]*(?:[-./][\w]+)*\b/g)) if (/\d|_|[\/]|\.[a-zA-Z]{1,8}$/.test(match[0]) || /^[A-Z]{2,}$/.test(match[0])) payloads.push(match[0])
  for (const literal of literals.filter(Boolean)) if (original.includes(literal)) payloads.push(literal)
  for (const payload of new Set(payloads)) if (!candidate.includes(payload)) return false
  const numbers = (text: string) => text.match(/(?<![\p{L}\p{N}_])\d+(?:[.,]\d+)*%?(?![\p{L}\p{N}_])/gu) ?? []
  const counts = new Map<string,number>()
  for (const value of numbers(candidate)) counts.set(value,(counts.get(value)??0)+1)
  for (const value of numbers(original)) { const count=counts.get(value)??0; if(!count)return false; counts.set(value,count-1) }
  return true
}

/** Only explicit machine-output contracts activate JSON normalization. */
export function wantsJsonAnswer(request: string): boolean {
  return /(?:только|исключительно|строго|only|strictly)\s+(?:в\s+формате\s+|valid\s+)?json\b|\bjson\s+only\b/iu.test(request)
}

/** A leading + is not valid on a JSON number. Do not touch quoted literals,
 * exponent signs or malformed prose. Keep the original unless all of it parses. */
export function normalizeJsonAnswer(text: string): string {
  const raw = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1')
  if (structuredAnswer(raw)) return raw
  if (!/^[\[{]/.test(raw)) return text
  const corrected = raw.replace(/"(?:\\.|[^"\\])*"|([:,\[]\s*)\+(?=\d)/g,
    (match, prefix) => prefix ?? match)
  return structuredAnswer(corrected) ? corrected : text
}

/** Request a single correction for an unambiguous numeric ordering contract.
 * The engine never reorders or coerces the model's data itself. */
export function jsonOrderIssue(request: string, text: string): string | undefined {
  const orders = [...request.matchAll(/по\s+(убыванию|возрастанию)\s+[`"']?([\w-]+)|(?:sort(?:ed)?\s+)?by\s+[`"']?([\w-]+)[`"']?\s+(asc(?:ending)?|desc(?:ending)?)\b/gi)]
  if (orders.length !== 1 || !wantsJsonAnswer(request)) return
  const [,ru,ruKey,enKey,en] = orders[0]
  const field = ruKey || enKey
  const descending = /^(убыванию|desc)/i.test(ru || en)
  let data
  try { data = JSON.parse(text) } catch { return }
  const lists = Array.isArray(data) ? [data] : Object.values(data ?? {}).filter(Array.isArray)
  if (lists.length !== 1 || lists[0].length < 2) return
  const values = lists[0].map((row: any) => row?.[field])
  if (!values.every(Number.isFinite)) return
  if (values.some((v:number,i:number)=>i>0 && (descending ? values[i-1]<v : values[i-1]>v)))
    return 'Sort the records by '+field+(descending?' descending (largest first).':' ascending (smallest first).')
}
