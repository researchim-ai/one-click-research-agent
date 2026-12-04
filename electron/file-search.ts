import fs from 'node:fs'
import path from 'node:path'
/** Bounded dynamic programming: glob input is never shell code or a RegExp. */
export function matchesFileGlob(pattern: string, value: string): boolean {
  pattern = pattern.replace(/\\/g, '/'); value = value.replace(/\\/g, '/')
  if (!pattern.includes('/')) value = value.split('/').pop()!
  if (process.platform === 'win32') { pattern = pattern.toLowerCase(); value = value.toLowerCase() }
  if (pattern.length > 500 || value.length > 2000) return false
  const memo = new Map<string, boolean>()
  const match = (i: number, j: number): boolean => {
    const key = `${i}:${j}`, cached = memo.get(key); if (cached !== undefined) return cached
    let result: boolean
    if (i === pattern.length) result = j === value.length
    else if (pattern.slice(i, i + 3) === '**/') result = match(i + 3, j) || (j < value.length && match(i, j + 1))
    else if (pattern.slice(i, i + 2) === '**') result = match(i + 2, j) || (j < value.length && match(i, j + 1))
    else if (pattern[i] === '*') result = match(i + 1, j) || (j < value.length && value[j] !== '/' && match(i, j + 1))
    else result = j < value.length && (pattern[i] === '?' ? value[j] !== '/' : pattern[i] === value[j]) && match(i + 1, j + 1)
    memo.set(key, result); return result
  }
  return match(0, 0)
}
export function findFileNames(root: string, workspace: string, pattern: string, ignored: ReadonlySet<string>): string {
  if (!pattern || pattern.length > 500) return 'Error: filename pattern must contain 1–500 characters'
  const matches: string[] = [], stack = [{ target: root, depth: 0 }]
  let visited = 0, limited = false, unreadable = 0
  while (stack.length) {
    if (++visited > 20000 || matches.length >= 200) { limited = true; break }
    const { target, depth } = stack.pop()!
    let stat: fs.Stats
    try { stat = fs.lstatSync(target) } catch { unreadable++; continue }
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      if (depth >= 30) { limited = true; continue }
      let children: fs.Dirent[]
      try { children = fs.readdirSync(target, { withFileTypes: true }) } catch { unreadable++; continue }
      for (const child of children.sort((a,b) => b.name.localeCompare(a.name))) {
        if (ignored.has(child.name) || child.name === '.git' || child.isSymbolicLink()) continue
        stack.push({ target: path.join(target, child.name), depth: depth + 1 })
      }
    } else if (stat.isFile() && matchesFileGlob(pattern, path.relative(root, target))) matches.push(path.relative(workspace, target))
  }
  const note = (limited ? '\nSearch limit reached; narrow the search path or pattern.' : '') + (unreadable ? `\nSkipped ${unreadable} unreadable entries.` : '')
  return (matches.length ? `Found ${matches.length} file(s) matching '${pattern}':\n${matches.join('\n')}` : `No files matching '${pattern}'`) + note
}
