// Keep numerical cells associated with the model, header and units. Do not
// guess a grid for malformed spans, nested tables or layout tables.
export function tableMarkdown(table: HTMLTableElement): string | undefined {
  const latex = table.classList.contains('ltx_tabular')
  if (table.querySelector('table, script, style') || table.getAttribute('role') === 'presentation') return
  if (!latex && !table.querySelector('th, thead, caption')) return
  const rows = Array.from(table.rows)
  if (rows.length < 2 || rows.length > 5000) return
  const grid: string[][] = rows.map(()=>[])
  const clean = (s:string) => s.replace(/\s+/gu,' ').trim().replace(/\|/g,'\\|')
  function cellText(cell: HTMLTableCellElement) {
    if (!cell.querySelector('br, a[href]')) return clean(cell.textContent ?? '')
    const copy = cell.cloneNode(true) as HTMLTableCellElement
    for (const br of copy.querySelectorAll('br')) br.replaceWith(' ')
    for (const link of copy.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      if (!/^https?:/i.test(link.href) || link.getAttribute('href')?.startsWith('#')) continue
      link.replaceWith('['+(link.textContent || link.href).replace(/[\[\]]/g,'')+']('+link.href.replace(/\)/g,'%29')+')')
    }
    return clean(copy.textContent ?? '')
  }
  let width = 0, bytes = 0
  for (const [i,row] of rows.entries()) {
    let col = 0
    for (const cell of row.cells) {
      while (grid[i][col] !== undefined) col++
      const end = col + cell.colSpan
      if (end > 128 || !cell.rowSpan || i + cell.rowSpan > rows.length ||
          rows[i+cell.rowSpan-1].parentElement !== row.parentElement) return
      const value = cellText(cell)
      bytes += (value.length + 3) * cell.colSpan * cell.rowSpan
      if (bytes > 1_000_000) return
      for (let r=i; r<i+cell.rowSpan; r++) {
        for (let c=col; c<end; c++) {
          if (grid[r][c] !== undefined) return
          // Repeat row labels, but never duplicate a merged numeric result.
          grid[r][c] = (r===i && c===col) || cell.tagName==='TH' ||
            (c===0 && cell.colSpan===1 && /\p{L}/u.test(value)) ? value : ''
        }
      }
      col = end
    }
    width = Math.max(width,col)
  }
  if (width<2 || grid.some(row=>row.length!==width || Object.keys(row).length!==width)) return
  const line = (values:string[]) => '| '+values.join(' | ')+' |'
  const modelColumn = /^(model|модель)$/i.test(grid[0][0])
  const latexHeader = latex && grid[0].some(label=>metric(label)) && !grid[0].some(label=>/^\d+(?:[.,]\d+)?%?$/.test(label))
  let headers = table.tHead?.rows.length || (latexHeader || Array.from(rows[0].cells).every(c=>c.tagName==='TH') ? 1 : 0)
  // Some LaTeXML exports place the full-precision baseline in thead.
  // Stop before numeric measurements instead of folding them into every label.
  if (latex && headers>1) {
    const baseline = grid.slice(0,headers).findIndex((row,index)=>index>0 &&
      row.filter(cell=>/^[-+]?\d+[.,]\d+%?$/.test(cell)).length >= Math.max(2,Math.floor(width/2)))
    if (baseline>0) headers=baseline
  }
  // LaTeXML multirow output can contain empty td elements instead of rowspan.
  // Limit carry-forward to explicit model groups with repeated method sequences.
  if (latex && headers===1 && modelColumn && /^method$/i.test(grid[0][1])) {
    const starts = grid.flatMap((row,i)=>i && row[0] ? [i] : [])
    const size = starts[1]-starts[0]
    if (starts[0]===1 && size>1 && starts.every((start,i)=>
      (starts[i+1] ?? grid.length)-start===size &&
      grid.slice(start,start+size).every((row,j)=>row[1] && row[1]===grid[1+j][1])
    )) {
      for (const start of starts) for (let j=1; j<size; j++) grid[start+j][0]=grid[start][0]
    }
  }
  const lines = grid.slice(headers).map(line)
  if (headers) {
    const labels = grid[0].map((_,i)=>[...new Set(grid.slice(0,headers).map(r=>r[i]).filter(Boolean))].join(' / '))
    lines.unshift(line(labels),line(labels.map(()=>'---')))
  }
  if (table.caption) lines.unshift(clean(table.caption.textContent ?? ''),'')
  return '\n\n'+lines.join('\n')+'\n\n'
}

// Only flag an explicit number/metric binding in a quoted table row. Equal
// numbers in different columns, unlabelled PDF text and prose are ambiguous.
function metric(label: string) {
  const names = [
    [/\bppl\b|perplexity|перплекси/i, 'perplexity'],
    [/latency|задержк|\b(?:m?s|sec)\s*\/\s*tok|м?с\s*\/\s*ток/i, 'latency'],
    [/throughput|пропускн\S*\s+способност|tok(?:ens?)?\s*\/\s*s|токен\S*\s*\/\s*с/i, 'throughput'],
    [/accuracy|точност/i, 'accuracy'],
  ] as const
  const hits = names.filter(([re]) => re.test(label))
  return hits.length === 1 ? hits[0][1] : undefined
}

export function tableMeasurementIssue(claim: string, quote: string, texts: string[]): string | undefined {
  if (!claim || !quote.includes('|')) return
  const bindings: string[][] = [...claim.matchAll(/(perplexity|\bppl\b|перплекси[а-я]+|latency|задержк[а-я]+|throughput|accuracy|точност[а-я]*)\s*(?:(?:is|was|of|равна|составила)\s+|[:=—]\s*)?(\d+(?:[.,]\d+)?)(?![\d\p{L}]|[.,]\d)/giu)]
  for (const m of claim.matchAll(/(\d+(?:[.,]\d+)?)\s*((?:m?s|sec)\s*\/\s*token|tok(?:ens?)?\s*\/\s*s|токен[а-я]*\s*\/\s*с|м?с\s*\/\s*токен)/giu)) {
    bindings.push([m[0],m[2],m[1]])
  }
  if (!bindings.length) return
  const normalize = (s:string) => s.replace(/\s+/g,' ').trim()
  const cells = (line:string) => line.slice(1,-1).split('|').map(v=>v.trim())
  const snippet = normalize(quote)
  const sizes = (s:string) => [...s.matchAll(/\b(\d+(?:[.,]\d+)?)\s*B\b/gi)].map(m=>m[1])
  const claimed = sizes(claim)
  for (const [,label,value] of bindings.slice(0,16)) {
    const expected = metric(label)
    const observed = new Set<string>()
    const models = new Set<string>()
    for (const text of texts) {
      if (!text.includes('|')) continue
      let previous: string[] = [], headers: string[] = []
      for (const raw of text.split('\n')) {
        const line = raw.trim()
        if (!line.startsWith('|') || !line.endsWith('|') || line.includes('\\|')) {
          previous = headers = []
          continue
        }
        const row = cells(line)
        if (row.every(s=>/^:?-{3,}:?$/.test(s))) headers = previous
        else if (headers.length === row.length && (normalize(line).includes(snippet) || snippet.includes(normalize(line)))) {
          row.forEach((v,i)=>{
            if (v.replace(',','.') !== value.replace(',','.')) return
            observed.add(metric(headers[i]) ?? 'unknown')
            const sizesInRow = sizes(row[headers.findIndex(h=>/^(model|модель)$/i.test(h))] ?? '')
            models.add(sizesInRow.length===1 ? sizesInRow[0] : 'unknown')
          })
        }
        previous = row
      }
    }
    if (claimed.length===1 && models.size===1 && !models.has('unknown') && !models.has(claimed[0]))
      return `Quoted table reports ${value} for ${[...models][0]}B, not ${claimed[0]}B. Check the model column.`
    if (expected && observed.size === 1 && !observed.has('unknown') && !observed.has(expected))
      return `Quoted table reports ${value} as ${[...observed][0]}, not ${expected}. Re-read the header, row label and units.`
  }
}
