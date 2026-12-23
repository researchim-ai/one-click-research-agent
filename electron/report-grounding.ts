/** Keep complete claims and give every plan section a turn before taking more from one. */
export function synthesisEvidence<T>(
  groups: T[][],
  format: (row: T) => string,
  maxChars = 8000,
): string {
  const queues = groups.map((g) => [...g]),
    selected: string[] = [];
  let used = 0;
  while (queues.some((g) => g.length)) {
    for (const queue of queues) {
      if (!queue.length) continue;
      const line = format(queue.shift()!);
      if (used + line.length + 1 > maxChars) continue;
      selected.push(line);
      used += line.length + 1;
    }
  }
  const total = groups.reduce((n, g) => n + g.length, 0);
  return `Evidence scope: ${selected.length} of ${total} supplied claims fit this synthesis. A subset cannot establish exhaustive coverage or absence of other findings.\n\n${selected.join("\n")}`;
}

/** Fail closed on invented links or uncited takeaways; this is not an entailment check. */
export function hasGroundedSynthesisCitations(
  tldr: string[],
  conclusion: string,
  evidence: string,
): boolean {
  const links = (text: string) =>
    text.match(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g) ?? [];
  const allowed = new Set(links(evidence));
  if (!allowed.size || !tldr.length) return false;
  // A known link elsewhere must not hide an unresolved/invented source ID.
  if (
    [...tldr, conclusion].some((text) =>
      /\[[^\]\n]*\b[a-f0-9]{10}\b[^\]\n]*\](?!\()/i.test(text)
      || /\[C-[^\]\n]+\](?!\()/i.test(text),
    )
  )
    return false;
  if (!tldr.every((text) => links(text).some((link) => allowed.has(link))))
    return false;
  if (conclusion && !links(conclusion).some((link) => allowed.has(link)))
    return false;
  return [...tldr, conclusion].every((text) =>
    links(text).every((link) => allowed.has(link)),
  );
}

/** Restore only unambiguous IDs/URLs from the evidence supplied to this call.
 * No URL guessing, registry widening or conversion of bare claim IDs into sources.
 */
export function restoreSynthesisCitationLinks(
  text: string,
  evidence: string,
): string {
  const byId = new Map<string, Set<string>>();
  const byUrl = new Map<string, Set<string>>();
  for (const match of evidence.matchAll(
    /\[([a-f0-9]{10})\]\((https?:\/\/[^\s)]+)\)/g,
  )) {
    const links = byId.get(match[1]) ?? new Set<string>();
    links.add(match[0]);
    byId.set(match[1], links);
    const urlLinks = byUrl.get(match[2]) ?? new Set<string>();
    urlLinks.add(match[0]);
    byUrl.set(match[2], urlLinks);
  }
  // A correct explicit URL may have a descriptive or claim-ID display label.
  // Canonicalize it only when that exact URL identifies one supplied source.
  // An invented source ID must not be hidden by this display-label repair.
  const labeled = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (original, label: string, url: string) => {
    if (/\b[a-f0-9]{10}\b/i.test(label)) return original;
    const links = byUrl.get(url);
    return links?.size === 1 ? [...links][0] : original;
  });
  // Qwen can group several sources in one bracket. Resolve the whole
  // group or leave it intact for the validator to reject.
  return labeled.replace(/\[\s*([a-f0-9]{10}(?:\s*[,;]\s*[a-f0-9]{10})*)\s*\](?!\()/g, (original, group: string) => {
    const sources = group.split(/\s*[,;]\s*/).map(id => byId.get(id));
    if (sources.some(links => links?.size !== 1)) return original;
    return sources.map(links => [...links!][0]).join(", ");
  });
}

// Keep a multiplier or a range tied to a single cited evidence row. Separate
// measurements on different hardware cannot justify an invented range.
function checkMultipliers(text: string, evidence: string) {
  const links = text.match(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g) ?? []
  const factors = (s: string) => {
    const plain = s.replace(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g, "")
    return [...plain.matchAll(/(\d+(?:[.,]\d+)?)(?:\s*[-–—]\s*(\d+(?:[.,]\d+)?))?\s*(?:×|[xх](?![\p{L}\d])|(?:раз(?:а)?|times)(?!\p{L}))/giu)]
      .map(m => [m[1],m[2]].filter(Boolean).join("-").replace(/,/g, "."))
  }
  const cited = evidence.split("\n").filter(row => links.some(link => row.includes(link)))
  const supported = new Set(cited.flatMap(factors))
  for (const factor of factors(text)) {
    if (!supported.has(factor)) throw new Error("Unsupported multiplier or range: " + factor)
  }
  // Check standalone percentages against the cited rows only. Intervals
  // are validated separately below, including both endpoints as a pair.
  const percentages = (s:string) => {
    const plain = s.replace(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g, "")
    return [...plain.matchAll(/(?<![\d.,])(\d+(?:[.,]\d+)?)\s*%/gu)].map(m=>Number(m[1].replace(',','.')))
  }
  // Decimal and percentage intervals also need a single source interval.
  // Never infer an envelope from results on different datasets or models.
  const ranges = (s:string) => {
    const plain = s.replace(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g, "")
    return [...plain.matchAll(/(?<![\p{L}\d.,])(\d+(?:[.,]\d+)?)\s*(%?)\s*[-–—]\s*(\d+(?:[.,]\d+)?)(?!\d|[.,]\d)\s*(%?)/gu)]
      .filter(m=>m[2] || m[4] || /[.,]/.test(m[1]+m[3]))
      .map(m=>(m[1]+"-"+m[3]+(m[2]||m[4])).replace(/,/g,"."))
  }
  const intervals = new Set(cited.flatMap(ranges))
  for (const range of ranges(text)) {
    if (!intervals.has(range)) throw new Error("Unsupported numeric range: "+range)
  }
  const observed = new Set(cited.flatMap(percentages))
  for (const value of percentages(text)) {
    if (!observed.has(value)) throw new Error("Unsupported percentage: "+value+"%")
  }
}

// Reject a model-invented word that changes scripts mid-token. Do not
// transliterate sources, alter citations or reject a separate foreign name.
function corruptedWord(text:string, evidence:string) {
  const words=text.match(/[\p{Script=Cyrillic}\p{Script=Han}]+/gu) ?? []
  return words.some(w=>/\p{Script=Cyrillic}/u.test(w) && /\p{Script=Han}/u.test(w) && !evidence.includes(w))
}

export function parseGroundedSynthesis(
  response: string,
  evidence: string,
): { tldr: string[]; conclusion: string; comparisons?: unknown[] } {
  const start = response.indexOf("{"),
    end = response.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Missing synthesis JSON");
  const obj = JSON.parse(response.slice(start, end + 1));
  const tldr = Array.isArray(obj?.tldr)
    ? obj.tldr
        .filter((x: unknown) => typeof x === "string")
        .map((x: string) =>
          restoreSynthesisCitationLinks(
            x.replace(/\s+/g, " ").trim(),
            evidence,
          ),
        )
        .filter(Boolean)
        .slice(0, 6)
    : [];
  const conclusion =
    typeof obj?.conclusion === "string"
      ? restoreSynthesisCitationLinks(obj.conclusion.trim(), evidence)
      : "";
  if (!conclusion || !hasGroundedSynthesisCitations(tldr, conclusion, evidence))
    throw new Error("Missing, renamed or unknown source citations");
  for (const item of [...tldr, conclusion]) {
    if (corruptedWord(item,evidence)) throw new Error('Rewrite mixed-script words in the report language')
    checkMultipliers(item, evidence)
  }
  return { tldr, conclusion, ...(Array.isArray(obj.comparisons) ? {comparisons:obj.comparisons} : {}) };
}

// Prefer qualitative explanations. Accept explicit percentages and bit depths
// only when the same unit occurs in this pair. Never mine digits from URLs,
// model names, or other studies. Reject derived ranges and unlabelled values.
function groundedReason(reason: string, observations: string) {
  if (!/\d/.test(reason)) return true
  if (/\d\s*%?\s*[-–—]\s*\d/.test(reason)) return false
  const units = /(?<![\p{L}\d.,])(\d+(?:[.,]\d+)?)\s*(%|[- ]?(?:bits?|бит[а-я]*)(?!\p{L}))/giu
  const key = (n:string,u:string) => n.replace(',','.')+(u==='%'?'%':'bit')
  const known = new Set([...observations.matchAll(units)].map(m=>key(m[1],m[2])))
  const remainder = reason.replace(/(\d+) (и|and) (?=\d+[- ]?(?:бит|bit))/giu,'$1 bit $2 ')
    .replace(units,(full,n,u)=>known.has(key(n,u))?'':full)
  return !/\d/.test(remainder)
}

// Resolve only single-source observations actually supplied to this inference.
// The model selects a pair and explains it. Values and links come from the ledger.
export function comparisonBlock(input: unknown, evidence: string, ru: boolean, distinctWorks?: (a:string,b:string)=>boolean): string[] {
  if (!Array.isArray(input)) return []
  const claims = new Map<string, {text:string; claim:string; source:string; url:string}>()
  for (const line of evidence.split('\n')) {
    const m = line.match(/^\[[^\]]+\] \[(C-[\w-]+)\] (.+) \[([a-f0-9]{10})\]\((https?:\/\/[^\s)]+)\)$/)
    if (!m || /\]\(|https?:\/\//i.test(m[2])) continue
    claims.set(m[1], {claim:m[2], text: m[2]+' ['+m[3]+']('+m[4]+')', source:m[3], url:m[4].split('#')[0]})
  }
  const lines: string[] = []
  const seen = new Set<string>()
  for (const pair of input.slice(0,12)) {
    const a=claims.get(pair?.left), b=claims.get(pair?.right)
    if (!a || !b || a.source===b.source || a.url===b.url || distinctWorks?.(a.source,b.source)===false) continue
    const key=[a.source,b.source].sort().join('/')
    const reason=typeof pair.reason==='string' ? pair.reason.replace(/\s+/g,' ').trim() : ''
    if (seen.has(key) || reason.length<12 || reason.length>480 || /[<>\[\]`]|https?:|www\./i.test(reason)) continue
    if (corruptedWord(reason,evidence) || !groundedReason(reason, a.claim+'\n'+b.claim)) continue
    const label=pair.relation==='different_settings' ? (ru?'Разные условия':'Different settings')
      : pair.relation==='divergent' ? (ru?'Возможное расхождение':'Possible disagreement')
      : pair.relation==='consistent' ? (ru?'Сходные результаты':'Consistent findings') : ''
    if (!label) continue
    lines.push('**'+label+'**. '+reason, '', '- '+a.text, '- '+b.text, '')
    seen.add(key)
    if (seen.size===3) break
  }
  return lines.length ? [ru?'## Сопоставление результатов':'## Comparing results','',...lines] : []
}

// A reviewer can narrow a takeaway using its own sources or answer a plan
// question using that question's rows. It cannot introduce new references.
export function reviewSynthesis(
  draft: { tldr:string[]; conclusion:string }, evidence:string, response:string,
) {
  const tldr = [...draft.tldr]
  let conclusion = draft.conclusion
  const answers = new Map<string,string>()
  const rows = evidence.split('\n').filter(line => /^\[Q\d+\] \[C-/.test(line))
  let review: unknown
  const start = response.indexOf('{')
  const end = response.lastIndexOf('}')
  if (start < 0) return { tldr, conclusion, answers }
  if (end > start) {
    try { review = JSON.parse(response.slice(start,end+1)) }
    catch { return { tldr, conclusion, answers } }
  } else {
    // Only the optional flat review may be truncated. Keep a prefix ending
    // at a complete JSON member; never close strings or accept partial text.
    let boundary = response.length
    for (let i=0; i<32; i++) {
      boundary = response.lastIndexOf(',',boundary-1)
      if (boundary <= start) break
      try { review = JSON.parse(response.slice(start,boundary)+'}'); break }
      catch { /* comma inside the unfinished string */ }
    }
  }
  if (!review || Array.isArray(review) || typeof review !== 'object') return { tldr, conclusion, answers }
  for (const [key, value] of Object.entries(review)) {
    if (typeof value !== 'string' || value.length > 1200 || value.trim().length < 20) continue
    const question = /^Q[1-9]\d*$/.test(key)
    const index = /^T[1-9]\d*$/.test(key) ? Number(key.slice(1))-1 : -1
    const original = key === 'conclusion' ? conclusion : tldr[index]
    if (!question && !original) continue
    const links: string[] = original?.match(/\[[a-f0-9]{10}\]\(https?:\/\/[^\s)]+\)/g) ?? []
    const relevant = rows.filter(line => question ? line.startsWith('['+key+'] ') : links.some(link=>line.includes(link))).join('\n')
    if (!relevant || corruptedWord(value,relevant)) continue
    const revised = restoreSynthesisCitationLinks(value.replace(/\s+/g,' ').trim(),relevant)
    if (!hasGroundedSynthesisCitations([revised],revised,relevant)) continue
    if (!question && (revised.match(/\[[^\]]+\]\(https?:\/\/[^\s)]+\)/g) ?? []).some(link=>!links.includes(link))) continue
    try { checkMultipliers(revised,relevant) } catch { continue }
    if (question) answers.set(key,revised)
    else if (key === 'conclusion') conclusion = revised
    else tldr[index] = revised
  }
  return { tldr, conclusion, answers }
}

export function unansweredSections(topic:string, evidence:string, answers:ReadonlyMap<string,string>) {
  const groups = new Map<string,string>()
  const lines = evidence.split('\n')
  for (const question of topic.split('\n')) {
    const id = question.match(/^(Q\d+) /)?.[1]
    if (!id || answers.has(id)) continue
    const entries = lines.flatMap((line,i)=>{
      if (!line.startsWith('['+id+'] [C-')) return []
      const context = lines[i-1]
      // Only expose source IDs here. The comparison step also uses claim
      // IDs, which small models otherwise copy as citations.
      const sourceLine = line.replace(/^\[Q\d+\] \[C-[\w-]+\]\s*/, '')
        .replace(/\[([a-f0-9]{10})\]\(https?:\/\/[^\s)]+\)/g, '[$1]')
      return [context?.startsWith('Context ') ? context+'\n'+sourceLine : sourceLine]
    }).slice(0,3)
    if (entries.length) groups.set(id,[question,...entries].join('\n'))
  }
  return groups
}
