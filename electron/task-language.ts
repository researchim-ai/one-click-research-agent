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
export function validateTaskLanguage(patch: TaskPatch, language: 'ru' | 'en'): string | null {
  if (language !== 'ru') return null
  const fields: Array<[string, string | undefined]> = [ ['title', patch.title], ['reason', patch.reason],
    ...(patch.steps ?? []).map((s, i): [string, string] => [`steps[${i}].title`, s.title]),
    ...(patch.criteria ?? []).map((c, i): [string, string] => [`criteria[${i}].title`, c.title]),
  ]
  const invalid = fields.filter(([, value]) => value && needsRussianPresentation(value)).map(([key]) => key)
  return invalid.length ? `Выбран русский язык. Перепишите пользовательские поля ${invalid.join(', ')} по-русски. Имена файлов, идентификаторы, код и точные проверяемые значения сохраняйте без изменений.` : null
}

/** Inspect presentation prose only; exact literals, code, paths and quoted source text remain untouched. */
export function taskAnswerLanguageIssue(text: string, language: 'ru' | 'en', literals: readonly string[] = [], identifiers: readonly string[] = []): boolean {
  if (language !== 'ru') return false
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
  return prose.split('\n').filter(line => line.trim()).some(line => needsRussianPresentation(line))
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
