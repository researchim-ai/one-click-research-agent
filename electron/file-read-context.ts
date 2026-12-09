/** Keep a contiguous range of read_file output. Head/tail clipping makes a model
 * repeatedly reread an unseen middle without knowing which lines it still lacks.
 * Returns null for other tool formats; never treats a partial line as fully read.
 */
export function truncateFileReadContext(content: string, maxChars: number): string | null {
  if (!/^\[[^\n]+\] \(\d+ lines\) SHA256: [a-f0-9]{64}/.test(content)) return null
  if (content.length <= maxChars) return content
  const lines = content.split('\n'), header = lines[0]
  const observation = [...lines].reverse().find(line => /^\[Runtime observation_id: [^\n]+; tool: read_file\]$/.test(line))
  const footer = observation ? '\n\n' + observation : ''
  const numbered: { number: number; text: string }[] = []
  for (const line of lines.slice(1)) {
    const match = /^\s*(\d+)\|/.exec(line)
    if (!match) { if (numbered.length) break; continue }
    const number = Number(match[1])
    if (numbered.length && number !== numbered.at(-1)!.number + 1) break
    numbered.push({ number, text: line })
  }
  if (!numbered.length) return null
  const hint = (next: number) => `\n[Read truncated. Next unread line: ${next}. Use read_file with the same path, offset=${next}, limit=20; read one file per call. A cut line must be reread.]`
  const reserve = hint(Number.MAX_SAFE_INTEGER).length + footer.length + 1
  let result = header, next = numbered[0].number, kept = 0
  if (header.length + reserve >= maxChars) return null
  for (const line of numbered) {
    if (result.length + line.text.length + 1 + reserve > maxChars) {
      if (!kept) {
        const remaining = maxChars - result.length - reserve - 20
        if (remaining > 0) result += '\n' + line.text.slice(0, remaining) + ' … [line cut]'
      }
      break
    }
    result += '\n' + line.text; kept++; next = line.number + 1
  }
  return result + hint(next) + footer
}
